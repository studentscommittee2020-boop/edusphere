/**
 * Staff-only administration actions for access codes, students, and council
 * accounts.
 *
 * Roles are always derived from the database through getRole(); no role is
 * accepted from the request body. Access-code plaintext is returned exactly
 * once by create_access_code / create_access_codes_batch and is never stored
 * or logged.
 *
 * Two storage forms exist for access codes (contract v4):
 * - Personal codes (max_students not null, including the default of 1 when
 *   an email is bound) are stored only as
 *   code_lookup = hex(HMAC-SHA256(ACCESS_CODE_PEPPER, upper(trim(code)))).
 *   They are never bcrypt-hashed: bcrypt-verifying thousands of personal
 *   codes per login would be far too slow, which is why student-login tries
 *   the lookup first. code_hash is NULL for personal rows.
 * - Shared / legacy codes (max_students null) keep the bcrypt form:
 *   bcryptjs produces $2a$ hashes and PostgreSQL pgcrypto verifies them
 *   with crypt(code, stored_hash), matching crypt(code, gen_salt('bf')).
 *   code_lookup is NULL for shared rows.
 *
 * Council (non-owner) callers may run every action except create_council
 * and remove_council, which stay owner-only. list_council is read-only for
 * any staff caller and only ever returns council rows, never the owner, so
 * the council console can show the Council accounts tab to the whole staff
 * (contract v3.9) while account creation/removal remains owner-only.
 *
 * Every successful mutating action writes one staff_action activity row
 * through logActivity. The detail object carries only the action name, the
 * target uuid (or created code row id) and, for a batch, created/failed
 * counts. It never carries an access code, a password, or a target email.
 */

import {
  adminClient,
  getCaller,
  getRole,
  handleOptions,
  json as jsonResponse,
  setRequestOrigin,
} from "../_shared/common.ts";
import { deviceFromRequest, logActivity } from "../_shared/device.ts";
import bcryptjs from "https://esm.sh/bcryptjs@2.4.3";

/**
 * Every JSON response from this staff endpoint is marked no-store. In
 * particular, create_access_code and create_access_codes_batch return
 * access-code plaintext exactly once, and list_council returns staff
 * email addresses.
 */
function json(status: number, body: unknown, req?: Request): Response {
  const response = jsonResponse(status, body, req);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

interface BcryptJs {
  hashSync: (data: string, saltRounds: number) => string;
}

const bcrypt = bcryptjs as unknown as BcryptJs;

const BCRYPT_ROUNDS = 12;
// A 300-item batch of bounded names/emails serialises to well over the old
// 16 KB single-code limit, so the cap is raised while staying a hard bound
// that is enforced while streaming the body in (see readJsonBody).
const MAX_BODY_BYTES = 512 * 1024;
const MAX_BATCH_ITEMS = 300;
const MIN_ACCESS_CODE_PEPPER_LENGTH = 16;
const MAX_MAX_STUDENTS = 100000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCESS_CODE_PATTERN = /^[\x21-\x7E]{10,72}$/;
const ACCESS_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

interface CouncilRoleRow {
  user_id: string;
  created_at: string;
}

interface CouncilMember {
  user_id: string;
  email: string;
  created_at: string;
}

interface CreatedAccessCodeRow {
  id: string;
  label: string;
  max_students: number | null;
  bound_email: string | null;
  expires_at: string | null;
}

interface CreatedAccessCodeResponse extends CreatedAccessCodeRow {
  code: string;
  email: string | null;
}

interface BatchCandidate {
  index: number;
  name: string;
  email: string;
}

interface IndexedBatchFailure {
  index: number;
  email: string;
  error: string;
}

type AdminClient = ReturnType<typeof adminClient>;

type BodyReadResult =
  | { ok: true; payload: unknown }
  | { ok: false; response: Response };

type ExpiresParseResult =
  | { ok: true; expiresAt: string | null }
  | { ok: false; response: Response };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F-\u009F]/g, "");
}

function errorStatus(error: unknown): number | null {
  if (error === null || typeof error !== "object") {
    return null;
  }
  const status: unknown = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isFinite(status)
    ? status
    : null;
}

function dbErrorCode(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const code: unknown = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim() !== "") {
      return code;
    }
  }
  return "unknown";
}

function isUniqueViolation(error: unknown): boolean {
  return dbErrorCode(error) === "23505";
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;

  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (/[\u0000-\u001F\u007F-\u009F]/.test(email)) return null;
  if (!EMAIL_PATTERN.test(email)) return null;

  return email;
}

/**
 * Email text safe to echo back in a per-item batch failure: the caller's
 * own input, lowercased, control-stripped and truncated by code point so
 * a lone surrogate can never be produced by slicing.
 */
function reportableEmail(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = stripControlChars(value.trim().toLowerCase());
  return Array.from(cleaned).slice(0, 254).join("");
}

/**
 * Uniform integer in [0, maxExclusive) using rejection sampling over
 * crypto.getRandomValues, so character selection has no modulo bias.
 */
function randomInt(maxExclusive: number): number {
  if (!Number.isSafeInteger(maxExclusive) || maxExclusive <= 0) {
    throw new Error("Invalid random range");
  }

  const limit = Math.floor(4294967296 / maxExclusive) * maxExclusive;
  const buffer = new Uint32Array(1);

  while (true) {
    crypto.getRandomValues(buffer);
    const candidate = buffer[0];
    if (candidate === undefined) continue;
    if (candidate < limit) return candidate % maxExclusive;
  }
}

