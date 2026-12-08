/**
 * Unified sign-in for students and staff.
 *
 * Students authenticate with full name, email and a shared access
 * code. The shared access code is verified by the database function
 * verify_access_code(). New students are created with a random,
 * unknown password; a session is then minted server-side through a
 * magic-link token exchange (generateLink + verifyOtp). No reusable
 * derived password exists and no password is ever reset on login.
 *
 * If the email belongs to a staff account (a user_roles row), the
 * submitted secret is instead verified as that account's password
 * with signInWithPassword. The request accepts `secret` and, for
 * backwards compatibility, its alias `access_code`. `full_name` is
 * required only for students; it is optional and ignored for staff.
 *
 * Every credential failure — invalid access code, invalid staff
 * password, missing or mismatched student name, revoked or
 * unprovisioned-and-not-provisionable student account, or any other
 * authentication failure — returns the same generic 401 so staff
 * emails cannot be enumerated. Neither the access code, a staff
 * password, nor any returned token is ever logged. A student's
 * stored name and status are never overwritten by a login: existing
 * rows are updated with email/access_code_id only.
 *
 * Rate limiting is enforced by the database function
 * register_login_attempt for the ip|email, ip and email keys.
 * Request bodies are limited to 8 KB (counted in bytes, enforced
 * while reading). Every successful sign-in is recorded through the
 * record_login_device RPC, falling back to record_login only if
 * that RPC returns an error. Login bookkeeping (record/touch, and
 * best-effort cleanup) runs under a settle timeout so a hanging RPC
 * can never block or break the response; an abandoned attempt may
 * still complete server-side, but never triggers a duplicate record.
 *
 * When TURNSTILE_SECRET is configured, Turnstile is verified before
 * the rate limits with Cloudflare's siteverify endpoint. A missing,
 * invalid, timed-out or otherwise unverifiable `turnstile_token`
 * fails closed with the same generic 401 used for every other
 * credential failure and is logged as a failed login with
 * detail.reason='bot_check'. When the secret is not configured the
 * check is skipped entirely, so existing clients keep working.
 *
 * Student codes are first resolved through the fast personal-code
 * path when ACCESS_CODE_PEPPER is configured: the lookup value is
 * hex(HMAC-SHA256(pepper, upper(trim(code)))) computed with Web
 * Crypto and matched by verify_access_code_lookup. When the pepper
 * is missing that path is skipped and only the legacy bcrypt path
 * (verify_access_code) is used. A lookup miss or lookup error also
 * falls through to the legacy path, which scans only rows without a
 * code_lookup. After a code is verified, code_allows_student
 * enforces email binding and the code's student allowance; a denial
 * is the same generic 401, and any other definite RPC failure fails
 * closed with the generic 500. Only a not-yet-deployed RPC
 * (Postgres 42883 / PostgREST PGRST202) is treated as unavailable
 * during rollout, so a half-migrated deployment keeps legacy shared
 * codes working without weakening a deployed check.
 *
 * Device allowance (migration 107) is consulted for students only,
 * after credentials, name/status rechecks and the students-row
 * write have passed and before any session is minted. A 'block'
 * result returns 403 with code 'device_limit' and mints no session;
 * a 'warn' result (the 4th or 5th distinct device in 30 days) still
 * signs in, adds warning:'device_limit' and devices_30d to the
 * success body, and logs a violation activity row with
 * detail.kind='device_limit' (severity 1 for 4 devices, 2 for 5;
 * a blocked 6th device is logged at severity 2). Staff sign-ins do
 * not consult device_policy and their response shape is unchanged.
 * A not-yet-deployed device_policy RPC is treated as unavailable
 * (no warning, login proceeds); any other RPC failure or malformed
 * payload fails closed with the generic 500.
 *
 * The optional `client` request metadata is used only for device
 * facts (see _shared/device.ts); malformed client metadata never
 * fails the login. After a usable email has been parsed, every 401
 * or 429 outcome is logged as a failed login through logActivity,
 * with the resolved user_id attached when known (best-effort lookup
 * otherwise) so owner rows resolve role='owner' and stay hidden
 * from council. That logging never changes the response returned
 * to the caller and is itself time-bounded.
 *
 * After a session is minted, the identity it belongs to, the
 * account state and the linked access code's activity are
 * re-checked before any token is returned, so a concurrent
 * revocation, role change or code deactivation cannot be bypassed
 * by a login that started before it. If a brand-new auth user is
 * created but the students row cannot be written, that
 * just-created user is deleted on a best-effort basis so a retry is
 * not permanently blocked. If an auth user already exists without a
 * students row (an earlier partial creation whose cleanup failed),
 * the row is provisioned only when the submitted name matches the
 * name stored in auth metadata at creation time (or no metadata
 * name exists); the insert ignores duplicates and the row is
 * re-evaluated before any session is minted, so a concurrent
 * winner's name can never be overwritten.
 *
 * For non-staff emails the access code is always verified before
 * the full-name gate, even when the name is missing or invalid, so
 * that path does the same database credential work as a named
 * attempt instead of returning instantly (an instant-vs-bcrypt
 * timing oracle for "is this a staff email").
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  adminClient,
  anonClient,
  handleOptions,
  json,
} from "../_shared/common.ts";
import {
  cleanText,
  deviceFromRequest,
  logActivity,
  type DeviceFacts,
} from "../_shared/device.ts";

const GENERIC_AUTH_ERROR = "Invalid name, email or access code";
const RATE_LIMIT_ERROR = "Too many attempts. Try again later.";
const CONFIG_ERROR = "Login is not configured yet.";
const GENERIC_FAILURE_ERROR = "Could not process login. Try again.";
const BODY_TOO_LARGE_ERROR = "Payload too large";
const DEVICE_LIMIT_ERROR =
  "This account is used on too many devices. Ask the student council to reset your devices.";

const MAX_BODY_BYTES = 8 * 1024;
const MAX_SECRET_LENGTH = 128;
const LOG_TIMEOUT_MS = 3000;
const CLEANUP_TIMEOUT_MS = 5000;
const TURNSTILE_TIMEOUT_MS = 5000;
const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+$/;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;

interface UnifiedLoginInput {
  fullName: string;
  hasValidFullName: boolean;
  email: string;
  secret: string;
  accessCode: string;
  turnstileToken: string;
  client: unknown;
}

interface LoginAttemptContext {
  email: string | null;
  device: DeviceFacts | null;
  admin: SupabaseClient | null;
  userId: string | null;
  failureReason: "rejected" | "rate_limited" | "bot_check" | null;
}

type BodyReadResult =
  | { kind: "ok"; text: string }
  | { kind: "too_large" }
  | { kind: "error" };

type ExistingAccountState =
  | "ok"
  | "staff"
  | "revoked"
  | "unprovisioned"
  | "mismatch"
  | "error";

interface ExistingAccountEvaluation {
  state: ExistingAccountState;
  storedFullName: string | null;
}

type StaffRoleLookup =
  | { kind: "staff"; role: "owner" | "council" }
  | { kind: "not_staff" }
  | { kind: "error" };

type ProvisionCheck = "allow" | "deny" | "error";

type CodeAllowsLookup = "allow" | "deny" | "error";

interface DevicePolicyReady {
  kind: "ready";
  level: "ok" | "warn" | "block";
  devices: number;
  isNew: boolean;
}

type DevicePolicyLookup =
  | DevicePolicyReady
  | { kind: "unavailable" }
  | { kind: "error" };

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = (error as { code: unknown }).code;
    return typeof code === "string" && code ? code : "unknown";
  }
  return "unknown";
}

/**
 * True only when the called RPC does not exist yet (Postgres
 * undefined_function 42883, or PostgREST schema-cache miss
 * PGRST202). Used solely so a deployment that has not applied
 * migration 107 keeps its pre-v4 behaviour for legacy shared codes;
 * every other failure of a v4 check fails closed.
 */
