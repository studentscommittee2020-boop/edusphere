import { getClientInfo } from "@/lib/device";
import type {
  AbuseFlag,
  AbuseFlagKind,
  AccessCodeRow,
  ActivityEvent,
  ActivityEventType,
  ActivityQuery,
  BatchCodeInput,
  ClientErrorSummary,
  ClientInfo,
  CouncilMember,
  CreatedAccessCode,
  DeviceInfo,
  DocKind,
  DocumentAccess,
  DocumentFilters,
  ExamType,
  PortalDocument,
  PortalStats,
  RecentLogin,
  Role,
  SignInResult,
  StudentRow,
  TermsStatus,
  Track,
  TrackEvent,
  UploadMeta,
  UserDeviceRow,
} from "@/types/portal";
import * as mock from "./portalMock";

/**
 * Portal service layer. Every function is async and throws a plain
 * `Error` with a user-readable message. When `VITE_PORTAL_MOCK === '1'`,
 * each function delegates to `portalMock.ts`.
 *
 * Real mode talks to the same-origin Pages Functions API (`/api/...`):
 * the `es_session` cookie carries the session, state-changing requests
 * carry `X-Requested-With: portal` (CSRF), and calls the server records
 * device facts on also carry `x-device-id` / `x-session-id`.
 *
 * Opening a document is a two-step exchange: a grant call issues a
 * short-lived single-use grant, then an open call with that grant
 * returns the per-request stamped PDF bytes.
 */

const USE_MOCK: boolean = import.meta.env.VITE_PORTAL_MOCK === "1";

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_SERVER_MESSAGE_CHARS = 500;
const MAX_SEARCH_CHARS = 100;
const MAX_TRACK_EVENTS_PER_POST = 25;
const MAX_TRACK_BODY_CHARS = 28000;
const MAX_BATCH_CODES = 300;
const DETAIL_MAX_KEYS = 20;
const DETAIL_KEY_MAX_LENGTH = 40;
const DETAIL_STRING_MAX_LENGTH = 500;
const DETAIL_DANGEROUS_KEYS: ReadonlySet<string> = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

const TRACKS: ReadonlySet<Track> = new Set<Track>(["french", "english", "arabic"]);
const DOC_KINDS: ReadonlySet<DocKind> = new Set<DocKind>(
  ["past_exam", "mock_exam", "guide", "notes", "other"],
);
const EXAM_TYPES: ReadonlySet<ExamType> = new Set<ExamType>(
  ["midterm", "final", "resit", "other"],
);
const ACTIVITY_EVENT_TYPES: ReadonlySet<ActivityEventType> = new Set<ActivityEventType>([
  "login", "login_failed", "logout", "page", "doc_view", "doc_open",
  "doc_close", "violation", "client_error", "staff_action", "consent",
]);
const ABUSE_FLAG_KINDS: ReadonlySet<AbuseFlagKind> = new Set<AbuseFlagKind>([
  "many_devices", "many_ips", "many_countries", "heavy_viewing",
  "many_documents", "violations", "failed_logins", "shared_device",
]);
type DeviceTypeValue = Exclude<DeviceInfo["device_type"], null>;
const DEVICE_TYPES: ReadonlySet<DeviceTypeValue> = new Set<DeviceTypeValue>([
  "mobile", "tablet", "desktop", "bot", "unknown",
]);

type UnknownRecord = Record<string, unknown>;

interface CourseFacet {
  semester: string;
  track: Track;
  course: string;
  kind: DocKind;
  count: number;
}

interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  fallback: string;
  includeDeviceHeaders?: boolean;
}

const GENERIC_SIGN_IN_MESSAGE = "Invalid name, email or access code";
const SIGN_IN_FALLBACK_MESSAGE =
  "We could not sign you in. Check your email, your full name (students only) and your password or access code. If you pasted it, remove any extra spaces.";
const SESSION_EXPIRED_MESSAGE = "Your session has expired. Please sign in again.";
const TERMS_REQUIRED_PREFIX = "terms_required";
const TERMS_REQUIRED_MESSAGE = "Accept the terms first.";
const NETWORK_MESSAGE =
  "Could not reach the server. Check your connection and try again.";

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function getStringField(record: UnknownRecord, key: string): string | null {
  return stringOrNull(record[key]);
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanEmail(value: unknown): string {
  return trimmed(value).toLowerCase();
}

function requireId(value: unknown, message: string): string {
  const id = trimmed(value);
  if (!id) throw new Error(message);
  return id;
}

function cleanExpiresAt(value: unknown): string {
  const expiresAt = trimmed(value);
  if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error("Choose a valid expiry date.");
  }
  return expiresAt;
}

function setParam(params: URLSearchParams, key: string, value: string | undefined): void {
  if (value) params.set(key, value);
}

function rawNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toCountValue(value: unknown): number {
  return rawNumber(value) ?? 0;
}

function parseOptionalCount(value: unknown): number | null {
  const parsed = rawNumber(value);
  return parsed === null ? null : Math.trunc(parsed);
}

function parseMaxStudents(value: unknown): number | null {
  const parsed = parseOptionalCount(value);
  return parsed !== null && parsed >= 1 ? parsed : null;
}

function parseMaybeJsonString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function toBooleanValue(value: unknown): boolean {
  return value === true || value === 1 || value === "1" || value === "true";
}

function toDeviceType(value: unknown): DeviceInfo["device_type"] {
  return typeof value === "string" && DEVICE_TYPES.has(value as DeviceTypeValue)
    ? (value as DeviceTypeValue)
    : null;
}

function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ");
}

function toDetailRecord(value: unknown): Record<string, string | number | boolean | null> {
  const parsed = parseMaybeJsonString(value);
  if (!isRecord(parsed)) return {};
  const detail: Record<string, string | number | boolean | null> = {};
  let count = 0;
  for (const [rawKey, entry] of Object.entries(parsed)) {
    if (count >= DETAIL_MAX_KEYS) break;
    const key = stripControlChars(rawKey).trim().slice(0, DETAIL_KEY_MAX_LENGTH);
    if (!key || DETAIL_DANGEROUS_KEYS.has(key)) continue;
    detail[key] =
      entry === null ||
      typeof entry === "number" ||
      typeof entry === "boolean"
        ? entry
        : typeof entry === "string"
          ? stripControlChars(entry).slice(0, DETAIL_STRING_MAX_LENGTH)
          : null;
    count += 1;
  }
  return detail;
}

function deviceFromRecord(row: UnknownRecord): DeviceInfo {
  return {
    device_id: stringOrNull(row["device_id"]),
    browser: stringOrNull(row["browser"]),
    os: stringOrNull(row["os"]),
    device_type: toDeviceType(row["device_type"]),
    ip: stringOrNull(row["ip"]),
    country: stringOrNull(row["country"]),
    city: stringOrNull(row["city"]),
    screen: stringOrNull(row["screen"]),
    language: stringOrNull(row["language"]),
    timezone: stringOrNull(row["timezone"]),
    user_agent: stringOrNull(row["user_agent"]),
  };
}

function toDeviceInfo(value: unknown): DeviceInfo | null {
  const record = parseMaybeJsonString(value);
  return isRecord(record) ? deviceFromRecord(record) : null;
}

function getClientInfoSafe(): ClientInfo | null {
  try {
    const client: unknown = getClientInfo();
    return isRecord(client) ? (client as unknown as ClientInfo) : null;
  } catch {
    return null;
  }
}