function generateAccessCode(): string {
  let code = "";
  for (let i = 0; i < 12; i += 1) {
    const index = randomInt(ACCESS_CODE_ALPHABET.length);
    code += ACCESS_CODE_ALPHABET[index] ?? "A";
  }
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

function hashAccessCode(code: string): string {
  return bcrypt.hashSync(code, BCRYPT_ROUNDS);
}

/**
 * The pepper for personal-code lookups. Deployment guidance is a random
 * secret of 32+ bytes; this function refuses anything shorter than 16
 * characters rather than silently falling back to a weaker store, and
 * personal-code creation fails closed (500, nothing inserted) when no
 * usable pepper is configured. Rotating the pepper invalidates every
 * stored lookup, so it must be treated as a permanent project secret,
 * not a rotatable credential.
 */
function configuredPepper(): string | null {
  const pepper = (Deno.env.get("ACCESS_CODE_PEPPER") ?? "").trim();
  return pepper.length >= MIN_ACCESS_CODE_PEPPER_LENGTH ? pepper : null;
}

/**
 * hex(HMAC_SHA256(pepper, upper(trim(code)))) — the exact normalisation
 * student-login applies before verify_access_code_lookup, so a code the
 * council pastes in any case resolves to the same stored lookup.
 */
async function computeCodeLookup(code: string, pepper: string): Promise<string> {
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
    encoder.encode(code.trim().toUpperCase()),
  );
  return Array.from(
    new Uint8Array(signature),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}

function parseExpiresAt(raw: unknown, req: Request): ExpiresParseResult {
  if (raw === undefined || raw === null) {
    return { ok: true, expiresAt: null };
  }

  if (typeof raw !== "string") {
    return {
      ok: false,
      response: json(
        400,
        { error: "expires_at must be a valid date and time." },
        req,
      ),
    };
  }

  const trimmedExpiresAt = raw.trim();
  const parsedExpiresAt = Date.parse(trimmedExpiresAt);
  if (
    trimmedExpiresAt.length === 0 ||
    trimmedExpiresAt.length > 64 ||
    Number.isNaN(parsedExpiresAt)
  ) {
    return {
      ok: false,
      response: json(
        400,
        { error: "expires_at must be a valid date and time." },
        req,
      ),
    };
  }

  if (parsedExpiresAt <= Date.now()) {
    return {
      ok: false,
      response: json(400, { error: "expires_at must be in the future." }, req),
    };
  }

  return { ok: true, expiresAt: new Date(parsedExpiresAt).toISOString() };
}

function isActiveAndUnexpired(row: {
  active: unknown;
  expires_at: unknown;
}): boolean {
  if (row.active !== true) {
    return false;
  }
  if (row.expires_at === null) {
    return true;
  }
  if (typeof row.expires_at !== "string") {
    return false;
  }
  const parsed = Date.parse(row.expires_at);
  return !Number.isNaN(parsed) && parsed > Date.now();
}

/**
 * True when an active, unexpired code is already bound to this email,
 * false when none is, and null when the lookup itself failed (callers
 * fail closed on null). Expired or deactivated codes do not block a
 * reissue for the same student.
 */
async function hasActiveBoundCode(
  admin: AdminClient,
  email: string,
): Promise<boolean | null> {
  try {
    const { data, error } = await admin
      .from("access_codes")
      .select("bound_email, active, expires_at")
      .eq("bound_email", email)
      .limit(5);

    if (error) {
      console.error("staff_admin_bound_email_lookup_failed", {
        code: dbErrorCode(error),
      });
      return null;
    }

    const rows = (data ?? []) as unknown as Array<{
      active: unknown;
      expires_at: unknown;
    }>;
    return rows.some((row) => isActiveAndUnexpired(row));
  } catch {
    console.error("staff_admin_bound_email_lookup_failed", {
      code: "unknown",
    });
    return null;
  }
}

/**
 * The subset of the given emails that already have an active, unexpired
 * bound code, or null when the lookup failed (callers then abort the
 * whole batch before inserting anything). Queried in chunks so a
 * 300-item batch stays a handful of bounded requests.
 */
async function existingActiveBoundEmails(
  admin: AdminClient,
  emails: string[],
): Promise<Set<string> | null> {
  const found = new Set<string>();

  try {
    for (let start = 0; start < emails.length; start += 100) {
      const chunk = emails.slice(start, start + 100);
      const { data, error } = await admin
        .from("access_codes")
        .select("bound_email, active, expires_at")
        .in("bound_email", chunk);

      if (error) {
        console.error("staff_admin_bound_email_lookup_failed", {
          code: dbErrorCode(error),
        });
        return null;
      }

      const rows = (data ?? []) as unknown as Array<{
        bound_email: unknown;
        active: unknown;
        expires_at: unknown;
      }>;
      for (const row of rows) {
        if (
          typeof row.bound_email === "string" &&
          isActiveAndUnexpired(row)
        ) {
          found.add(row.bound_email.toLowerCase());
        }
      }
    }
  } catch {
    console.error("staff_admin_bound_email_lookup_failed", {
      code: "unknown",
    });
    return null;
  }

  return found;
}

function toCreatedResponse(
  row: CreatedAccessCodeRow,
  plainCode: string,
): CreatedAccessCodeResponse {
  return {
    id: row.id,
    label: row.label,
    code: plainCode,
    max_students: row.max_students,
    bound_email: row.bound_email,
    email: row.bound_email,
    expires_at: row.expires_at,
  };
}

function hasOversizedDeclaredBody(req: Request): boolean {
  const contentLength = req.headers.get("content-length");
  if (contentLength === null) {
    return false;
  }
  const parsedLength = Number(contentLength);
  return Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES;
}

async function readJsonBody(req: Request): Promise<BodyReadResult> {
  if (hasOversizedDeclaredBody(req)) {
    return {
      ok: false,
      response: json(413, { error: "Request body too large." }, req),
    };
  }

  let rawBody = "";

  if (req.body === null) {
    // Some runtimes and test doubles expose only text(). Streamed bodies
    // below are capped while they are read instead of being fully buffered
    // before their size is known.
    try {
      rawBody = await req.text();
    } catch {
      return {
        ok: false,
        response: json(400, { error: "Invalid request." }, req),
      };
    }

    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
      return {
        ok: false,
        response: json(413, { error: "Request body too large." }, req),
      };
    }
  } else {
    const reader = req.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          return {
            ok: false,
            response: json(400, { error: "Invalid request." }, req),
          };
        }

        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            response: json(413, { error: "Request body too large." }, req),
          };
        }

        try {
          rawBody += decoder.decode(value, { stream: true });
        } catch {
          return {
            ok: false,
            response: json(400, { error: "Invalid request." }, req),
          };
        }
      }

      try {
        rawBody += decoder.decode();
      } catch {
        return {
          ok: false,
          response: json(400, { error: "Invalid request." }, req),
        };
      }
    } catch {
      return {
        ok: false,
        response: json(400, { error: "Invalid request." }, req),
      };
    } finally {
      reader.releaseLock();
    }
  }

  try {
    return { ok: true, payload: JSON.parse(rawBody) as unknown };
  } catch {
    return {
      ok: false,
      response: json(400, { error: "Invalid request." }, req),
    };
  }
}