function isMissingRpcError(code: string): boolean {
  return code === "42883" || code === "PGRST202";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeName(name: string): string {
  return name
    .trim()
    .replace(/\s+/g, " ")
    .normalize("NFC")
    .toLowerCase();
}

function fullNameFromMetadata(metadata: unknown): string {
  if (!isRecord(metadata)) {
    return "";
  }
  const fullName: unknown = metadata.full_name;
  return typeof fullName === "string"
    ? fullName.trim().normalize("NFC")
    : "";
}

function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip")?.trim() || "unknown";
}

function trustedClientIp(headers: Headers): string | null {
  const value = headers.get("cf-connecting-ip")?.trim() ?? "";
  return value ? value : null;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

/**
 * Computes code_lookup = hex(HMAC-SHA256(pepper, upper(trim(code))))
 * with Web Crypto. Returns null on any crypto failure (the caller
 * then falls through to the legacy path, which fails closed for
 * personal codes) or for an empty normalized code. Neither the
 * pepper nor the code is ever logged.
 */
async function computeAccessCodeLookup(
  code: string,
  pepper: string,
): Promise<string | null> {
  const normalized = code.trim().toUpperCase();
  if (!normalized) {
    return null;
  }
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(pepper),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(normalized),
    );
    return Array.from(new Uint8Array(signature), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  } catch (error) {
    console.error("student_login_code_lookup_crypto_failed", {
      code: errorCode(error),
    });
    return null;
  }
}

/**
 * Awaits `task` for at most `timeoutMs`. Returns true when the task
 * settled first (its own failures are its responsibility to log),
 * false on timeout. The task keeps running in the background after
 * a timeout; attaching both handlers up front means a late
 * rejection can never become an unhandled rejection.
 */