function deviceHeaders(): Record<string, string> {
  const client = getClientInfoSafe();
  if (!client) return {};
  const headers: Record<string, string> = {};
  if (typeof client.device_id === "string" && client.device_id) {
    headers["x-device-id"] = client.device_id;
  }
  if (typeof client.session_id === "string" && client.session_id) {
    headers["x-session-id"] = client.session_id;
  }
  return headers;
}

function isRoleValue(value: unknown): value is Role {
  return value === "student" || value === "council" || value === "owner";
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

function topOrNested(
  payload: unknown,
  topKeys: readonly string[],
  nestedKeys: readonly string[],
): string | null {
  if (!isRecord(payload)) return null;
  for (const key of topKeys) {
    const value = getStringField(payload, key);
    if (value) return value;
  }
  const nested: unknown = payload["error"];
  if (isRecord(nested)) {
    for (const key of nestedKeys) {
      const value = getStringField(nested, key);
      if (value) return value;
    }
  }
  return null;
}

function extractErrorMessage(payload: unknown): string | null {
  return topOrNested(payload, ["error", "message"], ["message", "error"]);
}

function getErrorCode(payload: unknown): string | null {
  return topOrNested(payload, ["code"], ["code"]);
}

/**
 * True when an error means the student must accept the current terms
 * before a document can open. `getDocumentAccess` surfaces that case
 * as an `Error` whose message starts with `terms_required`; a `code`
 * field of `terms_required` on a plain object is accepted too.
 */
export function isTermsRequiredError(error: unknown): boolean {
  if (getErrorCode(error) === TERMS_REQUIRED_PREFIX) return true;
  const message = messageOf(error).trim().toLowerCase();
  return (
    message.includes(TERMS_REQUIRED_PREFIX) ||
    message.includes(TERMS_REQUIRED_MESSAGE.toLowerCase())
  );
}

/**
 * Short deliberate server messages pass through unchanged. Anything
 * very long, or transport wording that leaks library internals, is
 * replaced by the caller's operation-specific fallback.
 */
function serverMessageOrFallback(message: string | null, fallback: string): string | null {
  if (message === null) return null;
  const text = message.trim();
  if (!text) return null;
  if (text.length > MAX_SERVER_MESSAGE_CHARS) return fallback;
  const lower = text.toLowerCase();
  if (
    ["edge function returned", "non-2xx", "functionsfetcherror"].some((p) =>
      lower.includes(p),
    )
  ) {
    return fallback;
  }
  return text;
}

// `null` result means "use the caller's fallback". Order is the
// precedence the old if-chain applied; keep groups with the same
// outcome together in this order.
const ERROR_RULES: readonly (readonly [readonly string[], string | null])[] = [
  [
    ["jwt expired", "token has expired", "session has expired", "session expired"],
    SESSION_EXPIRED_MESSAGE,
  ],
  [["invalid login credentials"], "Invalid email or password."],
  [
    ["failed to fetch", "networkerror", "network error", "failed to send a request", "load failed"],
    NETWORK_MESSAGE,
  ],
  [
    ["edge function returned", "non-2xx", "functionsfetcherror", "invalid api key", "no api key found"],
    null,
  ],
  [
    ["staff access required", "permission denied", "row-level security", "not authorized", "forbidden"],
    "You do not have permission to perform this action.",
  ],
  // The hidden owner role is never named in user-facing copy: a server
  // message such as "Owner only" must not reveal that such an account
  // exists to a council (or student) caller. The generic permission
  // message above and this rule are the only outcomes.
  [["owner"], "You do not have permission to perform this action."],
  [
    ["payload too large", "entity too large", "exceeded the max size", "file too large"],
    "This file is too large. The maximum size is 50 MB.",
  ],
  [["mime", "only pdf"], "Only PDF files can be uploaded."],
  [
    ["duplicate key", "unique constraint", "already exists"],
    "This record already exists.",
  ],
  [
    ["foreign key"],
    "This item is connected to other records and cannot be changed right now.",
  ],
  [["check constraint", "violates check", "invalid input"], null],
  [["no rows returned", "multiple (or no) rows"], null],
  [["does not exist"], null],
  [["not found"], "The requested item was not found."],
];

/**
 * Maps server / transport messages to copy safe to show a student or
 * council member. Technical internals (constraint names, schema
 * names, JWT details, credential material, email addresses and URLs)
 * never reach the UI: the server is supposed to send generic curated
 * messages (CONTRACT v5), and anything else is replaced by the
 * caller's operation-specific fallback instead of being echoed.
 */
function mapServerErrorMessage(message: string, fallback: string): string {
  const text = message.trim();
  if (!text) return fallback;
  const lower = text.toLowerCase();
  for (const [patterns, result] of ERROR_RULES) {
    if (patterns.some((pattern) => lower.includes(pattern))) return result ?? fallback;
  }
  if (
    /[^\s@]+@[^\s@]+\.[^\s@]+/.test(text) ||
    text.includes("://") ||
    [
      "constraint",
      "postgres",
      "postgrest",
      "schema",
      "relation",
      "jwt",
      "token",
      "cookie",
      "password",
      "secret",
      "pepper",
      "code_hash",
      "code_lookup",
      "hmac",
      "pbkdf2",
      "bearer",
      "authorization",
      "sqlstate",
      "es_session",
    ].some((term) => lower.includes(term))
  ) {
    return fallback;
  }
  return text.length > 160 ? fallback : text;
}

function networkError(caught: unknown, fallback: string): Error {
  return new Error(mapServerErrorMessage(messageOf(caught), fallback));
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

function userFacingError(payload: unknown, fallback: string): Error {
  const serverMessage = serverMessageOrFallback(extractErrorMessage(payload), fallback);
  return new Error(
    serverMessage === null ? fallback : mapServerErrorMessage(serverMessage, fallback),
  );
}

/**
 * One JSON call against the same-origin Pages Functions API. Throws a
 * plain `Error` with a user-readable message on any non-2xx response
 * or network failure.
 */
async function apiFetchJson(path: string, options: ApiRequestOptions): Promise<unknown> {
  const headers: Record<string, string> = { "X-Requested-With": "portal" };
  let bodyText: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    try {
      bodyText = JSON.stringify(options.body);
    } catch {
      throw new Error(options.fallback);
    }
  }
  if (options.includeDeviceHeaders === true) Object.assign(headers, deviceHeaders());

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? "GET",
      credentials: "same-origin",
      headers,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
    });
  } catch (caught: unknown) {
    throw networkError(caught, NETWORK_MESSAGE);
  }

  if (!response.ok) throw userFacingError(await parseJsonSafe(response), options.fallback);
  return response.status === 204 ? null : parseJsonSafe(response);
}