// Fail closed: a present-but-unparseable banned_until must be treated as
// banned, never as "not banned". Only an absent/empty value means no ban.
function isBannedUntil(bannedUntil: unknown): boolean {
  if (bannedUntil === null || bannedUntil === undefined) {
    return false;
  }
  if (typeof bannedUntil === "string") {
    if (bannedUntil.trim() === "") {
      return false;
    }
    const parsed = Date.parse(bannedUntil);
    return Number.isNaN(parsed) ? true : parsed > Date.now();
  }
  if (typeof bannedUntil === "number" && Number.isFinite(bannedUntil)) {
    const milliseconds =
      bannedUntil > 100_000_000_000 ? bannedUntil : bannedUntil * 1000;
    return milliseconds > Date.now();
  }
  return true;
}

async function callerHasFutureBan(
  admin: AdminClient,
  userId: string,
): Promise<boolean> {
  try {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error || !data.user) {
      console.error("staff_admin_caller_lookup_failed", {
        code: error?.code ?? "unknown",
      });
      return true;
    }

    const user: unknown = data.user;
    let bannedUntil: unknown;
    if (user !== null && typeof user === "object") {
      bannedUntil = (user as Record<string, unknown>)["banned_until"];
    }
    return isBannedUntil(bannedUntil);
  } catch {
    console.error("staff_admin_caller_lookup_failed", { code: "unknown" });
    return true;
  }
}

/**
 * Runs auxiliary activity logging without delaying the staff response when
 * the Supabase runtime offers waitUntil. In runtimes without it (tests,
 * plain Deno) the log is awaited, preserving deterministic behaviour.
 * logActivity itself never throws; the catch here is a second belt.
 */
async function runAfterResponseLogging(task: Promise<void>): Promise<void> {
  const runtime: unknown = (
    globalThis as unknown as { EdgeRuntime?: unknown }
  ).EdgeRuntime;

  if (runtime !== null && typeof runtime === "object" && "waitUntil" in runtime) {
    const waitUntil: unknown = (
      runtime as { waitUntil: unknown }
    ).waitUntil;
    if (typeof waitUntil === "function") {
      try {
        (runtime as { waitUntil: (promise: Promise<void>) => void }).waitUntil(
          task,
        );
        return;
      } catch {
        // Fall through and await the task in this runtime instead.
      }
    }
  }

  await task;
}

/**
 * Writes the staff_action row for one successful action. `detail` gets the
 * action name, an optional target uuid / created row id, and optional
 * numeric extras (batch counts). Codes, passwords and target emails are
 * never passed here.
 */