async function settleWithin(
  task: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const result = await Promise.race([
      task.then(
        () => "done" as const,
        () => "done" as const,
      ),
      timeout,
    ]);
    return result === "done";
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function fallbackDeviceFacts(): DeviceFacts {
  return {
    device_id: null,
    ip: null,
    country: null,
    city: null,
    user_agent: null,
    browser: null,
    os: null,
    device_type: "unknown",
    screen: null,
    language: null,
    timezone: null,
    session_id: null,
  };
}

function deviceFactsFromRequest(req: Request, client: unknown): DeviceFacts {
  try {
    return deviceFromRequest(req, client);
  } catch {
    return fallbackDeviceFacts();
  }
}

/**
 * Verifies a Turnstile token with Cloudflare's siteverify endpoint.
 * Fails closed: a missing token, a network error, a timeout, a
 * non-2xx response, a malformed payload or success !== true all
 * return false. The secret and token are never logged; on failure
 * only an HTTP status or a sanitised error code is recorded.
 */
async function verifyTurnstileToken(
  token: string,
  remoteIp: string | null,
  secret: string,
): Promise<boolean> {
  if (!token) {
    return false;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) {
      body.set("remoteip", remoteIp);
    }
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: controller.signal,
    });
    if (!response.ok) {
      console.error("student_login_turnstile_failed", {
        code: String(response.status),
      });
      return false;
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!isRecord(payload) || payload.success !== true) {
      console.error("student_login_turnstile_failed", { code: "rejected" });
      return false;
    }
    return true;
  } catch (error) {
    console.error("student_login_turnstile_failed", {
      code: errorCode(error),
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the request body with a hard byte cap, aborting as soon as
 * the cap is exceeded instead of buffering an unbounded payload
 * first. Chunked bodies without a Content-Length cannot bypass the
 * limit, and multibyte UTF-8 is counted in bytes, not JS string
 * length. Bodies without a readable stream (test doubles) fall back
 * to text() plus a byte-length check.
 */
async function readLimitedBody(req: Request): Promise<BodyReadResult> {
  try {
    const body = req.body;
    if (!body || typeof body.getReader !== "function") {
      const text = await req.text();
      return new TextEncoder().encode(text).length > MAX_BODY_BYTES
        ? { kind: "too_large" }
        : { kind: "ok", text };
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(value);
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return { kind: "ok", text: new TextDecoder().decode(merged) };
  } catch {
    return { kind: "error" };
  }
}

/**
 * Rejects dot/hyphen nonsense that the loose email pattern alone
 * admits (leading/trailing/consecutive dots, leading/trailing
 * domain hyphens). Such addresses are uniformly rejected at parse
 * time, before any lookup, so they reveal nothing about accounts.
 */
function hasSaneEmailParts(email: string): boolean {
  const atIndex = email.indexOf("@");
  if (atIndex <= 0 || atIndex !== email.lastIndexOf("@")) {
    return false;
  }
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  return (
    domain.length > 0 &&
    !local.startsWith(".") &&
    !local.endsWith(".") &&
    !local.includes("..") &&
    !domain.startsWith(".") &&
    !domain.endsWith(".") &&
    !domain.includes("..") &&
    !domain.startsWith("-") &&
    !domain.endsWith("-")
  );
}

function parseUnifiedLoginInput(value: unknown): UnifiedLoginInput | null {
  if (!isRecord(value)) {
    return null;
  }

  // NFC-normalize so a name typed with decomposed accents on one
  // device still matches the stored composed form on another.
  const fullName = trimmedString(value.full_name).normalize("NFC");
  const email = trimmedString(value.email).normalize("NFC").toLowerCase();

  // `secret` is the unified credential; `access_code` is the legacy
  // alias accepted for existing student clients.
  const secretCandidate: unknown =
    typeof value.secret === "string" ? value.secret : value.access_code;
  const secret = typeof secretCandidate === "string" ? secretCandidate : "";
  const accessCode = secret.trim();

  // Optional Turnstile token. Carried through (trimmed) and only
  // enforced when TURNSTILE_SECRET is configured; a missing or
  // malformed token then fails as a bot_check below rather than at
  // parse time, so the failure is logged with the right reason and
  // stays byte-identical to every other credential failure.
  const turnstileToken = trimmedString(value.turnstile_token);

  // Optional client/device metadata. It is carried through untouched
  // (deviceFromRequest validates it) and must never fail the login.
  const client: unknown = value.client;

  if (
    email.length < 3 ||
    email.length > 254 ||
    CONTROL_PATTERN.test(email) ||
    !EMAIL_PATTERN.test(email) ||
    !hasSaneEmailParts(email)
  ) {
    return null;
  }

  // The secret is length-capped at 128 characters for both paths.
  // There is no control-character or non-empty-after-trim gate here:
  // whether the secret is a staff password (which may legitimately
  // contain spaces) or a student access code is only known after
  // the staff lookup; database/auth verification decides validity,
  // and every parseable attempt is rate-limited below. A
  // whitespace-only secret therefore reaches the student path,
  // where verify_access_code("") fails with the generic 401.
  if (secret.length < 1 || secret.length > MAX_SECRET_LENGTH) {
    return null;
  }

  // The name is only required on the student path. It is validated
  // here but enforced after the staff check, so a missing or invalid
  // name for a staff email does not fail (and cannot be used to
  // enumerate staff emails), while for a student it is a generic
  // authentication failure.
  const hasValidFullName =
    fullName.length >= 2 &&
    fullName.length <= 80 &&
    !CONTROL_PATTERN.test(fullName);

  return {
    fullName,
    hasValidFullName,
    email,
    secret,
    accessCode,
    turnstileToken,
    client,
  };
}

async function registerLoginAttempt(
  admin: SupabaseClient,
  key: string,
  limit: number,
): Promise<boolean | null> {
  let data: unknown;
  try {
    const result = await admin.rpc("register_login_attempt", {
      p_key: key,
      p_limit: limit,
      p_window: "1 hour",
    });
    if (result.error) {
      console.error("student_login_rate_limit_failed", {
        code: errorCode(result.error),
        limit,
      });
      return null;
    }
    data = result.data;
  } catch (error) {
    console.error("student_login_rate_limit_failed", {
      code: errorCode(error),
      limit,
    });
    return null;
  }

  if (typeof data !== "boolean") {
    console.error("student_login_rate_limit_unexpected", { limit });
    return null;
  }

  return data;
}

/**
 * Records a successful sign-in. Never throws: a definite RPC error
 * from record_login_device falls back to record_login exactly once;
 * a thrown (network) failure is only logged, because a fallback at
 * that point could double-record a row the device RPC committed
 * before its response was lost.
 */
async function recordLogin(
  admin: SupabaseClient,
  userId: string,
  role: "student" | "council" | "owner",
  device: DeviceFacts,
): Promise<void> {
  const pDevice = {
    device_id: device.device_id,
    ip: device.ip,
    country: device.country,
    city: device.city,
    user_agent: device.user_agent,
    browser: device.browser,
    os: device.os,
    device_type: device.device_type,
    screen: device.screen,
    language: device.language,
    timezone: device.timezone,
    session_id: device.session_id,
  };

  let deviceErrorCode: string | null = null;
  try {
    const { error } = await admin.rpc("record_login_device", {
      p_user_id: userId,
      p_role: role,
      p_device: pDevice,
    });
    if (!error) {
      return;
    }
    deviceErrorCode = errorCode(error);
  } catch (error) {
    console.error("student_login_record_device_failed", {
      code: errorCode(error),
      role,
    });
    return;
  }

  console.error("student_login_record_device_failed", {
    code: deviceErrorCode ?? "unknown",
    role,
  });

  try {
    const { error: fallbackError } = await admin.rpc("record_login", {
      p_user_id: userId,
      p_role: role,
    });
    if (fallbackError) {
      console.error("student_login_record_failed", {
        code: errorCode(fallbackError),
        role,
      });
    }
  } catch (error) {
    console.error("student_login_record_failed", {
      code: errorCode(error),
      role,
    });
  }
}

async function touchStudentLogin(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  try {
    const { error } = await admin.rpc("touch_student_login", {
      p_user_id: userId,
    });
    if (error) {
      console.error("student_login_touch_failed", {
        code: errorCode(error),
      });
    }
  } catch (error) {
    console.error("student_login_touch_failed", {
      code: errorCode(error),
    });
  }
}

/** Best-effort removal of an auth user created by this request. */
async function cleanupCreatedUser(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  try {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) {
      console.error("student_login_cleanup_created_user_failed", {
        code: errorCode(error),
      });
    }
  } catch (error) {
    console.error("student_login_cleanup_created_user_failed", {
      code: errorCode(error),
    });
  }
}

async function lookupStaffRole(
  admin: SupabaseClient,
  userId: string,
): Promise<StaffRoleLookup> {
  const { data: roleData, error: roleError } = await admin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();

  if (roleError) {
    console.error("student_login_role_lookup_failed", {
      code: errorCode(roleError),
    });
    return { kind: "error" };
  }

  if (!roleData) {
    return { kind: "not_staff" };
  }

  const role: unknown = roleData.role;
  if (role === "owner" || role === "council") {
    return { kind: "staff", role };
  }

  console.error("student_login_unexpected_staff_role");
  return { kind: "error" };
}

async function evaluateExistingAccount(
  admin: SupabaseClient,
  userId: string,
  submittedFullName: string,
): Promise<ExistingAccountEvaluation> {
  const { data: roleData, error: roleError } = await admin
    .from("user_roles")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();

  if (roleError) {
    console.error("student_login_role_lookup_failed", {
      code: errorCode(roleError),
    });
    return { state: "error", storedFullName: null };
  }

  if (roleData) {
    return { state: "staff", storedFullName: null };
  }

  const { data: studentData, error: studentError } = await admin
    .from("students")
    .select("full_name, status")
    .eq("user_id", userId)
    .maybeSingle();

  if (studentError) {
    console.error("student_login_student_lookup_failed", {
      code: errorCode(studentError),
    });
    return { state: "error", storedFullName: null };
  }

  if (!studentData) {
    return { state: "unprovisioned", storedFullName: null };
  }

  const status: unknown = studentData.status;
  if (status !== "active") {
    return { state: "revoked", storedFullName: null };
  }

  const storedFullNameRaw: unknown = studentData.full_name;
  const storedFullName =
    typeof storedFullNameRaw === "string" ? storedFullNameRaw : "";

  if (normalizeName(storedFullName) !== normalizeName(submittedFullName)) {
    return { state: "mismatch", storedFullName: null };
  }

  return { state: "ok", storedFullName };
}

/**
 * Recovery gate for an existing auth user with no students row.
 * Student-login always stamps its own name into auth metadata at
 * creation time, so a partial earlier attempt can be completed by
 * the same person (submitted name matches the metadata name) but a
 * different name — including a racer trying to claim the account
 * while its owner is mid-provisioning — is denied. Auth users
 * created elsewhere without a metadata name may be claimed by
 * their first student login, exactly like a brand-new email.
 */
async function existingUserAllowsProvision(
  admin: SupabaseClient,
  userId: string,
  submittedFullName: string,
): Promise<ProvisionCheck> {
  let metadataFullName: string;
  try {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error) {
      console.error("student_login_provision_check_failed", {
        code: errorCode(error),
      });
      return "error";
    }
    if (!data.user) {
      console.error("student_login_provision_user_missing");
      return "error";
    }
    metadataFullName = fullNameFromMetadata(data.user.user_metadata);
  } catch (error) {
    console.error("student_login_provision_check_failed", {
      code: errorCode(error),
    });
    return "error";
  }

  if (!metadataFullName) {
    return "allow";
  }
  return normalizeName(metadataFullName) === normalizeName(submittedFullName)
    ? "allow"
    : "deny";
}

/**
 * Fail-closed check that the student's linked access code is still
 * active and unexpired (student_access_active in migration 100).
 * Returns null on any RPC error or unexpected payload so the caller
 * fails the login closed instead of falling back to a raw status
 * read.
 */
async function isStudentAccessActive(
  admin: SupabaseClient,
  userId: string,
): Promise<boolean | null> {
  try {
    const { data, error } = await admin.rpc("student_access_active", {
      p_user_id: userId,
    });
    if (error) {
      console.error("student_login_access_active_failed", {
        code: errorCode(error),
      });
      return null;
    }
    if (data === true) {
      return true;
    }
    if (data === false) {
      return false;
    }
    console.error("student_login_access_active_unexpected");
    return null;
  } catch (error) {
    console.error("student_login_access_active_failed", {
      code: errorCode(error),
    });
    return null;
  }
}

/**
 * code_allows_student gate (migration 107): false means the
 * verified code is bound to a different email or its student
 * allowance is full. A not-yet-deployed RPC (42883/PGRST202) is
 * reported as 'allow' only for rollout compatibility with legacy
 * shared codes; every other error or unexpected payload is
 * 'error' so the caller fails closed with the generic 500.
 */
async function lookupCodeAllowsStudent(
  admin: SupabaseClient,
  accessCodeId: string,
  userId: string | null,
  email: string,
): Promise<CodeAllowsLookup> {
  try {
    const { data, error } = await admin.rpc("code_allows_student", {
      p_code_id: accessCodeId,
      p_user_id: userId,
      p_email: email,
    });
    if (error) {
      const code = errorCode(error);
      console.error("student_login_code_allows_failed", { code });
      return isMissingRpcError(code) ? "allow" : "error";
    }
    if (data === true) {
      return "allow";
    }
    if (data === false) {
      return "deny";
    }
    console.error("student_login_code_allows_unexpected");
    return "error";
  } catch (error) {
    const code = errorCode(error);
    console.error("student_login_code_allows_failed", { code });
    return isMissingRpcError(code) ? "allow" : "error";
  }
}

/**
 * device_policy lookup (migration 107). Returns the parsed policy,
 * 'unavailable' only when the RPC is not deployed yet (rollout
 * compatibility: no warning, a valid login proceeds), or 'error'
 * for any other RPC failure / malformed payload so the caller
 * fails closed with the generic 500.
 */
async function lookupDevicePolicy(
  admin: SupabaseClient,
  userId: string,
  deviceId: string | null,
): Promise<DevicePolicyLookup> {
  try {
    const { data, error } = await admin.rpc("device_policy", {
      p_user_id: userId,
      p_device_id: deviceId,
    });
    if (error) {
      const code = errorCode(error);
      console.error("student_login_device_policy_failed", { code });
      return isMissingRpcError(code)
        ? { kind: "unavailable" }
        : { kind: "error" };
    }

    if (!isRecord(data)) {
      console.error("student_login_device_policy_unexpected");
      return { kind: "error" };
    }

    const level: unknown = data.level;
    const devices: unknown = data.devices;
    const isNew: unknown = data.is_new;

    if (level !== "ok" && level !== "warn" && level !== "block") {
      console.error("student_login_device_policy_unexpected");
      return { kind: "error" };
    }
    if (
      typeof devices !== "number" ||
      !Number.isFinite(devices) ||
      !Number.isInteger(devices) ||
      devices < 0
    ) {
      console.error("student_login_device_policy_unexpected");
      return { kind: "error" };
    }
    if (typeof isNew !== "boolean") {
      console.error("student_login_device_policy_unexpected");
      return { kind: "error" };
    }

    return { kind: "ready", level, devices, isNew };
  } catch (error) {
    const code = errorCode(error);
    console.error("student_login_device_policy_failed", { code });
    return isMissingRpcError(code)
      ? { kind: "unavailable" }
      : { kind: "error" };
  }
}

/**
 * Logs one device_limit violation activity row. Never throws and
 * never changes the response: a blocked login still returns its
 * 403 and a warned login still returns its session with the
 * warning fields. Only the sanitised error code is logged on
 * failure, never row contents beyond the fields log_activity
 * itself stores.
 */
async function logDeviceLimitViolation(
  admin: SupabaseClient,
  email: string,
  device: DeviceFacts,
  userId: string,
  devices: number,
  severity: 1 | 2,
): Promise<void> {
  const row: Record<string, unknown> = {
    user_id: userId,
    event: "violation",
    email,
    ip: device.ip,
    country: device.country,
    city: device.city,
    user_agent: device.user_agent,
    browser: device.browser,
    os: device.os,
    device_type: device.device_type,
    screen: device.screen,
    language: device.language,
    timezone: device.timezone,
    device_id: device.device_id,
    session_id: device.session_id,
    severity,
    detail: { kind: "device_limit", devices_30d: devices },
  };

  try {
    await logActivity(admin, [row]);
  } catch (error) {
    console.error("student_login_device_limit_log_failed", {
      code: errorCode(error),
    });
  }
}

async function handleStudentLoginInner(
  req: Request,
  ctx: LoginAttemptContext,
): Promise<Response> {
  const options = handleOptions(req);
  if (options) {
    return options;
  }

  if (req.method !== "POST") {
    return json(405, { error: "Method not allowed" }, req);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    console.error("student_login_configuration_missing");
    return json(503, { error: CONFIG_ERROR }, req);
  }

  const contentLengthHeader = req.headers.get("content-length")?.trim() ?? "";
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return json(413, { error: BODY_TOO_LARGE_ERROR }, req);
    }
  }

  const bodyResult = await readLimitedBody(req);
  if (bodyResult.kind === "too_large") {
    return json(413, { error: BODY_TOO_LARGE_ERROR }, req);
  }
  if (bodyResult.kind === "error") {
    return json(400, { error: GENERIC_AUTH_ERROR }, req);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyResult.text);
  } catch {
    return json(400, { error: GENERIC_AUTH_ERROR }, req);
  }

  const input = parseUnifiedLoginInput(payload);
  if (!input) {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  // A usable email has been parsed: record it (and the device
  // facts) on ctx before any rate-limit or credential outcome, so
  // the wrapper can log every subsequent 401/429 return path.
  const cleanedEmail = cleanText(input.email, 254);
  ctx.email = cleanedEmail ? cleanedEmail.toLowerCase() : input.email;
  const device: DeviceFacts = deviceFactsFromRequest(req, input.client);
  ctx.device = device;

  const admin = adminClient();
  ctx.admin = admin;
  const ip = clientIp(req.headers);

  // Turnstile (optional until TURNSTILE_SECRET exists): verified
  // before the rate limits, for students and staff alike. Failure
  // is the generic 401; the wrapper logs it as bot_check. The token
  // is single-use at Cloudflare, so a retry needs a fresh token
  // from the widget — a consumed token correctly fails here.
  const turnstileSecret = (Deno.env.get("TURNSTILE_SECRET") ?? "").trim();
  if (turnstileSecret) {
    const turnstileOk = await verifyTurnstileToken(
      input.turnstileToken,
      trustedClientIp(req.headers),
      turnstileSecret,
    );
    if (!turnstileOk) {
      ctx.failureReason = "bot_check";
      return json(401, { error: GENERIC_AUTH_ERROR }, req);
    }
  }

  const allowedPerIpEmail = await registerLoginAttempt(
    admin,
    `${ip}|${input.email}`,
    10,
  );
  if (allowedPerIpEmail === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (!allowedPerIpEmail) {
    return json(429, { error: RATE_LIMIT_ERROR }, req);
  }

  const allowedPerIp = await registerLoginAttempt(admin, ip, 30);
  if (allowedPerIp === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (!allowedPerIp) {
    return json(429, { error: RATE_LIMIT_ERROR }, req);
  }

  const allowedPerEmail = await registerLoginAttempt(admin, input.email, 10);
  if (allowedPerEmail === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (!allowedPerEmail) {
    return json(429, { error: RATE_LIMIT_ERROR }, req);
  }

  const { data: existingUserData, error: existingUserError } = await admin.rpc(
    "find_user_id_by_email",
    { p_email: input.email },
  );

  if (existingUserError) {
    console.error("student_login_find_user_failed", {
      code: errorCode(existingUserError),
    });
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }

  const existingUserId =
    typeof existingUserData === "string" && existingUserData.trim()
      ? existingUserData.trim()
      : null;
  if (existingUserId) {
    ctx.userId = existingUserId;
  }

  let userId: string | null = existingUserId;
  let existingStudentName: string | null = null;
  let studentRowExists = false;
  let createdInThisRequest = false;

  if (existingUserId) {
    const staffLookup = await lookupStaffRole(admin, existingUserId);
    if (staffLookup.kind === "error") {
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }

    if (staffLookup.kind === "staff") {
      // Staff sign-in: the secret is the account password, verified
      // server-side. The response to a bad password is the same
      // generic 401 used for every other credential failure, and
      // nothing reveals whether the email belongs to staff.
      const { data: signInData, error: signInError } =
        await anonClient().auth.signInWithPassword({
          email: input.email,
          password: input.secret,
        });

      const staffSession = signInData?.session;
      const staffUser = signInData?.user;

      if (signInError || !staffSession || !staffUser) {
        console.error("student_login_staff_sign_in_failed", {
          code: errorCode(signInError),
        });
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }

      // The minted session must belong to the account whose email was
      // looked up, and the staff role must still hold now that the
      // password has been verified.
      if (staffUser.id !== existingUserId) {
        console.error("student_login_staff_identity_mismatch");
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }
      ctx.userId = staffUser.id;

      const staffRecheck = await lookupStaffRole(admin, staffUser.id);
      if (staffRecheck.kind === "error") {
        return json(500, { error: GENERIC_FAILURE_ERROR }, req);
      }
      if (
        staffRecheck.kind !== "staff" ||
        staffRecheck.role !== staffLookup.role
      ) {
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }

      const staffRecorded = await settleWithin(
        recordLogin(admin, staffUser.id, staffLookup.role, device),
        LOG_TIMEOUT_MS,
      );
      if (!staffRecorded) {
        console.error("student_login_record_timeout", {
          role: staffLookup.role,
        });
      }

      const metadataFullName =
        cleanText(fullNameFromMetadata(staffUser.user_metadata), 200) ?? "";
      const staffFullName =
        metadataFullName ||
        (input.hasValidFullName ? input.fullName : "");

      const staffResponse = json(
        200,
        {
          access_token: staffSession.access_token,
          refresh_token: staffSession.refresh_token,
          expires_in: staffSession.expires_in,
          role: staffLookup.role,
          user: {
            id: staffUser.id,
            email: input.email,
            full_name: staffFullName,
          },
        },
        req,
      );
      staffResponse.headers.set("Cache-Control", "no-store");
      return staffResponse;
    }
  }

  // Student path. The access code is verified for every non-staff
  // email before the full-name gate is applied, so a missing or
  // invalid name takes the same credential-work path as a named
  // attempt (no instant-return timing oracle), and only then are
  // name validity and code validity combined into the one generic
  // 401.
  //
  // Personal codes (migration 107) are resolved first through the
  // HMAC lookup when ACCESS_CODE_PEPPER is configured; the bcrypt
  // scan then runs only on a lookup miss/error (e.g. a legacy
  // shared code) and, per migration 107, only over rows without a
  // code_lookup, so 2,000 personal codes never cost a bcrypt scan
  // each. With no pepper configured the lookup path is skipped
  // entirely and only the legacy path runs.
  let verifiedAccessCodeId: string | null = null;

  const pepper = Deno.env.get("ACCESS_CODE_PEPPER") ?? "";
  if (pepper.trim()) {
    const lookup = await computeAccessCodeLookup(input.accessCode, pepper);
    if (lookup) {
      try {
        const { data: lookupData, error: lookupError } = await admin.rpc(
          "verify_access_code_lookup",
          { p_lookup: lookup },
        );
        if (lookupError) {
          console.error("student_login_verify_access_code_lookup_failed", {
            code: errorCode(lookupError),
          });
        } else if (
          typeof lookupData === "string" &&
          lookupData.trim()
        ) {
          verifiedAccessCodeId = lookupData.trim();
        }
      } catch (error) {
        console.error("student_login_verify_access_code_lookup_failed", {
          code: errorCode(error),
        });
      }
    }
  }

  if (!verifiedAccessCodeId) {
    const { data: accessCodeData, error: accessCodeError } = await admin.rpc(
      "verify_access_code",
      { p_code: input.accessCode },
    );

    if (accessCodeError) {
      console.error("student_login_verify_access_code_failed", {
        code: errorCode(accessCodeError),
      });
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }

    verifiedAccessCodeId =
      typeof accessCodeData === "string" && accessCodeData.trim()
        ? accessCodeData.trim()
        : null;
  }

  if (!input.hasValidFullName || !verifiedAccessCodeId) {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }
  const accessCodeId = verifiedAccessCodeId;

  // Email binding / student allowance for this code. False is the
  // generic 401 (a code bound to another email, or a full personal
  // code, must be indistinguishable from a wrong code); a definite
  // RPC failure fails closed with the generic 500.
  const codeAllows = await lookupCodeAllowsStudent(
    admin,
    accessCodeId,
    existingUserId,
    input.email,
  );
  if (codeAllows === "error") {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (codeAllows === "deny") {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  if (existingUserId) {
    const evaluation = await evaluateExistingAccount(
      admin,
      existingUserId,
      input.fullName,
    );
    if (evaluation.state === "error") {
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }
    if (evaluation.state === "ok") {
      existingStudentName = evaluation.storedFullName;
      studentRowExists = true;
    } else if (evaluation.state === "unprovisioned") {
      const provision = await existingUserAllowsProvision(
        admin,
        existingUserId,
        input.fullName,
      );
      if (provision === "error") {
        return json(500, { error: GENERIC_FAILURE_ERROR }, req);
      }
      if (provision === "deny") {
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }
      // Provisionable: studentRowExists stays false and the
      // insert-ignore + post-write re-evaluation below is the
      // race-safe path — a concurrent winner's row is never
      // overwritten and a mismatched name fails before any mint.
    } else {
      // staff (role appeared after the lookup), revoked, mismatch.
      return json(401, { error: GENERIC_AUTH_ERROR }, req);
    }
  } else {
    const { data: orphanStudentData, error: orphanStudentError } = await admin
      .from("students")
      .select("status")
      .eq("email", input.email)
      .maybeSingle();

    if (orphanStudentError) {
      console.error("student_login_student_email_lookup_failed", {
        code: errorCode(orphanStudentError),
      });
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }

    if (orphanStudentData) {
      const orphanStatus: unknown = orphanStudentData.status;
      if (orphanStatus === "revoked") {
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }
      console.error("student_login_orphan_student_row");
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }
  }

  if (!userId) {
    const initialPassword = bytesToBase64Url(
      crypto.getRandomValues(new Uint8Array(32)),
    );

    const { data: createdData, error: createError } =
      await admin.auth.admin.createUser({
        email: input.email,
        password: initialPassword,
        email_confirm: true,
        user_metadata: { full_name: input.fullName },
      });

    const createdUserIdRaw: unknown = createdData?.user?.id;
    const createdUserId =
      typeof createdUserIdRaw === "string" && createdUserIdRaw.trim()
        ? createdUserIdRaw.trim()
        : null;

    if (!createError && createdUserId) {
      userId = createdUserId;
      ctx.userId = createdUserId;
      createdInThisRequest = true;
    } else {
      const { data: racedUserData, error: racedLookupError } = await admin.rpc(
        "find_user_id_by_email",
        { p_email: input.email },
      );
      const racedUserId =
        typeof racedUserData === "string" && racedUserData.trim()
          ? racedUserData.trim()
          : null;

      if (racedLookupError || !racedUserId) {
        console.error("student_login_create_user_failed", {
          code: errorCode(createError),
        });
        return json(500, { error: GENERIC_FAILURE_ERROR }, req);
      }
      ctx.userId = racedUserId;

      const evaluation = await evaluateExistingAccount(
        admin,
        racedUserId,
        input.fullName,
      );
      if (evaluation.state === "error") {
        return json(500, { error: GENERIC_FAILURE_ERROR }, req);
      }
      if (evaluation.state === "ok") {
        existingStudentName = evaluation.storedFullName;
        studentRowExists = true;
      } else if (evaluation.state === "unprovisioned") {
        const provision = await existingUserAllowsProvision(
          admin,
          racedUserId,
          input.fullName,
        );
        if (provision === "error") {
          return json(500, { error: GENERIC_FAILURE_ERROR }, req);
        }
        if (provision === "deny") {
          return json(401, { error: GENERIC_AUTH_ERROR }, req);
        }
        // Provisionable raced user: insert-ignore below plus the
        // post-write re-evaluation keep the winner's name intact.
      } else {
        return json(401, { error: GENERIC_AUTH_ERROR }, req);
      }

      userId = racedUserId;
    }
  }

  if (!userId) {
    console.error("student_login_user_resolution_failed");
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  ctx.userId = userId;

  const resolvedFullName = existingStudentName ?? input.fullName;

  // Write the students row. An existing row is updated with email
  // and access_code_id only — full_name and status are never part
  // of the update payload, so no login path can rename or
  // un-revoke an account. A first/provisioned row is inserted with
  // ignore-duplicates on user_id, so a concurrent winner's row
  // (and its name) always wins.
  let writeFailed = false;
  if (studentRowExists) {
    const { error: updateError } = await admin
      .from("students")
      .update({ email: input.email, access_code_id: accessCodeId })
      .eq("user_id", userId);
    if (updateError) {
      console.error("student_login_update_student_failed", {
        code: errorCode(updateError),
      });
      writeFailed = true;
    }
  } else {
    const { error: insertError } = await admin.from("students").upsert(
      {
        user_id: userId,
        full_name: resolvedFullName,
        email: input.email,
        access_code_id: accessCodeId,
      },
      { onConflict: "user_id", ignoreDuplicates: true },
    );
    if (insertError) {
      console.error("student_login_insert_student_failed", {
        code: errorCode(insertError),
      });
      writeFailed = true;
    }
  }

  if (writeFailed) {
    // A just-created auth user with no students row can never pass
    // the existing-account check above, so leaving it behind would
    // lock this student out permanently. Remove only the user this
    // request created; pre-existing accounts are never deleted here.
    if (createdInThisRequest) {
      const cleaned = await settleWithin(
        cleanupCreatedUser(admin, userId),
        CLEANUP_TIMEOUT_MS,
      );
      if (!cleaned) {
        console.error("student_login_cleanup_created_user_failed", {
          code: "timeout",
        });
      }
    }
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }

  // Re-evaluate after the write, before any session is minted: a
  // revocation, role change, deletion or a concurrent winner's
  // different name landing between the first evaluation and now
  // fails closed here, with no throwaway session created.
  const writeRecheck = await evaluateExistingAccount(
    admin,
    userId,
    resolvedFullName,
  );
  if (writeRecheck.state === "error") {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (writeRecheck.state !== "ok") {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  // Device allowance: only now — credentials valid, account active,
  // name matched — may a device decision be revealed. 'block' (6th
  // distinct device in 30 days) refuses with the explicit 403 and
  // mints no session; 'warn' (4th/5th device) proceeds and is
  // reported on the success body and in the activity log below.
  let deviceWarning: { devices: number; severity: 1 | 2 } | null = null;
  const devicePolicy = await lookupDevicePolicy(admin, userId, device.device_id);
  if (devicePolicy.kind === "error") {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (devicePolicy.kind === "ready" && devicePolicy.level === "block") {
    const loggedBlock = await settleWithin(
      logDeviceLimitViolation(
        admin,
        input.email,
        device,
        userId,
        devicePolicy.devices,
        2,
      ),
      LOG_TIMEOUT_MS,
    );
    if (!loggedBlock) {
      console.error("student_login_device_limit_log_timeout", {
        code: "timeout",
        severity: 2,
      });
    }
    return json(
      403,
      { error: DEVICE_LIMIT_ERROR, code: "device_limit" },
      req,
    );
  }
  if (devicePolicy.kind === "ready" && devicePolicy.level === "warn") {
    deviceWarning = {
      devices: devicePolicy.devices,
      severity: devicePolicy.devices >= 5 ? 2 : 1,
    };
  }

  const { data: linkData, error: linkError } =
    await admin.auth.admin.generateLink({
      type: "magiclink",
      email: input.email,
    });

  const hashedTokenRaw: unknown = linkData?.properties?.hashed_token;
  const hashedToken =
    typeof hashedTokenRaw === "string" && hashedTokenRaw
      ? hashedTokenRaw
      : null;

  if (linkError || !hashedToken) {
    console.error("student_login_link_failed", {
      code: errorCode(linkError),
    });
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }

  const { data: verifyData, error: verifyError } =
    await anonClient().auth.verifyOtp({
      token_hash: hashedToken,
      type: "magiclink",
    });

  const session = verifyData.session;
  const signedInUser = verifyData.user;

  if (verifyError || !session || !signedInUser) {
    console.error("student_login_sign_in_failed", {
      code: errorCode(verifyError),
    });
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  // The minted session must belong to the resolved account, and the
  // account must still be an active, non-staff student with the same
  // stored name and a still-active linked access code at this
  // point. Tokens are only returned after all of these pass; on
  // failure they are discarded and never sent to the caller.
  if (signedInUser.id !== userId) {
    console.error("student_login_identity_mismatch");
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  const mintRecheck = await evaluateExistingAccount(
    admin,
    userId,
    resolvedFullName,
  );
  if (mintRecheck.state === "error") {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (mintRecheck.state !== "ok") {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  const accessActive = await isStudentAccessActive(admin, userId);
  if (accessActive === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (!accessActive) {
    return json(401, { error: GENERIC_AUTH_ERROR }, req);
  }

  const touched = await settleWithin(
    touchStudentLogin(admin, userId),
    LOG_TIMEOUT_MS,
  );
  if (!touched) {
    console.error("student_login_touch_failed", { code: "timeout" });
  }

  const recorded = await settleWithin(
    recordLogin(admin, userId, "student", device),
    LOG_TIMEOUT_MS,
  );
  if (!recorded) {
    console.error("student_login_record_timeout", { role: "student" });
  }

  // Warned sign-in: log the device_limit violation (severity 1 for
  // the 4th device, 2 for the 5th). Best-effort and time-bounded:
  // a logging failure or timeout never blocks or changes the
  // successful response, which carries the warning fields instead.
  if (deviceWarning) {
    const loggedWarning = await settleWithin(
      logDeviceLimitViolation(
        admin,
        input.email,
        device,
        userId,
        deviceWarning.devices,
        deviceWarning.severity,
      ),
      LOG_TIMEOUT_MS,
    );
    if (!loggedWarning) {
      console.error("student_login_device_limit_log_timeout", {
        code: "timeout",
        severity: deviceWarning.severity,
      });
    }
  }

  const response = json(
    200,
    {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
      role: "student",
      ...(deviceWarning
        ? {
            warning: "device_limit",
            devices_30d: deviceWarning.devices,
          }
        : {}),
      user: {
        id: signedInUser.id,
        email: input.email,
        full_name: resolvedFullName,
      },
    },
    req,
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}

/**
 * Writes one login_failed activity row. Resolves the user_id when
 * it is not already known (rate-limited attempts return before the
 * email lookup) so log_activity can resolve full_name/role — in
 * particular role='owner' for owner-email attempts, which the
 * staff RLS policies then hide from council. A failed lookup still
 * logs the email-only row; logging failure itself is swallowed by
 * the caller and by logActivity.
 */
async function logFailedLogin(
  admin: SupabaseClient,
  email: string,
  device: DeviceFacts,
  knownUserId: string | null,
  reason: "rejected" | "rate_limited" | "bot_check",
): Promise<void> {
  let userIdToLog = knownUserId;
  if (!userIdToLog) {
    try {
      const { data, error } = await admin.rpc("find_user_id_by_email", {
        p_email: email,
      });
      if (!error && typeof data === "string" && data.trim()) {
        userIdToLog = data.trim();
      } else if (error) {
        console.error("student_login_failed_log_lookup_failed", {
          code: errorCode(error),
        });
      }
    } catch (error) {
      console.error("student_login_failed_log_lookup_failed", {
        code: errorCode(error),
      });
    }
  }

  const row: Record<string, unknown> = {
    ...(userIdToLog ? { user_id: userIdToLog } : {}),
    event: "login_failed",
    email,
    ip: device.ip,
    country: device.country,
    city: device.city,
    user_agent: device.user_agent,
    browser: device.browser,
    os: device.os,
    device_type: device.device_type,
    screen: device.screen,
    language: device.language,
    timezone: device.timezone,
    device_id: device.device_id,
    session_id: device.session_id,
    severity: 0,
    detail: { reason },
  };

  try {
    await logActivity(admin, [row]);
  } catch (error) {
    console.error("student_login_failed_log_failed", {
      code: errorCode(error),
    });
  }
}

async function handleStudentLogin(req: Request): Promise<Response> {
  const ctx: LoginAttemptContext = {
    email: null,
    device: null,
    admin: null,
    userId: null,
    failureReason: null,
  };

  let response: Response;
  try {
    response = await handleStudentLoginInner(req, ctx);
  } catch (error) {
    // No inner throw may escape as a non-JSON platform error:
    // always answer with the generic JSON failure (and CORS).
    console.error("student_login_unhandled", { code: errorCode(error) });
    response = json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }

  if (
    (response.status === 401 || response.status === 429) &&
    ctx.email &&
    ctx.device
  ) {
    const email: string = ctx.email;
    const device: DeviceFacts = ctx.device;
    const knownUserId: string | null = ctx.userId;
    const reason: "rejected" | "rate_limited" | "bot_check" =
      ctx.failureReason ??
      (response.status === 429 ? "rate_limited" : "rejected");
    try {
      const adminForLogging = ctx.admin ?? adminClient();
      const logged = await settleWithin(
        logFailedLogin(adminForLogging, email, device, knownUserId, reason),
        LOG_TIMEOUT_MS,
      );
      if (!logged) {
        console.error("student_login_failed_log_timeout", {
          code: "timeout",
        });
      }
    } catch (error) {
      // Failed-login logging must never change the response.
      console.error("student_login_failed_log_failed", {
        code: errorCode(error),
      });
    }
  }

  return response;
}

Deno.serve(handleStudentLogin);