function extractArray(payload: unknown, keys: readonly string[]): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return null;
  for (const key of keys) {
    const value: unknown = payload[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

async function fetchList<T>(
  path: string,
  keys: readonly string[],
  fallback: string,
  map: (row: UnknownRecord) => T | null,
  includeDeviceHeaders = false,
): Promise<T[]> {
  const payload: unknown = await apiFetchJson(path, { fallback, includeDeviceHeaders });
  const rows = extractArray(payload, keys);
  if (rows === null) throw new Error(fallback);
  const out: T[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const mapped = map(row);
    if (mapped) out.push(mapped);
  }
  return out;
}

function normalizeSearchTerm(search: string): string | null {
  const cleaned = search
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_SEARCH_CHARS)
    .trim();
  return cleaned ? cleaned : null;
}

function clampCount(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function normalizeDocumentOffset(offset: number | undefined): number {
  if (typeof offset !== "number" || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

function compareCourse(
  a: { semester: string; track: Track; course: string },
  b: { semester: string; track: Track; course: string },
): number {
  return (
    a.semester.localeCompare(b.semester) ||
    a.track.localeCompare(b.track) ||
    a.course.localeCompare(b.course)
  );
}

function parseLibraryCourseFacetRow(row: UnknownRecord): CourseFacet | null {
  const semester = getStringField(row, "semester");
  const course = getStringField(row, "course");
  const trackValue: unknown = row["track"];
  const kindValue: unknown = row["kind"];
  if (!semester || !course) return null;
  if (typeof trackValue !== "string" || !TRACKS.has(trackValue as Track)) return null;
  if (typeof kindValue !== "string" || !DOC_KINDS.has(kindValue as DocKind)) return null;
  const countRaw: unknown = row["doc_count"] !== undefined ? row["doc_count"] : row["count"];
  const count = Math.trunc(toCountValue(countRaw));
  if (count <= 0) return null;
  return {
    semester,
    track: trackValue as Track,
    course,
    kind: kindValue as DocKind,
    count,
  };
}

// shortcut: also reads plain-object headers (test doubles); drop when every caller passes real Headers.
function getResponseHeader(response: Response, name: string): string | null {
  const headers: unknown = response.headers;
  if (!isRecord(headers)) return null;
  const getMethod: unknown = headers["get"];
  if (typeof getMethod === "function") {
    try {
      const value: unknown = (getMethod as (headerName: string) => unknown).call(headers, name);
      if (typeof value === "string" && value.length > 0) return value;
    } catch {
      // Fall through to the plain-object lookup below.
    }
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  const value: unknown = key !== undefined ? headers[key] : null;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function toPortalDocument(row: unknown): PortalDocument | null {
  if (!isRecord(row)) return null;
  const id = getStringField(row, "id");
  const title = getStringField(row, "title");
  const semester = getStringField(row, "semester");
  const course = getStringField(row, "course");
  const trackValue: unknown = row["track"];
  const kindValue: unknown = row["kind"];
  if (!id || !title || !semester || !course) return null;
  if (typeof trackValue !== "string" || !TRACKS.has(trackValue as Track)) return null;
  if (typeof kindValue !== "string" || !DOC_KINDS.has(kindValue as DocKind)) return null;
  const examValue: unknown = row["exam_type"];
  const examType: ExamType | null =
    typeof examValue === "string" && EXAM_TYPES.has(examValue as ExamType)
      ? (examValue as ExamType)
      : null;
  const yearRaw = parseOptionalCount(row["year"]);
  const year = yearRaw !== null && yearRaw >= 2000 && yearRaw <= 2100 ? yearRaw : null;
  return {
    id,
    title,
    semester,
    track: trackValue as Track,
    course,
    kind: kindValue as DocKind,
    exam_type: examType,
    year,
    file_size: Math.max(0, Math.trunc(toCountValue(row["file_size"]))),
    created_at: getStringField(row, "created_at") ?? "",
  };
}

function toStudentRow(row: unknown): StudentRow | null {
  if (!isRecord(row)) return null;
  const userId = getStringField(row, "user_id") ?? getStringField(row, "id");
  const email = getStringField(row, "email");
  if (!userId || !email) return null;
  return {
    user_id: userId,
    full_name: getStringField(row, "full_name") ?? "",
    email,
    status: row["status"] === "revoked" ? "revoked" : "active",
    created_at: getStringField(row, "created_at") ?? "",
    last_login_at: stringOrNull(row["last_login_at"]),
    login_count: Math.max(0, Math.trunc(toCountValue(row["login_count"]))),
  };
}

function toActivityEvent(row: UnknownRecord): ActivityEvent | null {
  const eventValue: unknown = row["event"];
  if (
    typeof eventValue !== "string" ||
    !ACTIVITY_EVENT_TYPES.has(eventValue as ActivityEventType)
  ) {
    return null;
  }
  const severityCount = toCountValue(row["severity"]);
  const severity: ActivityEvent["severity"] =
    severityCount === 2 ? 2 : severityCount === 1 ? 1 : 0;
  return {
    id: Math.trunc(toCountValue(row["id"])),
    at: getStringField(row, "at") ?? "",
    user_id: stringOrNull(row["user_id"]),
    email: stringOrNull(row["email"]),
    full_name: stringOrNull(row["full_name"]),
    role: stringOrNull(row["role"]),
    event: eventValue as ActivityEventType,
    doc_id: stringOrNull(row["doc_id"]),
    doc_title: stringOrNull(row["doc_title"]),
    path: stringOrNull(row["path"]),
    session_id: stringOrNull(row["session_id"]),
    severity,
    detail: toDetailRecord(row["detail"]),
    device: deviceFromRecord(row),
  };
}

function toUserDeviceRow(row: UnknownRecord, fallbackUserId: string): UserDeviceRow | null {
  const deviceId = stringOrNull(row["device_id"]);
  if (!deviceId) return null;
  return {
    user_id: stringOrNull(row["user_id"]) ?? fallbackUserId,
    device_id: deviceId,
    first_seen: getStringField(row, "first_seen") ?? "",
    last_seen: getStringField(row, "last_seen") ?? "",
    login_count: Math.trunc(toCountValue(row["login_count"])),
    last_ip: stringOrNull(row["last_ip"]),
    last_country: stringOrNull(row["last_country"]),
    browser: stringOrNull(row["browser"]),
    os: stringOrNull(row["os"]),
    device_type: toDeviceType(row["device_type"]),
    screen: stringOrNull(row["screen"]),
    language: stringOrNull(row["language"]),
    timezone: stringOrNull(row["timezone"]),
  };
}

function toAbuseFlag(row: UnknownRecord, windowHoursFallback: number): AbuseFlag | null {
  // The server returns the flag kind under `flag`; older payloads used
  // `kind`. Accept either so a flag is never silently dropped.
  const flagValue =
    ([row["flag"], row["kind"]] as unknown[]).find(
      (candidate): candidate is AbuseFlagKind =>
        typeof candidate === "string" && ABUSE_FLAG_KINDS.has(candidate as AbuseFlagKind),
    ) ?? null;
  if (flagValue === null) return null;
  const detail = toDetailRecord(row["detail"]);
  const countValue: unknown = row["count"] !== undefined ? row["count"] : detail["count"];
  const windowValue: unknown = row["window_hours"];
  const windowHours =
    typeof windowValue === "number" && Number.isFinite(windowValue) && windowValue > 0
      ? Math.trunc(windowValue)
      : windowHoursFallback;
  return {
    user_id: stringOrNull(row["user_id"]),
    email: stringOrNull(row["email"]),
    full_name: stringOrNull(row["full_name"]),
    flag: flagValue,
    severity: toCountValue(row["severity"]) === 2 ? 2 : 1,
    count: Math.trunc(toCountValue(countValue)),
    window_hours: windowHours,
    last_at: getStringField(row, "last_at") ?? "",
    detail,
  };
}

function toClientErrorSummary(row: UnknownRecord): ClientErrorSummary | null {
  const message = getStringField(row, "message");
  if (!message) return null;
  return {
    message,
    count: Math.trunc(toCountValue(row["count"])),
    users: Math.trunc(toCountValue(row["users"])),
    last_at: getStringField(row, "last_at") ?? "",
    path: stringOrNull(row["path"]),
    browser: stringOrNull(row["browser"]),
    os: stringOrNull(row["os"]),
  };
}

function toAccessCodeRow(row: UnknownRecord): AccessCodeRow | null {
  const id = getStringField(row, "id");
  const label = getStringField(row, "label");
  if (!id || !label) return null;
  const studentsUsed = parseOptionalCount(row["students_used"]) ?? 0;
  return {
    id,
    label,
    active: toBooleanValue(row["active"]),
    expires_at: stringOrNull(row["expires_at"]),
    created_at: getStringField(row, "created_at") ?? "",
    max_students: parseMaxStudents(row["max_students"]),
    students_used: Math.max(0, studentsUsed),
    bound_email: stringOrNull(row["bound_email"]),
  };
}

function toCreatedAccessCode(value: unknown): CreatedAccessCode | null {
  if (!isRecord(value)) return null;
  const id = getStringField(value, "id");
  const label = getStringField(value, "label");
  const code = getStringField(value, "code");
  if (!id || !label || !code) return null;
  const emailValue: unknown = value["email"];
  return {
    id,
    label,
    code,
    email: typeof emailValue === "string" && emailValue.length > 0 ? emailValue : null,
    max_students: parseMaxStudents(value["max_students"]),
  };
}

function toPortalStats(data: unknown): PortalStats {
  const parsed = parseMaybeJsonString(data);
  if (!isRecord(parsed)) {
    throw new Error("Could not load the portal overview. Please try again.");
  }
  const numberField = (key: string): number => toCountValue(parsed[key]);
  const byKindParsed = parseMaybeJsonString(parsed["documents_by_kind"]);
  const byKindRecord: UnknownRecord = isRecord(byKindParsed) ? byKindParsed : {};
  const kindNumber = (kind: DocKind): number => toCountValue(byKindRecord[kind]);

  const recentLogins: RecentLogin[] = [];
  const recentRaw: unknown = parsed["recent_logins"];
  if (Array.isArray(recentRaw)) {
    for (const entry of recentRaw) {
      if (!isRecord(entry)) continue;
      recentLogins.push({
        full_name: getStringField(entry, "full_name") ?? "",
        email: getStringField(entry, "email") ?? "",
        role: getStringField(entry, "role") ?? "",
        logged_at: getStringField(entry, "logged_at") ?? "",
        user_id: getStringField(entry, "user_id"),
        device: toDeviceInfo(entry["device"]),
      });
    }
  }

  return {
    students_total: numberField("students_total"),
    students_active: numberField("students_active"),
    students_revoked: numberField("students_revoked"),
    logins_today: numberField("logins_today"),
    logins_7d: numberField("logins_7d"),
    active_students_7d: numberField("active_students_7d"),
    documents_total: numberField("documents_total"),
    documents_by_kind: {
      past_exam: kindNumber("past_exam"),
      mock_exam: kindNumber("mock_exam"),
      guide: kindNumber("guide"),
      notes: kindNumber("notes"),
      other: kindNumber("other"),
    },
    views_7d: numberField("views_7d"),
    alerts_open: numberField("alerts_open"),
    client_errors_24h: numberField("client_errors_24h"),
    devices_total: numberField("devices_total"),
    recent_logins: recentLogins,
  };
}

function normalizeUploadMeta(meta: UploadMeta): UploadMeta {
  const title = trimmed(meta.title);
  const semester = trimmed(meta.semester);
  const course = trimmed(meta.course);
  if (!title) throw new Error("Please give this document a title.");
  if (title.length > 200) {
    throw new Error("The title is too long. Keep it under 200 characters.");
  }
  if (!/^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$/.test(semester)) {
    throw new Error("Choose a valid level (for example LS2, MS1, Concours).");
  }
  if (!TRACKS.has(meta.track)) throw new Error("Choose a valid track.");
  if (!course) throw new Error("Please enter the course name.");
  if (course.length > 120) {
    throw new Error("The course name is too long. Keep it under 120 characters.");
  }
  if (!DOC_KINDS.has(meta.kind)) throw new Error("Choose a valid document type.");
  const examType: ExamType | null = meta.exam_type ?? null;
  if (examType !== null && !EXAM_TYPES.has(examType)) {
    throw new Error("Choose a valid exam type.");
  }
  const year: number | null = meta.year ?? null;
  if (year !== null && (!Number.isInteger(year) || year < 2000 || year > 2100)) {
    throw new Error("Enter a valid year between 2000 and 2100.");
  }
  return {
    title,
    semester,
    track: meta.track,
    course,
    kind: meta.kind,
    exam_type: examType,
    year,
  };
}

function validatePdfFile(file: File): void {
  if (!file || file.size === 0) throw new Error("Please choose a PDF file to upload.");
  const fileName = typeof file.name === "string" ? file.name.toLowerCase() : "";
  const mimeType = typeof file.type === "string" ? file.type.toLowerCase() : "";
  // Some mobile pickers label PDFs application/x-pdf or
  // application/octet-stream. The latter is accepted only with a .pdf
  // name; the server checks the `%PDF-` magic bytes and stores the
  // object as application/pdf.
  const isPdfType = mimeType === "application/pdf" || mimeType === "application/x-pdf";
  const hasPdfName = fileName.endsWith(".pdf");
  if (!isPdfType && !hasPdfName) throw new Error("Only PDF files can be uploaded.");
  if (mimeType && !isPdfType && mimeType !== "application/octet-stream") {
    throw new Error("Only PDF files can be uploaded.");
  }
  if (file.size > MAX_PDF_BYTES) {
    throw new Error("This file is too large. The maximum size is 50 MB.");
  }
}

function throwDocumentAccessError(payload: unknown, fallback: string): never {
  const code = getErrorCode(payload);
  const message = extractErrorMessage(payload);
  const text = message !== null ? message.trim() : "";
  if (code === TERMS_REQUIRED_PREFIX || text === TERMS_REQUIRED_MESSAGE) {
    throw new Error(`${TERMS_REQUIRED_PREFIX}: ${TERMS_REQUIRED_MESSAGE}`);
  }
  const mapped = serverMessageOrFallback(message, fallback);
  throw new Error(mapServerErrorMessage(mapped ?? fallback, fallback));
}

export async function signIn(input: {
  email: string;
  secret: string;
  full_name?: string;
  turnstile_token?: string;
}): Promise<SignInResult> {
  if (USE_MOCK) return mock.signIn(input);

  const email = cleanEmail(input.email);
  // The secret is sent verbatim on purpose: a staff password may
  // legitimately start or end with a space, and only the server knows
  // whether this secret is a password or a student access code.
  const secret = typeof input.secret === "string" ? input.secret : "";
  const fullName = trimmed(input.full_name);
  const turnstileToken = trimmed(input.turnstile_token);
  if (!email || !secret) throw new Error(GENERIC_SIGN_IN_MESSAGE);

  const client = getClientInfoSafe();
  const body: UnknownRecord = { email, secret };
  if (fullName) body["full_name"] = fullName;
  if (turnstileToken) body["turnstile_token"] = turnstileToken;
  if (client) body["client"] = client;

  const payload: unknown = await apiFetchJson("/api/auth/signin", {
    method: "POST",
    body,
    fallback: SIGN_IN_FALLBACK_MESSAGE,
  });
  if (!isRecord(payload)) throw new Error(SIGN_IN_FALLBACK_MESSAGE);
  // Never guess the role from the presence of a name: staff may fill
  // the name field on the unified form, and an owner must not be
  // misclassified as council. A missing/invalid role is a server
  // contract violation, so fail before the UI routes anywhere.
  const role: unknown = payload["role"];
  if (!isRoleValue(role)) throw new Error(SIGN_IN_FALLBACK_MESSAGE);

  const result: SignInResult = { role };
  if (payload["warning"] === "device_limit") result.warning = "device_limit";
  const devices30d = parseOptionalCount(payload["devices_30d"]);
  if (devices30d !== null) result.devices_30d = Math.max(0, devices30d);
  return result;
}

async function signInChecked(
  input: Parameters<typeof signIn>[0],
  allow: (role: Role) => boolean,
): Promise<SignInResult> {
  const result = await signIn(input);
  if (!allow(result.role)) {
    try {
      await logout();
    } catch {
      // The generic sign-in error below is the user-facing outcome.
    }
    throw new Error(GENERIC_SIGN_IN_MESSAGE);
  }
  return result;
}

export async function studentLogin(input: {
  full_name: string;
  email: string;
  access_code: string;
  turnstile_token?: string;
}): Promise<SignInResult> {
  return signInChecked(
    {
      email: input.email,
      secret: input.access_code,
      full_name: input.full_name,
      ...(typeof input.turnstile_token === "string" && input.turnstile_token
        ? { turnstile_token: input.turnstile_token }
        : {}),
    },
    (role) => role === "student",
  );
}

export async function staffLogin(
  email: string,
  password: string,
  turnstile_token?: string,
): Promise<SignInResult> {
  return signInChecked(
    {
      email,
      secret: password,
      ...(typeof turnstile_token === "string" && turnstile_token
        ? { turnstile_token }
        : {}),
    },
    (role) => role !== "student",
  );
}

export async function logout(): Promise<void> {
  if (USE_MOCK) return mock.logout();

  let response: Response;
  try {
    response = await fetch("/api/auth/signout", {
      method: "POST",
      credentials: "same-origin",
      // The server refuses any POST without a JSON content type (CSRF rule), so an empty
      // JSON body is sent; without it sign-out was answered 403 and the session stayed live.
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "portal",
        ...deviceHeaders(),
      },
      body: "{}",
    });
  } catch (caught: unknown) {
    throw networkError(caught, NETWORK_MESSAGE);
  }
  // Already signed out is success: the desired end state holds.
  if (response.status === 401) return;
  if (!response.ok) {
    throw userFacingError(await parseJsonSafe(response), "Sign-out failed. Please try again.");
  }
}

export async function trackEvents(events: TrackEvent[], client: ClientInfo): Promise<void> {
  if (USE_MOCK) {
    try {
      await mock.trackEvents(events, client);
    } catch {
      // Tracking must never break the page the user is on.
    }
    return;
  }

  try {
    if (!Array.isArray(events) || events.length === 0) return;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Requested-With": "portal",
    };
    if (client && typeof client.device_id === "string" && client.device_id) {
      headers["x-device-id"] = client.device_id;
    }
    if (client && typeof client.session_id === "string" && client.session_id) {
      headers["x-session-id"] = client.session_id;
    }

    // The track endpoint accepts at most 25 events and a 32 KB body.
    // Split larger caller queues into batches that respect both limits
    // instead of sending one oversized POST the server must reject.
    const batches: TrackEvent[][] = [];
    let currentBatch: TrackEvent[] = [];
    for (const event of events) {
      const candidate = [...currentBatch, event];
      let candidateLength = Number.MAX_SAFE_INTEGER;
      try {
        candidateLength = JSON.stringify({ events: candidate, client }).length;
      } catch {
        candidateLength = Number.MAX_SAFE_INTEGER;
      }
      if (
        currentBatch.length > 0 &&
        (candidate.length > MAX_TRACK_EVENTS_PER_POST || candidateLength > MAX_TRACK_BODY_CHARS)
      ) {
        batches.push(currentBatch);
        currentBatch = [event];
      } else {
        currentBatch = candidate;
      }
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    for (const batch of batches) {
      try {
        await fetch("/api/track", {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: JSON.stringify({ events: batch, client }),
          keepalive: true,
        });
      } catch {
        // One failed batch must not surface to the page, and must not
        // prevent the remaining batches from being attempted.
      }
    }
  } catch {
    // Tracking must never break the page the user is on.
  }
}

export async function listDocuments(filters?: DocumentFilters): Promise<PortalDocument[]> {
  if (USE_MOCK) return mock.listDocuments(filters);

  const params = new URLSearchParams();
  params.set("limit", String(clampCount(filters?.limit, 200, 1, 500)));
  params.set("offset", String(normalizeDocumentOffset(filters?.offset)));
  setParam(params, "semester", filters?.semester);
  setParam(params, "track", filters?.track);
  setParam(params, "course", filters?.course);
  setParam(params, "kind", filters?.kind);
  setParam(params, "exam_type", filters?.exam_type);
  if (
    filters?.year !== undefined &&
    typeof filters.year === "number" &&
    Number.isFinite(filters.year)
  ) {
    params.set("year", String(Math.trunc(filters.year)));
  }
  if (filters?.search) {
    const term = normalizeSearchTerm(filters.search);
    if (term) params.set("search", term);
  }
  return fetchList(`/api/documents?${params.toString()}`, ["documents", "data"],
    "Could not load the library. Please try again.", toPortalDocument);
}

export async function listCourseFacets(): Promise<
  { semester: string; track: Track; course: string; kind: DocKind; count: number }[]
> {
  if (USE_MOCK) return mock.listCourseFacets();

  const facets = await fetchList("/api/courses", ["courses", "facets", "data"],
    "Could not load the course list. Please try again.", parseLibraryCourseFacetRow);
  facets.sort((a, b) => compareCourse(a, b) || a.kind.localeCompare(b.kind));
  return facets;
}

export async function listCourses(): Promise<
  { semester: string; track: Track; course: string; count: number }[]
> {
  if (USE_MOCK) return mock.listCourses();

  const facets = await listCourseFacets();
  const counts = new Map<
    string,
    { semester: string; track: Track; course: string; count: number }
  >();
  for (const row of facets) {
    const key = `${row.semester}|${row.track}|${row.course}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += row.count;
    } else {
      counts.set(key, {
        semester: row.semester,
        track: row.track,
        course: row.course,
        count: row.count,
      });
    }
  }
  return [...counts.values()].sort(compareCourse);
}

export async function getDocumentAccess(documentId: string): Promise<DocumentAccess> {
  if (USE_MOCK) return mock.getDocumentAccess(documentId);

  const fallback = "Could not open this document. Please try again.";
  const trimmedId = requireId(documentId, fallback);

  const postDocument = async (path: string, body: UnknownRecord): Promise<Response> => {
    try {
      return await fetch(path, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "portal",
          ...deviceHeaders(),
        },
        body: JSON.stringify(body),
      });
    } catch (caught: unknown) {
      throw networkError(caught, NETWORK_MESSAGE);
    }
  };

  // Step 1 (contracts v4/v5): request a short-lived, single-use
  // delivery grant. The server runs the role, terms, quota and
  // velocity checks here; this client only surfaces the message.
  const grantResponse = await postDocument("/api/documents/grant", {
    document_id: trimmedId,
  });
  if (!grantResponse.ok) {
    throwDocumentAccessError(await parseJsonSafe(grantResponse), fallback);
  }

  let grantPayload: unknown;
  try {
    grantPayload = await grantResponse.json();
  } catch {
    throw new Error(fallback);
  }
  if (!isRecord(grantPayload)) throw new Error(fallback);
  const grantId = getStringField(grantPayload, "grant_id");
  if (!grantId) throwDocumentAccessError(grantPayload, fallback);

  // Step 2: consume the grant exactly once and receive the stamped PDF.
  const response = await postDocument("/api/documents/open", {
    document_id: trimmedId,
    grant_id: grantId,
  });
  if (!response.ok) throwDocumentAccessError(await parseJsonSafe(response), fallback);

  let data: ArrayBuffer;
  try {
    data = await response.arrayBuffer();
  } catch (caught: unknown) {
    throw networkError(caught, fallback);
  }
  if (data.byteLength === 0) throw new Error(fallback);

  const titleHeader = getResponseHeader(response, "X-Doc-Title");
  let title = "Document";
  if (titleHeader) {
    try {
      title = decodeURIComponent(titleHeader);
    } catch {
      title = titleHeader;
    }
  }

  const kindHeader = getResponseHeader(response, "X-Doc-Kind");
  const kind: DocKind =
    kindHeader && DOC_KINDS.has(kindHeader as DocKind) ? (kindHeader as DocKind) : "other";

  const watermark: DocumentAccess["watermark"] = { name: "", email: "" };
  const watermarkHeader = getResponseHeader(response, "X-Watermark");
  if (watermarkHeader) {
    try {
      const parsed: unknown = JSON.parse(decodeURIComponent(watermarkHeader)) as unknown;
      if (isRecord(parsed)) {
        watermark.name = getStringField(parsed, "name") ?? "";
        watermark.email = getStringField(parsed, "email") ?? "";
        const parsedViewCode =
          getStringField(parsed, "viewCode") ?? getStringField(parsed, "view_code");
        if (parsedViewCode) watermark.viewCode = parsedViewCode;
      }
    } catch {
      watermark.name = "";
      watermark.email = "";
    }
  }

  const viewCodeHeader = getResponseHeader(response, "X-View-Code");
  if (viewCodeHeader) {
    const trimmedViewCode = viewCodeHeader.trim();
    if (trimmedViewCode) watermark.viewCode = trimmedViewCode;
  }

  return { data, title, kind, watermark };
}

export async function uploadDocument(
  file: File,
  meta: UploadMeta,
  onProgress?: (pct: number) => void,
): Promise<PortalDocument> {
  if (USE_MOCK) return mock.uploadDocument(file, meta, onProgress);

  validatePdfFile(file);
  const normalized = normalizeUploadMeta(meta);
  const fallback = "Could not upload this file. Please try again.";
  const report = (pct: number): void => {
    try {
      onProgress?.(pct);
    } catch {
      // A failing progress callback must not break the upload.
    }
  };

  // XMLHttpRequest is used instead of fetch because it reports upload
  // progress, which the council batch-upload queue displays per row.
  return new Promise<PortalDocument>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/staff/documents", true);
    xhr.withCredentials = true;
    xhr.setRequestHeader("X-Requested-With", "portal");
    for (const [key, value] of Object.entries(deviceHeaders())) {
      try {
        xhr.setRequestHeader(key, value);
      } catch {
        // Device headers are best-effort; the upload itself must proceed.
      }
    }

    xhr.upload.onprogress = (event: ProgressEvent<EventTarget>) => {
      if (!event.lengthComputable || event.total <= 0) return;
      report(Math.min(99, Math.max(0, Math.round((event.loaded / event.total) * 100))));
    };

    xhr.onload = () => {
      let payload: unknown = null;
      if (typeof xhr.responseText === "string" && xhr.responseText.trim().length > 0) {
        try {
          payload = JSON.parse(xhr.responseText) as unknown;
        } catch {
          payload = null;
        }
      }

      if (xhr.status < 200 || xhr.status >= 300) {
        reject(userFacingError(payload, fallback));
        return;
      }

      const candidate: unknown =
        isRecord(payload) && isRecord(payload["document"]) ? payload["document"] : payload;
      const mapped = toPortalDocument(candidate);
      if (mapped) {
        report(100);
        resolve(mapped);
        return;
      }

      // Tolerate a minimal success body (`{ id, ... }`) by filling the
      // display fields the caller already supplied.
      if (isRecord(candidate)) {
        const id = getStringField(candidate, "id");
        if (id) {
          report(100);
          resolve({
            id,
            title: getStringField(candidate, "title") ?? normalized.title,
            semester: getStringField(candidate, "semester") ?? normalized.semester,
            track: (getStringField(candidate, "track") as Track | null) ?? normalized.track,
            course: getStringField(candidate, "course") ?? normalized.course,
            kind: (getStringField(candidate, "kind") as DocKind | null) ?? normalized.kind,
            exam_type: normalized.exam_type ?? null,
            year: normalized.year ?? null,
            file_size: Math.max(
              0,
              Math.trunc(toCountValue(candidate["file_size"] ?? file.size)),
            ),
            created_at: getStringField(candidate, "created_at") ?? new Date().toISOString(),
          });
          return;
        }
      }

      reject(new Error("Could not save this document. Please try again."));
    };

    xhr.onerror = () => reject(new Error(NETWORK_MESSAGE));
    xhr.onabort = () => reject(new Error(fallback));

    const form = new FormData();
    form.append("file", file);
    form.append("meta", JSON.stringify(normalized));
    xhr.send(form);
  });
}

export async function deleteDocument(id: string): Promise<void> {
  if (USE_MOCK) return mock.deleteDocument(id);

  const trimmedId = requireId(id, "The requested item was not found.");
  await apiFetchJson(`/api/staff/documents/${encodeURIComponent(trimmedId)}`, {
    method: "DELETE",
    fallback: "Could not delete this document. Please try again.",
    includeDeviceHeaders: true,
  });
}

export async function listStudents(): Promise<StudentRow[]> {
  if (USE_MOCK) return mock.listStudents();

  return fetchList("/api/staff/students", ["students", "data"],
    "Could not load the student list. Please try again.", toStudentRow, true);
}

export async function setStudentStatus(
  userId: string,
  status: "active" | "revoked",
): Promise<void> {
  if (USE_MOCK) return mock.setStudentStatus(userId, status);

  const trimmedUserId = requireId(userId, "Could not update this student. Please try again.");
  await apiFetchJson(`/api/staff/students/${encodeURIComponent(trimmedUserId)}/status`, {
    method: "POST",
    body: { status },
    fallback: "Could not update this student. Please try again.",
    includeDeviceHeaders: true,
  });
}

export async function resetUserDevices(userId: string): Promise<number> {
  if (USE_MOCK) return mock.resetUserDevices(userId);

  const fallback = "Could not reset this student's devices. Please try again.";
  const trimmedUserId = requireId(userId, fallback);
  const payload: unknown = await apiFetchJson(
    `/api/staff/students/${encodeURIComponent(trimmedUserId)}/reset-devices`,
    { method: "POST", body: {}, fallback, includeDeviceHeaders: true },
  );
  const raw: unknown =
    typeof payload === "number" ? payload : isRecord(payload) ? payload["deleted"] : undefined;
  const deleted = parseOptionalCount(raw);
  if (deleted === null) throw new Error(fallback);
  return Math.max(0, deleted);
}

export async function listAccessCodes(): Promise<AccessCodeRow[]> {
  if (USE_MOCK) return mock.listAccessCodes();

  return fetchList("/api/staff/codes", ["codes", "access_codes", "data"],
    "Could not load the access codes. Please try again.", toAccessCodeRow, true);
}

export async function createAccessCode(input: {
  label: string;
  code?: string;
  expires_at?: string;
  max_students?: number | null;
  email?: string;
}): Promise<CreatedAccessCode> {
  if (USE_MOCK) return mock.createAccessCode(input);

  const label = trimmed(input.label);
  if (!label) throw new Error("Please enter a label for this access code.");
  const code = trimmed(input.code);
  // Sign-in rejects secrets longer than 128 characters, so a longer
  // custom code here would create a code nobody can sign in with.
  if (code.length > 128) {
    throw new Error("Access code is too long. Keep it under 128 characters.");
  }
  const expiresAt = cleanExpiresAt(input.expires_at);
  const email = cleanEmail(input.email);
  if (email) {
    const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (email.length > 254 || !emailPattern.test(email)) {
      throw new Error("Enter a valid student email.");
    }
  }
  const requestedMax: unknown = input.max_students;
  if (
    requestedMax !== undefined &&
    requestedMax !== null &&
    (typeof requestedMax !== "number" ||
      !Number.isInteger(requestedMax) ||
      requestedMax < 1 ||
      requestedMax > 2147483647)
  ) {
    throw new Error("Choose a valid maximum number of students.");
  }

  const body: UnknownRecord = { label };
  if (code) body["code"] = code;
  if (expiresAt) body["expires_at"] = expiresAt;
  if (email) body["email"] = email;
  // `max_students: null` is meaningful (shared group code) and must be
  // sent explicitly; omitting it lets the server apply its default.
  if (requestedMax !== undefined) body["max_students"] = requestedMax;

  const fallback = "Could not create this access code. Please try again.";
  const response: unknown = await apiFetchJson("/api/staff/codes", {
    method: "POST",
    body,
    fallback,
    includeDeviceHeaders: true,
  });
  const created = toCreatedAccessCode(response);
  if (!created) throw new Error(fallback);
  return created;
}

export async function createAccessCodesBatch(
  items: BatchCodeInput[],
  expires_at?: string,
): Promise<{ created: CreatedAccessCode[]; failed: { email: string; error: string }[] }> {
  if (USE_MOCK) return mock.createAccessCodesBatch(items, expires_at);

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error("Add at least one student to create access codes.");
  }
  if (items.length > MAX_BATCH_CODES) {
    throw new Error("You can create at most 300 access codes at a time.");
  }
  const expiresAt = cleanExpiresAt(expires_at);

  const payloadItems: BatchCodeInput[] = items.map((item) => {
    const record: UnknownRecord = isRecord(item) ? item : {};
    return { name: trimmed(record["name"]), email: cleanEmail(record["email"]) };
  });

  const body: UnknownRecord = { items: payloadItems };
  if (expiresAt) body["expires_at"] = expiresAt;

  const fallback = "Could not create these access codes. Please try again.";
  const response: unknown = await apiFetchJson("/api/staff/codes/batch", {
    method: "POST",
    body,
    fallback,
    includeDeviceHeaders: true,
  });
  if (!isRecord(response)) throw new Error(fallback);

  const createdRaw: unknown = response["created"];
  if (!Array.isArray(createdRaw)) throw new Error(fallback);
  const created: CreatedAccessCode[] = [];
  for (const entry of createdRaw) {
    const mapped = toCreatedAccessCode(entry);
    if (!mapped) throw new Error(fallback);
    created.push(mapped);
  }

  const failed: { email: string; error: string }[] = [];
  const failedRaw: unknown = response["failed"];
  if (failedRaw !== undefined) {
    if (!Array.isArray(failedRaw)) throw new Error(fallback);
    for (const entry of failedRaw) {
      if (!isRecord(entry)) continue;
      const errorValue: unknown = entry["error"];
      failed.push({
        // Per-item failures are the one place server text used to reach
        // the UI verbatim and unbounded. Run them through the same
        // mapping as every other error, and cap the echoed email, so a
        // server bug (or a hostile response) cannot leak constraint /
        // credential text or a megabyte string into the staff console.
        email: (stringOrNull(entry["email"]) ?? "").slice(0, 254),
        error:
          typeof errorValue === "string" && errorValue.length > 0
            ? mapServerErrorMessage(errorValue, "Could not create this access code.")
            : "Could not create this access code.",
      });
    }
  }

  return { created, failed };
}

export async function setAccessCodeActive(id: string, active: boolean): Promise<void> {
  if (USE_MOCK) return mock.setAccessCodeActive(id, active);

  const trimmedId = requireId(id, "Could not update this access code. Please try again.");
  await apiFetchJson(`/api/staff/codes/${encodeURIComponent(trimmedId)}/active`, {
    method: "POST",
    body: { active },
    fallback: "Could not update this access code. Please try again.",
    includeDeviceHeaders: true,
  });
}

export async function listCouncil(): Promise<CouncilMember[]> {
  if (USE_MOCK) return mock.listCouncil();

  return fetchList("/api/staff/council", ["council", "members", "data"],
    "Could not load the council list. Please try again.", (entry) => {
      const userId = getStringField(entry, "user_id");
      const email = getStringField(entry, "email");
      return userId && email
        ? { user_id: userId, email, created_at: getStringField(entry, "created_at") ?? "" }
        : null;
    }, true);
}

export async function createCouncil(input: {
  email: string;
  password: string;
}): Promise<void> {
  if (USE_MOCK) return mock.createCouncil(input);

  const email = cleanEmail(input.email);
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !password) {
    throw new Error("Could not create this council account. Please try again.");
  }
  await apiFetchJson("/api/owner/council", {
    method: "POST",
    body: { email, password },
    fallback: "Could not create this council account. Please try again.",
    includeDeviceHeaders: true,
  });
}

export async function removeCouncil(userId: string): Promise<void> {
  if (USE_MOCK) return mock.removeCouncil(userId);

  const fallback = "Could not remove this council account. Please try again.";
  const trimmedUserId = requireId(userId, fallback);
  await apiFetchJson(`/api/owner/council/${encodeURIComponent(trimmedUserId)}`, {
    method: "DELETE",
    fallback,
    includeDeviceHeaders: true,
  });
}

export async function getTermsStatus(): Promise<TermsStatus> {
  if (USE_MOCK) return mock.getTermsStatus();

  const fallback = "Could not load the terms. Please try again.";
  const payload: unknown = await apiFetchJson("/api/terms", {
    fallback,
    includeDeviceHeaders: true,
  });
  const parsed: unknown = parseMaybeJsonString(payload);
  if (!isRecord(parsed)) throw new Error(fallback);
  const version = getStringField(parsed, "version");
  if (!version) throw new Error(fallback);
  return {
    version,
    accepted: parsed["accepted"] === true || parsed["accepted"] === 1,
  };
}

export async function acceptTerms(version: string): Promise<void> {
  if (USE_MOCK) return mock.acceptTerms(version);

  const trimmedVersion = requireId(version, "Could not accept the terms. Please try again.");
  const client = getClientInfoSafe();
  const deviceId =
    client && typeof client.device_id === "string" && client.device_id
      ? client.device_id
      : null;
  const body: UnknownRecord = { version: trimmedVersion };
  if (deviceId) body["device"] = deviceId;

  await apiFetchJson("/api/terms/accept", {
    method: "POST",
    body,
    fallback: "Could not accept the terms. Please try again.",
    includeDeviceHeaders: true,
  });
}

export async function getStats(): Promise<PortalStats> {
  if (USE_MOCK) return mock.getStats();

  const payload: unknown = await apiFetchJson("/api/staff/stats", {
    fallback: "Could not load the portal overview. Please try again.",
    includeDeviceHeaders: true,
  });
  return toPortalStats(payload);
}

export async function listActivity(q?: ActivityQuery): Promise<ActivityEvent[]> {
  if (USE_MOCK) return mock.listActivity(q);

  const fallback = "Could not load activity. Please try again.";
  const params = new URLSearchParams();
  const userId = trimmed(q?.user_id);
  if (userId) params.set("user_id", userId);
  if (q?.event) params.set("event", q.event);
  if (q?.severity_min !== undefined) {
    if (!Number.isFinite(q.severity_min)) throw new Error(fallback);
    params.set(
      "severity_min",
      String(Math.min(2, Math.max(0, Math.trunc(q.severity_min)))),
    );
  }
  if (q?.since) {
    if (Number.isNaN(Date.parse(q.since))) throw new Error(fallback);
    params.set("since", q.since);
  }
  if (q?.before_id !== undefined) {
    if (!Number.isFinite(q.before_id)) throw new Error(fallback);
    params.set("before_id", String(Math.trunc(q.before_id)));
  }
  if (q?.search) {
    const term = normalizeSearchTerm(q.search);
    if (term) params.set("search", term);
  }
  params.set("limit", String(clampCount(q?.limit, 100, 1, 500)));

  return fetchList(`/api/staff/activity?${params.toString()}`,
    ["events", "activity", "data"], fallback, toActivityEvent, true);
}

export async function listUserDevices(userId: string): Promise<UserDeviceRow[]> {
  if (USE_MOCK) return mock.listUserDevices(userId);

  const fallback = "Could not load devices. Please try again.";
  const trimmedUserId = requireId(userId, fallback);
  return fetchList(`/api/staff/devices/${encodeURIComponent(trimmedUserId)}`,
    ["devices", "data"], fallback, (row) => toUserDeviceRow(row, trimmedUserId), true);
}

export async function getAbuseFlags(hours?: number): Promise<AbuseFlag[]> {
  if (USE_MOCK) return mock.getAbuseFlags(hours);

  // 1..720 matches the clamp inside the server-side abuse computation,
  // so the window reported to the UI is the window actually computed.
  const windowHours = clampCount(hours, 24, 1, 720);
  return fetchList(`/api/staff/abuse-flags?hours=${windowHours}`,
    ["flags", "alerts", "data"], "Could not load alerts. Please try again.",
    (row) => toAbuseFlag(row, windowHours), true);
}

export async function getErrorSummary(hours?: number): Promise<ClientErrorSummary[]> {
  if (USE_MOCK) return mock.getErrorSummary(hours);

  const windowHours = clampCount(hours, 168, 1, 720);
  return fetchList(`/api/staff/error-summary?hours=${windowHours}`,
    ["errors", "summaries", "data"], "Could not load client errors. Please try again.",
    toClientErrorSummary, true);
}

export async function resendStudentCode(
  userId: string,
  opts?: { expires_at?: string },
): Promise<CreatedAccessCode> {
  if (USE_MOCK) return mock.resendStudentCode(userId, opts);

  const fallback = "Could not send a new access code. Please try again.";
  const trimmedUserId = requireId(userId, fallback);
  const expiresAt = cleanExpiresAt(opts?.expires_at);
  const body: UnknownRecord = {};
  if (expiresAt) body["expires_at"] = expiresAt;

  const response: unknown = await apiFetchJson(
    `/api/staff/students/${encodeURIComponent(trimmedUserId)}/resend-code`,
    { method: "POST", body, fallback, includeDeviceHeaders: true },
  );
  const created = toCreatedAccessCode(response);
  if (!created) throw new Error(fallback);
  return created;
}

export async function regenerateAccessCode(
  codeId: string,
  opts?: { expires_at?: string; reactivate?: boolean },
): Promise<CreatedAccessCode> {
  if (USE_MOCK) return mock.regenerateAccessCode(codeId, opts);

  const fallback = "Could not create a new access code. Please try again.";
  const trimmedCodeId = requireId(codeId, fallback);
  const expiresAt = cleanExpiresAt(opts?.expires_at);
  const body: UnknownRecord = {};
  if (expiresAt) body["expires_at"] = expiresAt;
  if (typeof opts?.reactivate === "boolean") body["reactivate"] = opts.reactivate;

  const response: unknown = await apiFetchJson(
    `/api/staff/codes/${encodeURIComponent(trimmedCodeId)}/regenerate`,
    { method: "POST", body, fallback, includeDeviceHeaders: true },
  );
  const created = toCreatedAccessCode(response);
  if (!created) throw new Error(fallback);
  return created;
}

export async function resetCouncilPassword(
  userId: string,
): Promise<{ email: string; password: string }> {
  if (USE_MOCK) return mock.resetCouncilPassword(userId);

  const fallback = "Could not reset this council member's password. Please try again.";
  const trimmedUserId = requireId(userId, fallback);
  const response: unknown = await apiFetchJson(
    `/api/owner/council/${encodeURIComponent(trimmedUserId)}/reset-password`,
    { method: "POST", body: {}, fallback, includeDeviceHeaders: true },
  );
  if (!isRecord(response)) throw new Error(fallback);
  const email = getStringField(response, "email");
  const password = getStringField(response, "password");
  if (!email || !password) throw new Error(fallback);
  return { email, password };
}


// ---- Account security (owner and council): authenticator two-factor and the protected password change ----
export interface SecurityStatus { totpEnabled: boolean; totpPending: boolean; deviceRecognised: boolean }

export async function getSecurityStatus(): Promise<SecurityStatus> {
  if (USE_MOCK) return { totpEnabled: false, totpPending: false, deviceRecognised: true };
  const p = await apiFetchJson("/api/staff/security", { fallback: "Could not load account security.", includeDeviceHeaders: true });
  const r = isRecord(p) ? p : {};
  return { totpEnabled: r["totp_enabled"] === true, totpPending: r["totp_pending"] === true, deviceRecognised: r["device_recognised"] === true };
}

export async function startTotpSetup(): Promise<{ secret: string; otpauthUri: string }> {
  if (USE_MOCK) throw new Error("Not available in demo mode.");
  const p = await apiFetchJson("/api/staff/security/totp/setup", { method: "POST", body: {}, fallback: "Could not start two-factor setup.", includeDeviceHeaders: true });
  const r = isRecord(p) ? p : {};
  if (typeof r["secret"] !== "string" || typeof r["otpauth_uri"] !== "string") throw new Error("Could not start two-factor setup.");
  return { secret: r["secret"], otpauthUri: r["otpauth_uri"] };
}

export async function enableTotp(code: string): Promise<void> {
  if (USE_MOCK) throw new Error("Not available in demo mode.");
  await apiFetchJson("/api/staff/security/totp/enable", { method: "POST", body: { code }, fallback: "That code is not right.", includeDeviceHeaders: true });
}

export async function changeStaffPassword(input: { currentPassword: string; newPassword: string; code: string }): Promise<void> {
  if (USE_MOCK) throw new Error("Not available in demo mode.");
  await apiFetchJson("/api/staff/security/password", {
    method: "POST",
    body: { current_password: input.currentPassword, new_password: input.newPassword, code: input.code },
    fallback: "Could not change the password.",
    includeDeviceHeaders: true,
  });
}