async function logStaffAction(
  admin: AdminClient,
  req: Request,
  callerUserId: string,
  action: string,
  targetId?: string,
  extra?: Record<string, string | number | boolean | null>,
): Promise<void> {
  try {
    const device = deviceFromRequest(req);
    const detail: Record<string, string | number | boolean | null> = {
      action,
    };
    if (targetId !== undefined) {
      detail["target_id"] = targetId;
    }
    if (extra !== undefined) {
      for (const [key, value] of Object.entries(extra)) {
        detail[key] = value;
      }
    }
    const task = logActivity(admin, [
      {
        event: "staff_action",
        user_id: callerUserId,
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
        detail,
      },
    ]).catch(() => {
      console.error("staff_admin_activity_log_failed");
    });
    await runAfterResponseLogging(task);
  } catch {
    console.error("staff_admin_activity_log_failed");
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  const optionsResponse = handleOptions(req);
  if (optionsResponse) return optionsResponse;
  setRequestOrigin(req);

  if (req.method !== "POST") {
    return json(405, { error: "Method not allowed" }, req);
  }

  if (hasOversizedDeclaredBody(req)) {
    return json(413, { error: "Request body too large." }, req);
  }

  try {
    const caller = await getCaller(req);
    if (!caller) {
      return json(401, { error: "Sign in first." }, req);
    }

    const admin = adminClient();

    if (await callerHasFutureBan(admin, caller.userId)) {
      return json(
        403,
        { error: "You do not have permission to do that." },
        req,
      );
    }

    const role = await getRole(caller.userId);
    if (role !== "council" && role !== "owner") {
      return json(
        403,
        { error: "You do not have permission to do that." },
        req,
      );
    }

    const isOwner = role === "owner";

    const body = await readJsonBody(req);
    if (!body.ok) {
      return body.response;
    }
    const payload: unknown = body.payload;

    if (!isRecord(payload)) {
      return json(400, { error: "Invalid request." }, req);
    }

    const actionRaw: unknown = payload.action;
    if (typeof actionRaw !== "string" || actionRaw.trim() === "") {
      return json(400, { error: "Unknown action." }, req);
    }
    const action = actionRaw.trim();

    switch (action) {
      case "create_access_code": {
        if (typeof payload.label !== "string") {
          return json(400, { error: "A label is required." }, req);
        }

        const trimmedLabel = payload.label.trim();
        if (trimmedLabel.length < 1 || trimmedLabel.length > 120) {
          return json(
            400,
            { error: "Label must be between 1 and 120 characters." },
            req,
          );
        }
        // Postgres text cannot hold NUL and control bytes corrupt logs and
        // markup downstream; strip them after the length validation above.
        const label = stripControlChars(trimmedLabel).trim();
        if (label.length < 1) {
          return json(
            400,
            { error: "Label must be between 1 and 120 characters." },
            req,
          );
        }

        // Optional per-student binding. `email` is the field the client
        // sends; `bound_email` is accepted as an alias for robustness.
        let boundEmail: string | null = null;
        const emailRaw: unknown = payload.email ?? payload.bound_email;
        if (emailRaw !== undefined && emailRaw !== null) {
          const normalizedEmail = normalizeEmail(emailRaw);
          if (!normalizedEmail) {
            return json(400, { error: "A valid email is required." }, req);
          }
          boundEmail = normalizedEmail;
        }

        // max_students resolution: an explicit value always wins (null =
        // shared group code); when it is omitted an email-bound code
        // defaults to one student and an unbound code stays shared.
        let maxStudents: number | null;
        const maxStudentsRaw: unknown = payload.max_students;
        if (maxStudentsRaw === undefined) {
          maxStudents = boundEmail ? 1 : null;
        } else if (maxStudentsRaw === null) {
          maxStudents = null;
        } else if (
          typeof maxStudentsRaw === "number" &&
          Number.isSafeInteger(maxStudentsRaw) &&
          maxStudentsRaw >= 1 &&
          maxStudentsRaw <= MAX_MAX_STUDENTS
        ) {
          maxStudents = maxStudentsRaw;
        } else {
          return json(
            400,
            {
              error:
                "max_students must be a positive whole number or null.",
            },
            req,
          );
        }
        const isPersonal = maxStudents !== null;

        const expiresParsed = parseExpiresAt(payload.expires_at, req);
        if (!expiresParsed.ok) {
          return expiresParsed.response;
        }
        const expiresAt = expiresParsed.expiresAt;

        let plainCode: string;
        let codeGenerated = false;
        const codeRaw: unknown = payload.code;

        if (codeRaw === undefined || codeRaw === null) {
          plainCode = generateAccessCode();
          codeGenerated = true;
        } else {
          if (typeof codeRaw !== "string") {
            return json(400, { error: "Access code must be text." }, req);
          }

          const suppliedCode = codeRaw.trim();
          if (!ACCESS_CODE_PATTERN.test(suppliedCode)) {
            return json(
              400,
              {
                error: "Access code must be 10 to 72 printable characters.",
              },
              req,
            );
          }
          plainCode = suppliedCode;
        }

        if (isPersonal) {
          const pepper = configuredPepper();
          if (!pepper) {
            console.error("staff_admin_access_code_pepper_missing");
            return json(
              500,
              { error: "Could not create that access code. Try again." },
              req,
            );
          }

          // One live personal code per student email: a double submit or
          // a re-paste must not mint a second valid code for the same
          // student. (A concurrent double submit can still race this
          // pre-check; the unique code_lookup index bounds the damage to
          // a colliding code, and reissue after expiry/revocation stays
          // possible because only active, unexpired rows count here.)
          if (boundEmail) {
            const duplicate = await hasActiveBoundCode(admin, boundEmail);
            if (duplicate === null) {
              return json(
                500,
                { error: "Could not create that access code. Try again." },
                req,
              );
            }
            if (duplicate) {
              return json(
                409,
                {
                  error:
                    "An access code for that email already exists.",
                },
                req,
              );
            }
          }

          // A hand-supplied personal code must not reuse a live shared
          // code's plaintext: student-login resolves lookups first, so a
          // collision would shadow the shared code. Generated codes are
          // random over a ~31^12 space and skip this extra round trip.
          if (!codeGenerated) {
            const { data: legacyData, error: legacyError } =
              await admin.rpc("verify_access_code", {
                p_code: plainCode.toUpperCase(),
              });

            if (legacyError) {
              console.error("staff_admin_access_code_verify_failed", {
                code: dbErrorCode(legacyError),
              });
              return json(
                500,
                { error: "Could not create that access code. Try again." },
                req,
              );
            }

            if (legacyData) {
              return json(
                409,
                { error: "That access code is already in use." },
                req,
              );
            }
          }

          const maxAttempts = codeGenerated ? 3 : 1;
          let createdRow: CreatedAccessCodeRow | null = null;
          let createdPlainCode = plainCode;

          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            const attemptedCode =
              attempt === 0 ? plainCode : generateAccessCode();
            createdPlainCode = attemptedCode;
            const lookup = await computeCodeLookup(attemptedCode, pepper);

            const { data: existingLookupData, error: existingLookupError } =
              await admin.rpc("verify_access_code_lookup", {
                p_lookup: lookup,
              });

            if (existingLookupError) {
              console.error("staff_admin_access_code_lookup_failed", {
                code: dbErrorCode(existingLookupError),
              });
              return json(
                500,
                { error: "Could not create that access code. Try again." },
                req,
              );
            }

            if (existingLookupData) {
              if (attempt < maxAttempts - 1) {
                continue;
              }
              if (codeGenerated) {
                return json(
                  500,
                  { error: "Could not create that access code. Try again." },
                  req,
                );
              }
              return json(
                409,
                { error: "That access code is already in use." },
                req,
              );
            }

            const { data: insertData, error: insertError } = await admin
              .from("access_codes")
              .insert({
                label,
                code_hash: null,
                code_lookup: lookup,
                active: true,
                expires_at: expiresAt,
                created_by: caller.userId,
                max_students: maxStudents,
                bound_email: boundEmail,
              })
              .select("id, label, max_students, bound_email, expires_at")
              .single();

            if (!insertError) {
              createdRow = insertData as unknown as CreatedAccessCodeRow | null;
              break;
            }

            if (isUniqueViolation(insertError)) {
              if (attempt < maxAttempts - 1) {
                continue;
              }
              if (codeGenerated) {
                return json(
                  500,
                  { error: "Could not create that access code. Try again." },
                  req,
                );
              }
              return json(
                409,
                { error: "That access code is already in use." },
                req,
              );
            }

            console.error("staff_admin_create_access_code_failed", {
              code: dbErrorCode(insertError),
            });
            return json(
              500,
              { error: "Could not create that access code. Try again." },
              req,
            );
          }

          if (!createdRow) {
            console.error("staff_admin_create_access_code_missing_row");
            return json(
              500,
              { error: "Could not create that access code. Try again." },
              req,
            );
          }

          await logStaffAction(
            admin,
            req,
            caller.userId,
            "create_access_code",
            createdRow.id,
          );

          return json(200, toCreatedResponse(createdRow, createdPlainCode), req);
        }

        // Shared / legacy path: bcrypt only, code_lookup stays NULL.
        // verify_access_code only matches ACTIVE, unexpired codes. It
        // therefore detects a duplicate of a live code, but cannot detect
        // plain-code reuse of an expired or deactivated row; closing that
        // needs a database-side fingerprint (see docs/audit/b04_docs.md).
        const { data: existingCodeData, error: existingCodeError } =
          await admin.rpc("verify_access_code", { p_code: plainCode });

        if (existingCodeError) {
          console.error("staff_admin_access_code_verify_failed", {
            code: dbErrorCode(existingCodeError),
          });
          return json(
            500,
            { error: "Could not create that access code. Try again." },
            req,
          );
        }

        if (existingCodeData) {
          return json(
            409,
            { error: "That access code is already in use." },
            req,
          );
        }

        // Mirror-image of the personal check above: when a pepper is
        // configured, a shared plaintext that already exists as a
        // personal code would be shadowed at login (lookup resolves
        // first), so refuse it. Without a pepper there are no personal
        // lookups to collide with and the check is skipped.
        const optionalPepper = (Deno.env.get("ACCESS_CODE_PEPPER") ?? "").trim();
        if (optionalPepper) {
          const lookup = await computeCodeLookup(plainCode, optionalPepper);
          const { data: existingLookupData, error: existingLookupError } =
            await admin.rpc("verify_access_code_lookup", {
              p_lookup: lookup,
            });

          if (existingLookupError) {
            console.error("staff_admin_access_code_lookup_failed", {
              code: dbErrorCode(existingLookupError),
            });
            return json(
              500,
              { error: "Could not create that access code. Try again." },
              req,
            );
          }

          if (existingLookupData) {
            return json(
              409,
              { error: "That access code is already in use." },
              req,
            );
          }
        }

        const codeHash = hashAccessCode(plainCode);

        const { data, error } = await admin
          .from("access_codes")
          .insert({
            label,
            code_hash: codeHash,
            code_lookup: null,
            active: true,
            expires_at: expiresAt,
            created_by: caller.userId,
            max_students: null,
            bound_email: boundEmail,
          })
          .select("id, label, max_students, bound_email, expires_at")
          .single();

        if (error) {
          if (isUniqueViolation(error)) {
            return json(
              409,
              { error: "That access code is already in use." },
              req,
            );
          }
          console.error("staff_admin_create_access_code_failed", {
            code: dbErrorCode(error),
          });
          return json(
            500,
            { error: "Could not create that access code. Try again." },
            req,
          );
        }

        const created = data as unknown as CreatedAccessCodeRow | null;
        if (!created) {
          console.error("staff_admin_create_access_code_missing_row");
          return json(
            500,
            { error: "Could not create that access code. Try again." },
            req,
          );
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "create_access_code",
          created.id,
        );

        return json(200, toCreatedResponse(created, plainCode), req);
      }

      case "create_access_codes_batch": {
        const itemsRaw: unknown = payload.items;
        if (!Array.isArray(itemsRaw)) {
          return json(
            400,
            { error: "items must be an array." },
            req,
          );
        }
        if (itemsRaw.length < 1 || itemsRaw.length > MAX_BATCH_ITEMS) {
          return json(
            400,
            { error: "items must contain between 1 and 300 entries." },
            req,
          );
        }

        const expiresParsed = parseExpiresAt(payload.expires_at, req);
        if (!expiresParsed.ok) {
          return expiresParsed.response;
        }
        const expiresAt = expiresParsed.expiresAt;

        // Fail closed before inserting anything: without a usable pepper
        // no personal lookup can be minted, and minting a partial batch
        // of unusable rows would strand students without a workable code.
        const pepper = configuredPepper();
        if (!pepper) {
          console.error("staff_admin_access_code_pepper_missing");
          return json(
            500,
            { error: "Could not create those access codes. Try again." },
            req,
          );
        }

        // Pass 1: per-item validation only (no writes yet), so a malformed
        // or duplicated entry never leaves a half-created batch behind
        // beyond the per-item failures the council is told about.
        const candidates: BatchCandidate[] = [];
        const failedIndexed: IndexedBatchFailure[] = [];
        const seenEmails = new Set<string>();

        for (let index = 0; index < itemsRaw.length; index += 1) {
          const item: unknown = itemsRaw[index];

          if (!isRecord(item)) {
            failedIndexed.push({
              index,
              email: "",
              error: "Each item must have a name and email.",
            });
            continue;
          }

          const emailRaw: unknown = item.email ?? item.bound_email;
          const email = normalizeEmail(emailRaw);
          if (!email) {
            failedIndexed.push({
              index,
              email: reportableEmail(emailRaw),
              error: "A valid email is required.",
            });
            continue;
          }

          if (seenEmails.has(email)) {
            failedIndexed.push({
              index,
              email,
              error: "Duplicate email in this batch.",
            });
            continue;
          }
          seenEmails.add(email);

          const nameRaw: unknown =
            item.name ?? item.full_name ?? item.label;
          if (typeof nameRaw !== "string") {
            failedIndexed.push({
              index,
              email,
              error: "A name is required.",
            });
            continue;
          }

          const trimmedName = nameRaw.trim();
          if (trimmedName.length < 1 || trimmedName.length > 120) {
            failedIndexed.push({
              index,
              email,
              error: "Name must be between 1 and 120 characters.",
            });
            continue;
          }

          const name = stripControlChars(trimmedName).trim();
          if (name.length < 1) {
            failedIndexed.push({
              index,
              email,
              error: "Name must be between 1 and 120 characters.",
            });
            continue;
          }

          candidates.push({ index, name, email });
        }

        // Pass 2: one bounded existing-code check for the whole batch.
        // If this lookup fails, abort before any insert (500) instead of
        // risking duplicate personal codes for the same students.
        const existingBound = await existingActiveBoundEmails(
          admin,
          candidates.map((candidate) => candidate.email),
        );
        if (existingBound === null) {
          return json(
            500,
            { error: "Could not create those access codes. Try again." },
            req,
          );
        }

        const toCreate: BatchCandidate[] = [];
        for (const candidate of candidates) {
          if (existingBound.has(candidate.email)) {
            failedIndexed.push({
              index: candidate.index,
              email: candidate.email,
              error: "An access code for that email already exists.",
            });
          } else {
            toCreate.push(candidate);
          }
        }

        // Pass 3: insert each survivor independently and report per-item
        // failures. A generated-code collision retries with a fresh code;
        // any other failure is reported for that row only and the batch
        // continues, so one bad row never discards the working ones.
        const created: CreatedAccessCodeResponse[] = [];

        for (const candidate of toCreate) {
          let createdRow: CreatedAccessCodeRow | null = null;
          let createdPlainCode = "";
          let failure: "conflict" | "error" | null = null;

          for (let attempt = 0; attempt < 3; attempt += 1) {
            const attemptedCode = generateAccessCode();
            createdPlainCode = attemptedCode;
            const lookup = await computeCodeLookup(attemptedCode, pepper);

            const { data: insertData, error: insertError } = await admin
              .from("access_codes")
              .insert({
                label: candidate.name,
                code_hash: null,
                code_lookup: lookup,
                active: true,
                expires_at: expiresAt,
                created_by: caller.userId,
                max_students: 1,
                bound_email: candidate.email,
              })
              .select("id, label, max_students, bound_email, expires_at")
              .single();

            if (!insertError) {
              createdRow =
                insertData as unknown as CreatedAccessCodeRow | null;
              failure = null;
              break;
            }

            if (isUniqueViolation(insertError)) {
              failure = "conflict";
              continue;
            }

            console.error("staff_admin_create_access_codes_batch_failed", {
              code: dbErrorCode(insertError),
            });
            failure = "error";
            break;
          }

          if (createdRow) {
            created.push(toCreatedResponse(createdRow, createdPlainCode));
          } else {
            failedIndexed.push({
              index: candidate.index,
              email: candidate.email,
              error:
                failure === "conflict"
                  ? "That access code is already in use."
                  : "Could not create that access code.",
            });
          }
        }

        failedIndexed.sort((a, b) => a.index - b.index);
        const failed = failedIndexed.map((entry) => ({
          email: entry.email,
          error: entry.error,
        }));

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "create_access_codes_batch",
          undefined,
          { created: created.length, failed: failed.length },
        );

        return json(200, { created, failed }, req);
      }

      case "set_access_code_active": {
        const idRaw: unknown = payload.id;
        if (!isUuid(idRaw)) {
          return json(
            400,
            { error: "A valid access code id is required." },
            req,
          );
        }
        const accessCodeId = idRaw;

        const activeRaw: unknown = payload.active;
        if (typeof activeRaw !== "boolean") {
          return json(400, { error: "active must be true or false." }, req);
        }
        const active = activeRaw;

        const { data, error } = await admin
          .from("access_codes")
          .update({ active })
          .eq("id", accessCodeId)
          .select("id")
          .maybeSingle();

        if (error) {
          console.error("staff_admin_set_access_code_active_failed", {
            code: error.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not update that access code. Try again." },
            req,
          );
        }

        if (!data) {
          return json(404, { error: "Access code not found." }, req);
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "set_access_code_active",
          accessCodeId,
        );

        return json(200, { ok: true }, req);
      }

      case "set_student_status": {
        const userIdRaw: unknown = payload.user_id;
        if (!isUuid(userIdRaw)) {
          return json(
            400,
            { error: "A valid student user id is required." },
            req,
          );
        }
        const userId = userIdRaw;

        const statusRaw: unknown = payload.status;
        if (statusRaw !== "active" && statusRaw !== "revoked") {
          return json(
            400,
            { error: "status must be active or revoked." },
            req,
          );
        }
        const status = statusRaw;

        const { data: targetRoleData, error: targetRoleError } = await admin
          .from("user_roles")
          .select("user_id, role")
          .eq("user_id", userId)
          .maybeSingle();

        if (targetRoleError) {
          console.error("staff_admin_student_role_lookup_failed", {
            code: targetRoleError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not update that student. Try again." },
            req,
          );
        }

        if (targetRoleData) {
          return json(
            403,
            { error: "You do not have permission to do that." },
            req,
          );
        }

        const { data: existingData, error: existingError } = await admin
          .from("students")
          .select("user_id, status")
          .eq("user_id", userId)
          .maybeSingle();

        if (existingError) {
          console.error("staff_admin_student_load_failed", {
            code: existingError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not update that student. Try again." },
            req,
          );
        }

        const existing = existingData as {
          user_id: string;
          status: string;
        } | null;

        if (!existing) {
          return json(404, { error: "Student not found." }, req);
        }

        const { error: updateError } = await admin
          .from("students")
          .update({ status })
          .eq("user_id", userId);

        if (updateError) {
          console.error("staff_admin_student_update_failed", {
            code: updateError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not update that student. Try again." },
            req,
          );
        }

        const { error: banError } = await admin.auth.admin.updateUserById(
          userId,
          {
            ban_duration: status === "revoked" ? "876000h" : "none",
          },
        );

        if (banError) {
          const { error: rollbackError } = await admin
            .from("students")
            .update({ status: existing.status })
            .eq("user_id", userId);

          if (rollbackError) {
            console.error("staff_admin_student_status_rollback_failed", {
              code: rollbackError.code ?? "unknown",
            });
          }

          console.error("staff_admin_student_ban_failed", {
            code: banError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not update that student. Try again." },
            req,
          );
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "set_student_status",
          userId,
        );

        return json(200, { ok: true }, req);
      }

      case "reset_user_devices": {
        const userIdRaw: unknown = payload.user_id;
        if (!isUuid(userIdRaw)) {
          return json(
            400,
            { error: "A valid student user id is required." },
            req,
          );
        }
        const userId = userIdRaw;

        // Devices are a student concept. A staff target (including the
        // hidden owner) is refused with the generic permission error so
        // the response never confirms which role an account holds.
        const { data: targetRoleData, error: targetRoleError } = await admin
          .from("user_roles")
          .select("user_id, role")
          .eq("user_id", userId)
          .maybeSingle();

        if (targetRoleError) {
          console.error("staff_admin_reset_devices_role_lookup_failed", {
            code: targetRoleError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not reset that student's devices. Try again." },
            req,
          );
        }

        if (targetRoleData) {
          return json(
            403,
            { error: "You do not have permission to do that." },
            req,
          );
        }

        const { data: studentData, error: studentError } = await admin
          .from("students")
          .select("user_id")
          .eq("user_id", userId)
          .maybeSingle();

        if (studentError) {
          console.error("staff_admin_reset_devices_student_load_failed", {
            code: studentError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not reset that student's devices. Try again." },
            req,
          );
        }

        if (!studentData) {
          return json(404, { error: "Student not found." }, req);
        }

        const { data: deletedData, error: rpcError } = await admin.rpc(
          "reset_user_devices",
          { p_user_id: userId },
        );

        if (rpcError) {
          console.error("staff_admin_reset_user_devices_failed", {
            code: dbErrorCode(rpcError),
          });
          return json(
            500,
            { error: "Could not reset that student's devices. Try again." },
            req,
          );
        }

        if (
          typeof deletedData !== "number" ||
          !Number.isSafeInteger(deletedData) ||
          deletedData < 0
        ) {
          console.error("staff_admin_reset_user_devices_invalid_count");
          return json(
            500,
            { error: "Could not reset that student's devices. Try again." },
            req,
          );
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "reset_user_devices",
          userId,
        );

        return json(200, { deleted: deletedData }, req);
      }

      case "create_council": {
        if (!isOwner) {
          return json(
            403,
            { error: "Only the owner can perform this action." },
            req,
          );
        }

        const email = normalizeEmail(payload.email);
        if (!email) {
          return json(400, { error: "A valid email is required." }, req);
        }

        const passwordRaw: unknown = payload.password;
        if (
          typeof passwordRaw !== "string" ||
          passwordRaw.length < 12 ||
          passwordRaw.length > 256
        ) {
          return json(
            400,
            { error: "Password must be between 12 and 256 characters." },
            req,
          );
        }
        const password = passwordRaw;

        let fullName: string | undefined;
        const fullNameRaw: unknown = payload.full_name;

        if (fullNameRaw !== undefined && fullNameRaw !== null) {
          if (typeof fullNameRaw !== "string") {
            return json(400, { error: "full_name must be text." }, req);
          }

          const trimmedFullName = fullNameRaw.trim();
          if (trimmedFullName.length < 1 || trimmedFullName.length > 80) {
            return json(
              400,
              { error: "full_name must be between 1 and 80 characters." },
              req,
            );
          }
          const cleanedFullName = stripControlChars(trimmedFullName).trim();
          if (cleanedFullName.length < 1) {
            return json(
              400,
              { error: "full_name must be between 1 and 80 characters." },
              req,
            );
          }
          fullName = cleanedFullName;
        }

        const { data: createData, error: createError } =
          await admin.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            ...(fullName ? { user_metadata: { full_name: fullName } } : {}),
          });

        if (createError) {
          const createMessage = createError.message.toLowerCase();

          if (
            createError.code === "email_exists" ||
            createMessage.includes("already registered") ||
            createMessage.includes("already exists")
          ) {
            return json(
              409,
              { error: "An account with that email already exists." },
              req,
            );
          }

          if (errorStatus(createError) === 422) {
            return json(
              400,
              { error: "A valid email and password are required." },
              req,
            );
          }

          console.error("staff_admin_create_council_failed", {
            code: createError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not create that council account. Try again." },
            req,
          );
        }

        const createdUserId = createData.user?.id;
        if (!createdUserId) {
          console.error("staff_admin_create_council_missing_user");
          return json(
            500,
            { error: "Could not create that council account. Try again." },
            req,
          );
        }

        const { error: roleError } = await admin.from("user_roles").insert({
          user_id: createdUserId,
          role: "council",
        });

        if (roleError) {
          console.error("staff_admin_create_council_role_insert_failed", {
            code: roleError.code ?? "unknown",
          });

          const { error: cleanupError } =
            await admin.auth.admin.deleteUser(createdUserId);

          if (cleanupError) {
            console.error("staff_admin_create_council_cleanup_failed", {
              code: cleanupError.code ?? "unknown",
            });
            // Never leave a live orphan auth account behind: an unbanned
            // user with no role could be claimed through the student path.
            const { error: banCleanupError } =
              await admin.auth.admin.updateUserById(createdUserId, {
                ban_duration: "876000h",
              });
            if (banCleanupError) {
              console.error("staff_admin_create_council_ban_cleanup_failed", {
                code: banCleanupError.code ?? "unknown",
              });
            }
          }

          return json(
            500,
            { error: "Could not create that council account. Try again." },
            req,
          );
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "create_council",
          createdUserId,
        );

        return json(200, { user_id: createdUserId }, req);
      }

      case "remove_council": {
        if (!isOwner) {
          return json(
            403,
            { error: "Only the owner can perform this action." },
            req,
          );
        }

        const userIdRaw: unknown = payload.user_id;
        if (!isUuid(userIdRaw)) {
          return json(
            400,
            { error: "A valid council user id is required." },
            req,
          );
        }
        const userId = userIdRaw;

        const { data: roleData, error: roleError } = await admin
          .from("user_roles")
          .select("user_id, role")
          .eq("user_id", userId)
          .maybeSingle();

        if (roleError) {
          console.error("staff_admin_remove_council_role_load_failed", {
            code: roleError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not remove that council account. Try again." },
            req,
          );
        }

        const existingRole = roleData as {
          user_id: string;
          role: string;
        } | null;

        if (!existingRole) {
          return json(404, { error: "Council account not found." }, req);
        }

        if (existingRole.role !== "council") {
          return json(
            403,
            { error: "Only council accounts can be removed." },
            req,
          );
        }

        const { error: deleteError } = await admin
          .from("user_roles")
          .delete()
          .eq("user_id", userId);

        if (deleteError) {
          console.error("staff_admin_remove_council_delete_failed", {
            code: deleteError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not remove that council account. Try again." },
            req,
          );
        }

        const { error: banError } = await admin.auth.admin.updateUserById(
          userId,
          { ban_duration: "876000h" },
        );

        if (banError) {
          const { error: restoreError } = await admin
            .from("user_roles")
            .insert({ user_id: userId, role: "council" });

          if (restoreError) {
            console.error("staff_admin_remove_council_restore_failed", {
              code: restoreError.code ?? "unknown",
            });
            // Role row gone and ban failed: an active orphan account would
            // remain claimable through the student path. Deleting the auth
            // user is the last consistent state available to this function.
            const { error: deleteUserError } =
              await admin.auth.admin.deleteUser(userId);
            if (deleteUserError) {
              console.error(
                "staff_admin_remove_council_delete_fallback_failed",
                { code: deleteUserError.code ?? "unknown" },
              );
            } else {
              console.error(
                "staff_admin_remove_council_deleted_after_restore_failure",
              );
            }
          }

          console.error("staff_admin_remove_council_ban_failed", {
            code: banError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not remove that council account. Try again." },
            req,
          );
        }

        await logStaffAction(
          admin,
          req,
          caller.userId,
          "remove_council",
          userId,
        );

        return json(200, { ok: true }, req);
      }

      case "list_council": {
        // Read-only for the whole staff (contract v3.9): a council caller
        // may list council members, but the query below only ever selects
        // role = 'council', so the hidden owner account can never appear.
        // Creation and removal above remain owner-only.
        const { data: roleData, error: roleError } = await admin
          .from("user_roles")
          .select("user_id, created_at")
          .eq("role", "council")
          .order("created_at", { ascending: true });

        if (roleError) {
          console.error("staff_admin_list_council_roles_failed", {
            code: roleError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not list council accounts. Try again." },
            req,
          );
        }

        const roleRows = (roleData ?? []) as unknown as CouncilRoleRow[];

        if (roleRows.length === 0) {
          return json(200, { council: [] }, req);
        }

        const council: CouncilMember[] = [];

        for (const row of roleRows) {
          const { data, error } = await admin.auth.admin.getUserById(
            row.user_id,
          );

          if (error) {
            console.error("staff_admin_list_council_user_failed", {
              code: error.code ?? "unknown",
            });
            if (error.code === "user_not_found" || errorStatus(error) === 404) {
              continue;
            }
            return json(
              500,
              { error: "Could not list council accounts. Try again." },
              req,
            );
          }

          if (!data.user?.email) {
            console.error("staff_admin_list_council_user_failed", {
              code: "missing_email",
            });
            continue;
          }

          council.push({
            user_id: row.user_id,
            email: data.user.email,
            created_at: row.created_at,
          });
        }

        return json(200, { council }, req);
      }

      default: {
        return json(400, { error: "Unknown action." }, req);
      }
    }
  } catch {
    console.error("staff_admin_unexpected_failure");
    return json(
      500,
      { error: "Could not process that request. Try again." },
      req,
    );
  }
});
