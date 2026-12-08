import * as PDFLib from "pdf-lib";
import { stampPdf } from "../../supabase/functions/_shared/stamp";
import type {
  AccessCodeRow,
  BatchCodeInput,
  CouncilMember,
  CreatedAccessCode,
  DocKind,
  DocumentAccess,
  DocumentFilters,
  PortalDocument,
  PortalStats,
  Role,
  SignInResult,
  StudentRow,
  TermsStatus,
  Track,
  UploadMeta,
  UserDeviceRow,
} from "@/types/portal";
import {
  getActivityCounters,
  getMockLoginCounters,
  getRecentLogins,
  listUserDevices as listUserDevicesFromActivity,
  recordMockDocView,
  recordMockLogin,
  recordMockLoginFailed,
  recordMockStaffAction,
  setActivityActor,
  trackEvents as trackEventsInActivity,
} from "./portalMockActivity";
import type { MockActor } from "./portalMockActivity";

export { getAbuseFlags, getErrorSummary, listActivity, trackEvents } from "./portalMockActivity";

/**
 * In-memory portal used when `VITE_PORTAL_MOCK === '1'`. It mirrors
 * `portalApi.ts` function for function so every screen can be demoed
 * without Supabase: student sign-in with `DEMO-1234`, council/owner
 * sign-in, 52 seeded documents, filtering, upload/delete, students,
 * access codes and owner-only council accounts. A hand-built valid
 * 3-page PDF is stamped with the signed-in user's name/email (via the
 * shared server stamping helper) and returned as `ArrayBuffer` bytes.
 * State is module memory (plus the persisted mock session), so a
 * reload reseeds. Overview stats derive from the same activity store
 * as recent logins, abuse flags, errors and devices, so they agree.
 * This is a demo store, not a security boundary; real authorization
 * is Postgres RLS and the Edge Functions in production.
 */

export interface MockSession {
  role: Role;
  email: string;
  fullName: string;
}

interface MockDocumentRecord extends PortalDocument {
  storage_path: string;
  uploaded_by: string | null;
  file: File | Blob | null;
}
interface MockStudentRecord extends StudentRow { access_code_id: string | null }
interface MockAccessCodeRecord extends AccessCodeRow { code: string }
interface MockCredentialRecord {
  user_id: string; email: string; password: string; fullName: string; role: Role; created_at: string;
}
interface DeviceResetRecord { cutoffMs: number; snapshot: ReadonlyMap<string, number> }

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const DEFAULT_DOCUMENT_LIMIT = 200;
const MAX_DOCUMENT_LIMIT = 500;
const SESSION_STORAGE_KEY = "edusphere.portal.mockSession";
const DEMO_ACCESS_CODE_ID = "22222222-2222-4222-8222-000000000001";
// Staff ids match portalMockActivity's OWNER_USER_ID / COUNCIL actor ids.
const OWNER_USER_ID = "55555555-5555-4555-8555-000000000002";
const COUNCIL_USER_ID = "55555555-5555-4555-8555-000000000001";
const INVALID_STUDENT_LOGIN_MESSAGE = "Invalid name, email or access code";
export const CURRENT_TERMS_VERSION = "v1";
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_BATCH_ACCESS_CODES = 300;
const DEVICE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// shortcut: seeded and legacy group-code students start terms-accepted in
// this demo store; personal-code students must accept via acceptTerms().
const termsAcceptedUserIds = new Set<string>([
  "44444444-4444-4444-8444-000000000001",
  "44444444-4444-4444-8444-000000000002",
  "44444444-4444-4444-8444-000000000003",
  "44444444-4444-4444-8444-000000000004",
  "44444444-4444-4444-8444-000000000005",
]);
// Devices recorded before a reset stay hidden until used again (a later
// sign-in raises login_count past the snapshot, making them visible).
const deviceResets = new Map<string, DeviceResetRecord>();
const deviceKeysSinceReset = new Map<string, Set<string>>();
const issuedViewCodes = new Set<string>();

const TRACK_VALUES: ReadonlySet<string> = new Set<string>(["french", "english", "arabic"]);
const KIND_VALUES: ReadonlySet<string> = new Set<string>(["past_exam", "mock_exam", "guide", "notes", "other"]);
const EXAM_TYPE_VALUES: ReadonlySet<string> = new Set<string>(["midterm", "final", "resit", "other"]);
const CODE_WORDS: readonly string[] = ["KITE", "MOSS", "ORBIT", "PINE", "DELTA", "ATLAS", "EMBER", "FROST"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function normalizeEmail(email: string): string { return email.trim().toLowerCase() }
function isValidEmail(email: string): boolean { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) }
function isTrack(value: string): value is Track { return TRACK_VALUES.has(value) }
function tryRecord(fn: () => void): void {
  try { fn() } catch { /* Activity bookkeeping must never break the operation itself. */ }
}

function randomIntBelow(maxExclusive: number): number {
  const cryptoObject: Crypto | undefined = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.getRandomValues === "function") {
    const values = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    for (;;) {
      cryptoObject.getRandomValues(values);
      const value = values[0] ?? 0;
      if (value < limit) return value % maxExclusive;
    }
  }
  return Math.floor(Math.random() * maxExclusive);
}
function randomFrom(alphabet: string, length: number): string {
  let text = "";
  for (let index = 0; index < length; index += 1) {
    text += alphabet[randomIntBelow(alphabet.length)] ?? "A";
  }
  return text;
}
function generateViewCode(): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const code = randomFrom(CODE_ALPHABET, 8);
    if (!issuedViewCodes.has(code)) { issuedViewCodes.add(code); return code }
  }
  // shortcut: practically unreachable (31^8 space, 100 tries); a
  // counter-derived code guarantees a view code is always produced.
  let counter = issuedViewCodes.size;
  for (;;) {
    let code = ""; let value = counter;
    for (let index = 0; index < 8; index += 1) {
      code = (CODE_ALPHABET[value % CODE_ALPHABET.length] ?? "A") + code;
      value = Math.floor(value / CODE_ALPHABET.length);
    }
    if (!issuedViewCodes.has(code)) { issuedViewCodes.add(code); return code }
    counter += 1;
  }
}
function generatePersonalAccessCode(existingUpperCodes: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = `${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}`;
    if (!existingUpperCodes.has(candidate)) return candidate;
  }
  return `${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}-${randomFrom(CODE_ALPHABET, 4)}`;
}
function createUuid(): string {
  const cryptoObject: Crypto | undefined = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") return cryptoObject.randomUUID();
  const segment = (): string => Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0");
  const variant = (8 + Math.floor(Math.random() * 4)).toString(16);
  return `${segment()}${segment()}-${segment()}-4${segment().slice(1)}-${variant}${segment().slice(1)}-${segment()}${segment()}${segment()}`;
}
function displayNameFromEmail(email: string): string {
  const words = (email.split("@")[0] ?? "member").replace(/[._-]+/g, " ").trim();
  if (!words) return "Council member";
  return words.replace(/\b\w/g, (letter) => letter.toUpperCase());
}
function generateReadableCode(existingCodes: ReadonlySet<string>): string {
  const randomWord = (): string => CODE_WORDS[Math.floor(Math.random() * CODE_WORDS.length)] ?? "KITE";
  const candidate = (): string => `${randomWord()}-${String(Math.floor(1000 + Math.random() * 9000))}-${randomWord()}`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = candidate();
    if (!existingCodes.has(value)) return value;
  }
  return candidate();
}
function nowIso(): string { return new Date().toISOString() }
function normalizeDisplayName(name: string): string { return name.trim().replace(/\s+/g, " ") }

function parseBoundEmail(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("Enter a valid email address.");
  const normalized = normalizeEmail(value);
  if (!normalized) return null;
  if (!isValidEmail(normalized)) throw new Error("Enter a valid email address.");
  return normalized;
}
function parseMaxStudents(value: unknown, boundEmail: string | null): number | null {
  if (value === undefined) return boundEmail ? 1 : null;
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100000) return value;
  throw new Error("Enter how many students can use this code (at least 1).");
}
function parseOptionalExpiry(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error("Enter a valid expiry date.");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (Number.isNaN(Date.parse(trimmed))) throw new Error("Enter a valid expiry date.");
  return trimmed;
}
export function isTermsRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.startsWith("terms_required");
}
function countDevices30dFromRecentLogins(userId: string): number {
  const startMs = Date.now() - DEVICE_WINDOW_MS;
  const deviceIds = new Set<string>();
  for (const login of getRecentLogins()) {
    if (login.user_id !== userId) continue;
    const loggedAtMs = Date.parse(login.logged_at);
    if (!Number.isFinite(loggedAtMs) || loggedAtMs < startMs) continue;
    if (login.device?.device_id) deviceIds.add(login.device.device_id);
  }
  return deviceIds.size;
}

// ---------------------------------------------------------------------------
// Mock session (persisted to localStorage so AuthContext can read it)
// ---------------------------------------------------------------------------

function parseMockSession(value: unknown): MockSession | null {
  if (!isRecord(value)) return null;
  const role: unknown = value["role"];
  const emailRaw: unknown = value["email"];
  const fullNameRaw: unknown = value["fullName"];
  if (
    (role === "student" || role === "council" || role === "owner") &&
    typeof emailRaw === "string" && typeof fullNameRaw === "string"
  ) {
    const email = normalizeEmail(emailRaw);
    const fullName = normalizeDisplayName(fullNameRaw);
    if (email && fullName) return { role, email, fullName };
  }
  return null;
}
function mockStorage(): Storage | null {
  try { return typeof localStorage !== "undefined" ? localStorage : null } catch { return null }
}
function loadPersistedMockSession(): MockSession | null {
  const storage = mockStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parseMockSession(parsed);
  } catch { return null }
}

let currentSession: MockSession | null = loadPersistedMockSession();

const STAFF_ACTOR_IDS: Record<string, string> = {
  "council@example.com": COUNCIL_USER_ID,
  "owner@example.com": OWNER_USER_ID,
};

function isAccessCodeActiveAt(codeId: string | null, nowMs: number): boolean {
  if (!codeId) return true;
  const record = accessCodes.find((entry) => entry.id === codeId);
  if (!record || !record.active) return false;
  return record.expires_at === null || Date.parse(record.expires_at) > nowMs;
}
function isActiveStudentRecord(student: MockStudentRecord): boolean {
  return student.status === "active" && isAccessCodeActiveAt(student.access_code_id, Date.now());
}
function actorFromSession(session: MockSession | null): MockActor | null {
  if (!session) return null;
  const email = normalizeEmail(session.email);
  const credential = credentials.find((entry) => entry.email === email);
  if (credential) {
    return { user_id: credential.user_id, email: credential.email, full_name: credential.fullName, role: credential.role };
  }
  const student = students.find((entry) => entry.email === email);
  if (student) {
    // A revoked (or code-deactivated) student reads as anonymous,
    // exactly like the real track endpoint treats an unknown role.
    if (!isActiveStudentRecord(student)) return null;
    return { user_id: student.user_id, email: student.email, full_name: student.full_name, role: "student" };
  }
  // Persisted session for an account from a previous page load (the
  // store reseeds, so it may no longer exist here). Keep the role so
  // staff-gated mock reads still work, with the seeded staff id when
  // the email is a known staff email.
  return { user_id: STAFF_ACTOR_IDS[email] ?? null, email, full_name: session.fullName, role: session.role };
}

const sessionListeners = new Set<(session: MockSession | null) => void>();
export function onMockSessionChange(callback: (session: MockSession | null) => void): () => void {
  sessionListeners.add(callback);
  return () => { sessionListeners.delete(callback) };
}
function persistMockSession(session: MockSession | null): void {
  currentSession = session
    ? { role: session.role, email: normalizeEmail(session.email), fullName: normalizeDisplayName(session.fullName) || session.fullName }
    : null;
  setActivityActor(actorFromSession(currentSession));
  for (const listener of sessionListeners) {
    try { listener(currentSession ? { ...currentSession } : null) } catch { /* A failing subscriber must not break sign-in/out. */ }
  }
  const storage = mockStorage();
  if (!storage) return;
  try {
    if (currentSession) storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(currentSession));
    else storage.removeItem(SESSION_STORAGE_KEY);
  } catch { /* Storage can be unavailable; the in-memory session still applies. */ }
}
export function getMockSession(): MockSession | null {
  if (currentSession) return { ...currentSession };
  // Adopt a persisted session and sync the activity actor, so
  // staff-gated reads work after a reload without a fresh sign-in.
  const loaded = loadPersistedMockSession();
  if (loaded) {
    currentSession = { ...loaded };
    setActivityActor(actorFromSession(loaded));
    return { ...loaded };
  }
  return null;
}
export const getCurrentMockSession = getMockSession;
export const readMockSession = getMockSession;
export const getMockUser = getMockSession;
export function clearMockSession(): void { persistMockSession(null) }

// ---------------------------------------------------------------------------
// Sample PDF (hand-built, valid xref table, 3 pages of text)
// ---------------------------------------------------------------------------

function escapePdfText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
function utf8Length(text: string): number { return new TextEncoder().encode(text).length }

function buildSamplePdf(): string {
  // [text, font size, y] per line; x is 72 for every line.
  const pages: ReadonlyArray<ReadonlyArray<readonly [string, number, number]>> = [
    [
      ["EduSphere Demo Document", 22, 760],
      ["Sample PDF for the student portal viewer.", 13, 724],
      ["This mock file has three pages so scrolling and zooming", 13, 704],
      ["can be tested. The watermark with your name and email", 13, 684],
      ["is drawn into every rendered page.", 13, 664],
    ],
    [
      ["Past Exams and Mock Exams", 18, 760],
      ["In the real portal, signed-in students view library", 13, 724],
      ["files here in the browser. Downloading, printing and", 13, 704],
      ["right-click saving are disabled in the viewer.", 13, 684],
    ],
    [
      ["Study Guides", 18, 760],
      ["End of the sample document. Council members can", 13, 724],
      ["upload a real PDF from the council page and it will", 13, 704],
      ["appear in the library for the rest of this demo session.", 13, 684],
    ],
  ];
  const objects: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>",
  ];
  for (const lines of pages) {
    const content = lines.map(([text, size, y]) => `BT /F1 ${size} Tf 72 ${y} Td (${escapePdfText(text)}) Tj ET\n`).join("");
    const pageObjectNumber = objects.length + 1;
    const contentObjectNumber = pageObjectNumber + 1;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentObjectNumber} 0 R /Resources << /Font << /F1 9 0 R >> >> >>`);
    objects.push(`<< /Length ${utf8Length(content)} >>\nstream\n${content}endstream`);
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  objects.forEach((body, index) => {
    offsets[index + 1] = utf8Length(pdf);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = utf8Length(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index <= objects.length; index += 1) {
    pdf += `${String(offsets[index] ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return pdf;
}

let samplePdfText: string | null = null;
function getSamplePdfBlob(): Blob {
  samplePdfText ??= buildSamplePdf();
  return new Blob([samplePdfText], { type: "application/pdf" });
}

// ---------------------------------------------------------------------------
// Seeded in-memory store
// ---------------------------------------------------------------------------

function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

// [id, title, semester, track, course, kind, exam_type, year, file_size, created_at]
type SeedDocumentTuple = readonly [
  id: string, title: string, semester: string, track: Track, course: string,
  kind: DocKind, exam_type: PortalDocument["exam_type"], year: number | null,
  file_size: number, created_at: string,
];
const SEED_DOCUMENTS: SeedDocumentTuple[] = [
  ["11111111-1111-4111-8111-000000000001", "Anatomy - Midterm Past Exam 2025", "LS1", "french", "Anatomy", "past_exam", "midterm", 2025, 2_400_000, "2025-11-04T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000002", "Anatomy - Final Past Exam 2025", "LS1", "english", "Anatomy", "past_exam", "final", 2025, 3_100_000, "2026-01-18T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000003", "Physiology - Study Guide", "LS1", "arabic", "Physiology", "guide", null, 2024, 1_800_000, "2025-10-02T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000004", "Biochemistry - Final Mock Exam 2025", "LS2", "french", "Biochemistry", "mock_exam", "final", 2025, 980_000, "2025-12-08T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000005", "Microbiology - Resit Past Exam 2024", "LS2", "english", "Microbiology", "past_exam", "resit", 2024, 2_050_000, "2025-09-21T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000006", "Histology - Lecture Notes", "LS2", "arabic", "Histology", "notes", null, 2025, 760_000, "2025-09-05T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000007", "Pharmacology - Final Past Exam 2025", "LS2", "french", "Pharmacology", "past_exam", "final", 2025, 2_800_000, "2026-01-25T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000008", "Pathology - Midterm Mock Exam 2025", "LS3", "english", "Pathology", "mock_exam", "midterm", 2025, 1_100_000, "2026-02-03T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000009", "Radiology - Study Guide", "LS3", "arabic", "Radiology", "guide", null, 2025, 1_600_000, "2025-12-19T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000010", "Internal Medicine - Final Past Exam 2026", "LS3", "french", "Internal Medicine", "past_exam", "final", 2026, 3_400_000, "2026-03-14T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000011", "Surgery - Resit Mock Exam 2025", "LS3", "english", "Surgery", "mock_exam", "resit", 2025, 1_300_000, "2025-08-27T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000012", "Clinical Skills - Other Resources", "LS1", "arabic", "Clinical Skills", "other", null, 2024, 640_000, "2025-09-18T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000013", "Pharmacology - Final Past Exam 2024", "LS4", "french", "Pharmacology", "past_exam", "final", 2024, 2_100_000, "2024-06-15T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000014", "Pathology - Midterm Past Exam 2023", "LS4", "english", "Pathology", "past_exam", "midterm", 2023, 1_900_000, "2023-11-02T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000015", "Internal Medicine - Study Guide 2025", "LS4", "arabic", "Internal Medicine", "guide", null, 2025, 1_700_000, "2025-10-11T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000016", "Surgery - Final Mock Exam 2025", "LS4", "french", "Surgery", "mock_exam", "final", 2025, 1_250_000, "2025-12-20T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000017", "Paediatrics - Final Past Exam 2022", "LS4", "english", "Paediatrics", "past_exam", "final", 2022, 2_300_000, "2022-06-18T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000018", "Internal Medicine - Resit Past Exam 2024", "LS5", "french", "Internal Medicine", "past_exam", "resit", 2024, 2_600_000, "2024-09-14T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000019", "Surgery - Midterm Past Exam 2023", "LS5", "english", "Surgery", "past_exam", "midterm", 2023, 2_000_000, "2023-11-09T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000020", "Pharmacology - Study Guide 2024", "LS5", "arabic", "Pharmacology", "guide", null, 2024, 1_500_000, "2024-10-03T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000021", "Radiology - Final Past Exam 2025", "LS5", "french", "Radiology", "past_exam", "final", 2025, 2_900_000, "2026-01-21T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000022", "Neurology - Midterm Mock Exam 2025", "LS5", "english", "Neurology", "mock_exam", "midterm", 2025, 1_150_000, "2025-11-27T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000023", "Community Medicine - Study Guide 2023", "LS5", "arabic", "Community Medicine", "guide", null, 2023, 1_400_000, "2023-10-06T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000024", "Internal Medicine - Final Past Exam 2026", "LS6", "french", "Internal Medicine", "past_exam", "final", 2026, 3_200_000, "2026-03-02T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000025", "Surgery - Final Past Exam 2025", "LS6", "english", "Surgery", "past_exam", "final", 2025, 3_000_000, "2026-01-12T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000026", "Paediatrics - Resit Mock Exam 2024", "LS6", "arabic", "Paediatrics", "mock_exam", "resit", 2024, 1_350_000, "2024-09-19T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000027", "Cardiology - Midterm Past Exam 2024", "LS6", "french", "Cardiology", "past_exam", "midterm", 2024, 2_200_000, "2024-11-16T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000028", "Obstetrics - Study Guide 2025", "LS6", "english", "Obstetrics", "guide", null, 2025, 1_650_000, "2025-10-24T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000029", "Internal Medicine - Final Past Exam 2025", "MS1", "french", "Internal Medicine", "past_exam", "final", 2025, 3_100_000, "2026-01-28T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000030", "Surgery - Resit Past Exam 2023", "MS1", "english", "Surgery", "past_exam", "resit", 2023, 2_450_000, "2023-09-12T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000031", "Cardiology - Study Guide 2024", "MS1", "arabic", "Cardiology", "guide", null, 2024, 1_550_000, "2024-10-17T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000032", "Neurology - Final Mock Exam 2026", "MS1", "french", "Neurology", "mock_exam", "final", 2026, 1_280_000, "2026-02-18T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000033", "Emergency Medicine - Midterm Past Exam 2022", "MS1", "english", "Emergency Medicine", "past_exam", "midterm", 2022, 2_150_000, "2022-11-08T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000034", "Internal Medicine - Final Past Exam 2024", "CONCOURS", "french", "Internal Medicine", "past_exam", "final", 2024, 2_700_000, "2024-06-21T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000035", "Pathology - Final Past Exam 2023", "CONCOURS", "english", "Pathology", "past_exam", "final", 2023, 2_350_000, "2023-06-25T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000036", "Pharmacology - Midterm Mock Exam 2025", "CONCOURS", "arabic", "Pharmacology", "mock_exam", "midterm", 2025, 1_180_000, "2025-11-15T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000037", "Surgery - Study Guide 2022", "CONCOURS", "french", "Surgery", "guide", null, 2022, 1_450_000, "2022-10-13T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000038", "Physiology - Midterm Past Exam 2019", "LS1", "french", "Physiology", "past_exam", "midterm", 2019, 1_950_000, "2019-11-05T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000039", "Anatomy - Final Past Exam 2018", "LS1", "english", "Anatomy", "past_exam", "final", 2018, 1_850_000, "2018-06-11T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000040", "Biochemistry - Resit Past Exam 2018", "LS2", "arabic", "Biochemistry", "past_exam", "resit", 2018, 1_750_000, "2018-09-16T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000041", "Microbiology - Study Guide 2024", "LS2", "french", "Microbiology", "guide", null, 2024, 1_600_000, "2024-10-09T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000042", "Pharmacology - Final Past Exam 2020", "LS3", "english", "Pharmacology", "past_exam", "final", 2020, 2_050_000, "2020-06-23T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000043", "Surgery - Study Guide 2021", "LS3", "arabic", "Surgery", "guide", null, 2021, 1_420_000, "2021-10-14T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000044", "Pathology - Midterm Mock Exam 2026", "LS3", "french", "Pathology", "mock_exam", "midterm", 2026, 1_220_000, "2026-02-11T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000045", "Radiology - Final Past Exam 2019", "LS4", "arabic", "Radiology", "past_exam", "final", 2019, 2_250_000, "2019-06-27T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000046", "Community Medicine - Lecture Notes 2023", "LS4", "english", "Community Medicine", "notes", null, 2023, 840_000, "2023-09-08T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000047", "Psychiatry - Resit Past Exam 2021", "LS5", "arabic", "Psychiatry", "past_exam", "resit", 2021, 1_980_000, "2021-09-18T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000048", "Emergency Medicine - Final Mock Exam 2024", "LS6", "english", "Emergency Medicine", "mock_exam", "final", 2024, 1_260_000, "2024-12-14T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000049", "Paediatrics - Midterm Past Exam 2021", "MS1", "arabic", "Paediatrics", "past_exam", "midterm", 2021, 2_080_000, "2021-11-19T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000050", "Internal Medicine - Final Mock Exam 2026", "CONCOURS", "english", "Internal Medicine", "mock_exam", "final", 2026, 1_320_000, "2026-02-24T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000051", "Histology - Midterm Past Exam 2018", "LS2", "english", "Histology", "past_exam", "midterm", 2018, 1_720_000, "2018-11-13T09:00:00Z"],
  ["11111111-1111-4111-8111-000000000052", "Biochemistry - Resit Mock Exam 2026", "LS1", "arabic", "Biochemistry", "mock_exam", "resit", 2026, 1_190_000, "2026-08-30T09:00:00Z"],
];
const documents: MockDocumentRecord[] = SEED_DOCUMENTS.map(
  ([id, title, semester, track, course, kind, exam_type, year, file_size, created_at]) => ({
    id, title, semester, track, course, kind, exam_type, year, file_size, created_at,
    storage_path: `${semester}/${track}/seed-${id}.pdf`, uploaded_by: COUNCIL_USER_ID, file: null,
  }),
);

const credentials: MockCredentialRecord[] = [
  { user_id: OWNER_USER_ID, email: "owner@example.com", password: "owner-demo-pass", fullName: "Portal Owner", role: "owner", created_at: "2025-09-01T09:00:00Z" },
  { user_id: COUNCIL_USER_ID, email: "council@example.com", password: "council-demo-pass", fullName: "Student Council", role: "council", created_at: "2025-09-01T09:00:00Z" },
];

const accessCodes: MockAccessCodeRecord[] = [
  {
    id: DEMO_ACCESS_CODE_ID, label: "Demo access code", code: "DEMO-1234", active: true,
    expires_at: null, created_at: "2025-09-01T09:00:00Z", max_students: null,
    students_used: 0, bound_email: null,
  },
];

// last_login_at / login_count mirror the seeded login events in
// portalMockActivity (Sara 8 logins, latest 2h ago; Omar 4 at 3h;
// Lina 4 at 4h; Youssef 3 at 6h; Mariam 3 at 12h).
type StudentSeed = readonly [
  userId: string, fullName: string, email: string, status: StudentRow["status"],
  createdHours: number, lastLoginHours: number, loginCount: number,
];
const STUDENT_SEEDS: StudentSeed[] = [
  ["44444444-4444-4444-8444-000000000001", "Sara Haddad", "sara@example.com", "active", 24 * 30, 2, 8],
  ["44444444-4444-4444-8444-000000000002", "Omar Khalil", "omar@example.com", "active", 24 * 28, 3, 4],
  ["44444444-4444-4444-8444-000000000003", "Lina Mansour", "lina@example.com", "active", 24 * 21, 4, 4],
  ["44444444-4444-4444-8444-000000000004", "Youssef Nabil", "youssef@example.com", "revoked", 24 * 18, 6, 3],
  ["44444444-4444-4444-8444-000000000005", "Mariam Saleh", "mariam@example.com", "active", 24 * 12, 12, 3],
];
const students: MockStudentRecord[] = STUDENT_SEEDS.map(
  ([user_id, full_name, email, status, createdHours, lastLoginHours, login_count]) => ({
    user_id, full_name, email, access_code_id: DEMO_ACCESS_CODE_ID, status,
    created_at: hoursAgoIso(createdHours), last_login_at: hoursAgoIso(lastLoginHours), login_count,
  }),
);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function toPortalDocument(r: MockDocumentRecord): PortalDocument {
  return { id: r.id, title: r.title, semester: r.semester, track: r.track, course: r.course, kind: r.kind, exam_type: r.exam_type, year: r.year, file_size: r.file_size, created_at: r.created_at };
}
function toStudentRow(r: MockStudentRecord): StudentRow {
  return { user_id: r.user_id, full_name: r.full_name, email: r.email, status: r.status, created_at: r.created_at, last_login_at: r.last_login_at, login_count: r.login_count };
}
function toAccessCodeRow(r: MockAccessCodeRecord): AccessCodeRow {
  return {
    id: r.id, label: r.label, active: r.active, expires_at: r.expires_at, created_at: r.created_at,
    max_students: r.max_students, bound_email: r.bound_email,
    students_used: students.filter((s) => s.access_code_id === r.id).length,
  };
}
function findMockUserId(email: string): string | null {
  const normalized = normalizeEmail(email);
  const credential = credentials.find((entry) => entry.email === normalized);
  if (credential) return credential.user_id;
  const student = students.find((entry) => entry.email === normalized);
  return student ? student.user_id : null;
}
function recordLoginEvent(fullName: string, email: string, role: Role): void {
  tryRecord(() => {
    const actor = actorFromSession({ role, email, fullName })
      ?? ({ user_id: findMockUserId(email), email, full_name: fullName, role } satisfies MockActor);
    recordMockLogin(actor, typeof navigator !== "undefined" ? navigator.userAgent : undefined);
  });
}
function safeRecordStaffAction(
  actor: MockActor | null, action: string,
  detail?: Record<string, string | number | boolean | null>,
): void {
  if (!actor) return;
  tryRecord(() => { recordMockStaffAction(actor, action, detail) });
}
function requireMockSession(): MockSession {
  const session = getMockSession();
  if (!session) throw new Error("Your session has expired. Please sign in again.");
  return session;
}
function assertActiveStudentSession(session: MockSession): void {
  if (session.role !== "student") return;
  const student = students.find((entry) => entry.email === normalizeEmail(session.email));
  // An orphan persisted session has no row to check; a known student
  // whose row is revoked or whose code is inactive/expired loses
  // document access immediately, mirroring student_access_active.
  if (!student) return;
  if (!isActiveStudentRecord(student)) throw new Error("Your session has expired. Please sign in again.");
}
function requireUsableMockSession(): MockSession {
  const session = requireMockSession();
  assertActiveStudentSession(session);
  return session;
}
function requireStaffSession(): MockSession {
  const session = requireMockSession();
  if (session.role === "student") throw new Error("You do not have permission to perform this action.");
  return session;
}
function requireOwnerSession(): MockSession {
  const session = getMockSession();
  if (!session || session.role !== "owner") throw new Error("You do not have permission to perform this action.");
  return session;
}
function compareCreatedAtDesc(a: { created_at: string }, b: { created_at: string }): number {
  const aTime = Date.parse(a.created_at); const bTime = Date.parse(b.created_at);
  return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
}
function compareDocumentsForLibrary(a: PortalDocument, b: PortalDocument): number {
  if (a.year !== null && b.year !== null && a.year !== b.year) return b.year - a.year;
  if (a.year !== null && b.year === null) return -1;
  if (a.year === null && b.year !== null) return 1;
  return a.title.localeCompare(b.title) || a.id.localeCompare(b.id);
}
function clampInt(value: number | undefined, fallback: number, min: number, max?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.max(min, Math.trunc(value));
  return max === undefined ? floored : Math.min(max, floored);
}
function compareCourseRows(
  a: { semester: string; track: string; course: string; kind?: string },
  b: { semester: string; track: string; course: string; kind?: string },
): number {
  return a.semester.localeCompare(b.semester) || a.track.localeCompare(b.track)
    || a.course.localeCompare(b.course) || (a.kind ?? "").localeCompare(b.kind ?? "");
}
function currentUserAgentKey(): string {
  try {
    const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
    return typeof ua === "string" && ua.trim() ? ua.trim() : "unknown";
  } catch { return "unknown" }
}

async function completeStudentSignIn(
  student: MockStudentRecord, accessCode: MockAccessCodeRecord,
): Promise<SignInResult> {
  // Legacy shared group-code cohort (including DEMO) is pre-accepted;
  // personal-code students must accept before opening documents.
  if (accessCode.max_students === null) termsAcceptedUserIds.add(student.user_id);
  persistMockSession({ role: "student", email: student.email, fullName: student.full_name });
  recordLoginEvent(student.full_name, student.email, "student");
  const uaKey = currentUserAgentKey();
  const keysSinceReset = deviceKeysSinceReset.get(student.user_id);
  let devices30d: number;
  if (keysSinceReset) { keysSinceReset.add(uaKey); devices30d = keysSinceReset.size }
  else devices30d = countDevices30dFromRecentLogins(student.user_id);
  if (devices30d > 3) {
    try {
      await trackEventsInActivity(
        [{ event: "violation", detail: { kind: "device_limit", devices: devices30d } }],
        { device_id: "", session_id: "", screen: "", language: "", timezone: "", platform: uaKey },
      );
    } catch { /* The warning must still be returned if bookkeeping fails. */ }
    return { role: "student", warning: "device_limit", devices_30d: devices30d };
  }
  return { role: "student" };
}

async function performSignIn(
  input: { email: string; secret: string; full_name?: string; turnstile_token?: string },
  expected: "student" | "staff" | null,
): Promise<SignInResult> {
  // A turnstile_token is accepted and ignored in mock mode: there is
  // no bot-check service to verify it against.
  void input.turnstile_token;
  const email = typeof input.email === "string" ? normalizeEmail(input.email) : "";
  const rawSecret = typeof input.secret === "string" ? input.secret : "";
  const secret = rawSecret.trim();
  // Every failure returns the same generic message (no enumeration of
  // staff emails, revoked students or name mismatches) and, when the
  // email is usable, is recorded as a login_failed activity event.
  const fail: () => never = () => {
    if (isValidEmail(email)) tryRecord(() => { recordMockLoginFailed(email, "rejected") });
    throw new Error(INVALID_STUDENT_LOGIN_MESSAGE);
  };
  if (!isValidEmail(email) || !secret || secret.length > 128) fail();

  const credential = credentials.find((entry) => entry.email === email);
  if (credential) {
    // Staff passwords are compared exactly (never trimmed); student
    // access codes below use the trimmed secret.
    if (rawSecret !== credential.password || expected === "student") fail();
    persistMockSession({ role: credential.role, email: credential.email, fullName: credential.fullName });
    recordLoginEvent(credential.fullName, credential.email, credential.role);
    return { role: credential.role };
  }
  if (expected === "staff") fail();

  const fullName = typeof input.full_name === "string" ? normalizeDisplayName(input.full_name) : "";
  if (fullName.length < 2 || fullName.length > 80) fail();

  const now = Date.now();
  const secretUpper = secret.toUpperCase();
  const accessCode = accessCodes.find(
    (entry) => entry.code.toUpperCase() === secretUpper && entry.active
      && (entry.expires_at === null || Date.parse(entry.expires_at) > now),
  );
  if (!accessCode) fail();

  // Personal-code binding and capacity, mirroring code_allows_student.
  if (accessCode.bound_email && accessCode.bound_email !== email) fail();
  const existingForCapacity = students.find((entry) => entry.email === email);
  if (accessCode.max_students !== null) {
    const alreadyBound = existingForCapacity?.access_code_id === accessCode.id;
    if (!alreadyBound) {
      const used = students.filter((entry) => entry.access_code_id === accessCode.id).length;
      if (used >= accessCode.max_students) fail();
    }
  }

  const existing = existingForCapacity;
  if (existing) {
    if (existing.status !== "active") fail();
    if (normalizeDisplayName(existing.full_name) !== fullName) fail();
    existing.access_code_id = accessCode.id;
    existing.last_login_at = nowIso();
    existing.login_count += 1;
    return completeStudentSignIn(existing, accessCode);
  }
  const created: MockStudentRecord = {
    user_id: createUuid(), full_name: fullName, email, access_code_id: accessCode.id,
    status: "active", created_at: nowIso(), last_login_at: nowIso(), login_count: 1,
  };
  students.push(created);
  return completeStudentSignIn(created, accessCode);
}

function validateMockPdfFile(file: File): void {
  if (!file || file.size === 0) throw new Error("Please choose a PDF file to upload.");
  const fileName = typeof file.name === "string" ? file.name.toLowerCase() : "";
  if (file.type !== "application/pdf" && !fileName.endsWith(".pdf")) throw new Error("Only PDF files can be uploaded.");
  if (file.type && file.type !== "application/pdf") throw new Error("Only PDF files can be uploaded.");
  if (file.size > MAX_PDF_BYTES) throw new Error("This file is too large. The maximum size is 50 MB.");
}
function normalizeMockUploadMeta(meta: UploadMeta): UploadMeta {
  const title = typeof meta.title === "string" ? meta.title.trim() : "";
  const semester = typeof meta.semester === "string" ? meta.semester.trim() : "";
  const course = typeof meta.course === "string" ? meta.course.trim() : "";
  if (!title) throw new Error("Please give this document a title.");
  if (title.length > 200) throw new Error("The title is too long. Keep it under 200 characters.");
  if (!/^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$/.test(semester)) throw new Error("Choose a valid level (for example LS2, MS1, Concours).");
  const trackValue: unknown = meta.track;
  if (typeof trackValue !== "string" || !isTrack(trackValue)) throw new Error("Choose a valid track.");
  if (!course) throw new Error("Please enter the course name.");
  if (course.length > 120) throw new Error("The course name is too long. Keep it under 120 characters.");
  const kindValue: unknown = meta.kind;
  if (typeof kindValue !== "string" || !KIND_VALUES.has(kindValue)) throw new Error("Choose a valid document type.");
  const examTypeValue: unknown = meta.exam_type ?? null;
  if (examTypeValue !== null && (typeof examTypeValue !== "string" || !EXAM_TYPE_VALUES.has(examTypeValue))) {
    throw new Error("Choose a valid exam type.");
  }
  const yearValue: unknown = meta.year ?? null;
  if (yearValue !== null && (typeof yearValue !== "number" || !Number.isInteger(yearValue) || yearValue < 2000 || yearValue > 2100)) {
    throw new Error("Enter a valid year between 2000 and 2100.");
  }
  return {
    title, semester, track: trackValue, course, kind: kindValue as DocKind,
    exam_type: examTypeValue as PortalDocument["exam_type"], year: yearValue as number | null,
  };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export async function signIn(input: {
  email: string; secret: string; full_name?: string; turnstile_token?: string;
}): Promise<SignInResult> {
  return performSignIn(input, null);
}
export async function studentLogin(input: {
  full_name: string; email: string; access_code: string; turnstile_token?: string;
}): Promise<void> {
  await performSignIn(
    { email: input.email, secret: input.access_code, full_name: input.full_name, turnstile_token: input.turnstile_token },
    "student",
  );
}
export async function staffLogin(email: string, password: string): Promise<void> {
  await performSignIn({ email, secret: password }, "staff");
}
export async function logout(): Promise<void> { persistMockSession(null) }

// ---------------------------------------------------------------------------
// Terms (v4, in-memory)
// ---------------------------------------------------------------------------

export async function getTermsStatus(): Promise<TermsStatus> {
  const session = requireUsableMockSession();
  if (session.role !== "student") return { version: CURRENT_TERMS_VERSION, accepted: false };
  const userId = findMockUserId(session.email);
  return { version: CURRENT_TERMS_VERSION, accepted: userId ? termsAcceptedUserIds.has(userId) : false };
}
export async function acceptTerms(version: string): Promise<void> {
  const session = requireUsableMockSession();
  if (session.role !== "student") throw new Error("You do not have permission to perform this action.");
  if (version !== CURRENT_TERMS_VERSION) throw new Error("These terms are no longer current. Reload the page and try again.");
  const userId = findMockUserId(session.email);
  if (!userId) throw new Error("Your session has expired. Please sign in again.");
  termsAcceptedUserIds.add(userId);
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export async function listDocuments(filters?: DocumentFilters): Promise<PortalDocument[]> {
  requireUsableMockSession();
  const limit = clampInt(filters?.limit, DEFAULT_DOCUMENT_LIMIT, 1, MAX_DOCUMENT_LIMIT);
  const offset = clampInt(filters?.offset, 0, 0);
  const search = filters?.search && filters.search.trim() ? filters.search.trim().toLowerCase() : null;
  return documents
    .filter((doc) => {
      if (filters?.semester && doc.semester !== filters.semester) return false;
      if (filters?.track && doc.track !== filters.track) return false;
      if (filters?.course && doc.course !== filters.course) return false;
      if (filters?.kind && doc.kind !== filters.kind) return false;
      if (filters?.exam_type && doc.exam_type !== filters.exam_type) return false;
      if (filters?.year !== undefined && doc.year !== filters.year) return false;
      if (search && !`${doc.title} ${doc.course}`.toLowerCase().includes(search)) return false;
      return true;
    })
    .map(toPortalDocument)
    .sort(compareDocumentsForLibrary)
    .slice(offset, offset + limit);
}

export async function listCourseFacets(): Promise<{ semester: string; track: Track; course: string; kind: DocKind; count: number }[]> {
  requireUsableMockSession();
  const counts = new Map<string, { semester: string; track: Track; course: string; kind: DocKind; count: number }>();
  for (const doc of documents) {
    const key = `${doc.semester}|${doc.track}|${doc.course}|${doc.kind}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { semester: doc.semester, track: doc.track, course: doc.course, kind: doc.kind, count: 1 });
  }
  return [...counts.values()].sort(compareCourseRows).map((entry) => ({ ...entry }));
}
export async function listCourses(): Promise<{ semester: string; track: Track; course: string; count: number }[]> {
  requireUsableMockSession();
  const counts = new Map<string, { semester: string; track: Track; course: string; count: number }>();
  for (const doc of documents) {
    const key = `${doc.semester} ${doc.track} ${doc.course}`;
    const existing = counts.get(key);
    if (existing) existing.count += 1;
    else counts.set(key, { semester: doc.semester, track: doc.track, course: doc.course, count: 1 });
  }
  return [...counts.values()].sort(compareCourseRows).map((entry) => ({ ...entry }));
}

export async function getDocumentAccess(documentId: string): Promise<DocumentAccess> {
  const session = requireUsableMockSession();
  if (session.role === "student") {
    const userId = findMockUserId(session.email);
    if (!userId || !termsAcceptedUserIds.has(userId)) throw new Error("terms_required: Accept the terms first.");
  }
  const record = documents.find((entry) => entry.id === documentId);
  if (!record) throw new Error("The requested item was not found.");
  const sourceBytes: Uint8Array = record.file
    ? new Uint8Array(await record.file.arrayBuffer())
    : new Uint8Array(await getSamplePdfBlob().arrayBuffer());
  const viewCode = generateViewCode();
  let stamped: Uint8Array;
  try {
    stamped = await stampPdf(PDFLib, sourceBytes, {
      name: session.fullName, email: session.email, issuedAt: new Date(), viewCode,
    });
  } catch {
    // Fail closed, exactly like get-document: never hand back the
    // unstamped bytes, and do not leak raw pdf-lib parse errors.
    throw new Error("We couldn't open this document. Please try again later.");
  }
  const data = new Uint8Array(stamped).buffer as ArrayBuffer;
  safeRecordDocView(session, record);
  return {
    data, title: record.title, kind: record.kind,
    watermark: { name: session.fullName, email: session.email, viewCode },
  };
}
function safeRecordDocView(session: MockSession, record: MockDocumentRecord): void {
  tryRecord(() => {
    const viewer = actorFromSession(session);
    if (viewer) recordMockDocView(viewer, { id: record.id, title: record.title });
  });
}

export async function uploadDocument(
  file: File, meta: UploadMeta, onProgress?: (pct: number) => void,
): Promise<PortalDocument> {
  const session = requireStaffSession();
  validateMockPdfFile(file);
  const normalized = normalizeMockUploadMeta(meta);
  const id = createUuid();
  const record: MockDocumentRecord = {
    id, title: normalized.title, semester: normalized.semester, track: normalized.track,
    course: normalized.course, kind: normalized.kind,
    exam_type: normalized.exam_type ?? null, year: normalized.year ?? null,
    file_size: file.size, created_at: nowIso(),
    storage_path: `${normalized.semester}/${normalized.track}/${id}.pdf`,
    uploaded_by: findMockUserId(session.email), file,
  };
  documents.push(record);
  safeRecordStaffAction(actorFromSession(session), "upload", {
    doc_id: record.id, doc_title: record.title, kind: record.kind, semester: record.semester,
    track: record.track, course: record.course, exam_type: record.exam_type, year: record.year,
  });
  tryRecord(() => { onProgress?.(100) });
  return toPortalDocument(record);
}
export async function deleteDocument(id: string): Promise<void> {
  const session = requireStaffSession();
  const index = documents.findIndex((entry) => entry.id === id);
  const record = documents[index];
  if (index < 0 || !record) throw new Error("The requested item was not found.");
  documents.splice(index, 1);
  safeRecordStaffAction(actorFromSession(session), "delete", {
    doc_id: record.id, doc_title: record.title, kind: record.kind, semester: record.semester,
    track: record.track, course: record.course, exam_type: record.exam_type, year: record.year,
  });
}

// ---------------------------------------------------------------------------
// Students and devices
// ---------------------------------------------------------------------------

export async function listStudents(): Promise<StudentRow[]> {
  const session = requireMockSession();
  if (session.role === "student") {
    const own = students.find((entry) => entry.email === session.email);
    return own ? [toStudentRow(own)] : [];
  }
  return [...students].sort(compareCreatedAtDesc).map(toStudentRow);
}
export async function setStudentStatus(userId: string, status: "active" | "revoked"): Promise<void> {
  const session = requireStaffSession();
  if (status !== "active" && status !== "revoked") throw new Error("Choose a valid student status.");
  const student = students.find((entry) => entry.user_id === userId);
  if (!student) throw new Error("The requested item was not found.");
  student.status = status;
  safeRecordStaffAction(actorFromSession(session), "set_student_status", { target_id: userId, status });
}
export async function listUserDevices(userId: string): Promise<UserDeviceRow[]> {
  const rows = await listUserDevicesFromActivity(userId);
  const reset = deviceResets.get(userId);
  if (!reset) return rows.map((row) => ({ ...row }));
  return rows
    .filter((row) => {
      const snapshotCount = reset.snapshot.get(row.device_id);
      // Used again after the reset (login_count moved past the
      // snapshot, or seen strictly after the reset time): visible.
      return snapshotCount === undefined || row.login_count > snapshotCount || Date.parse(row.last_seen) > reset.cutoffMs;
    })
    .map((row) => ({ ...row }));
}
export async function resetUserDevices(userId: string): Promise<number> {
  const session = requireStaffSession();
  if (typeof userId !== "string" || !userId.trim()) throw new Error("The requested item was not found.");
  const student = students.find((entry) => entry.user_id === userId.trim());
  if (!student) throw new Error("The requested item was not found.");
  setActivityActor(actorFromSession(session));
  const visible = await listUserDevices(student.user_id);
  const snapshot = new Map<string, number>();
  for (const row of visible) snapshot.set(row.device_id, row.login_count);
  deviceResets.set(student.user_id, { cutoffMs: Date.now(), snapshot });
  deviceKeysSinceReset.set(student.user_id, new Set<string>());
  safeRecordStaffAction(actorFromSession(session), "reset_user_devices", { target_id: student.user_id });
  return visible.length;
}

// ---------------------------------------------------------------------------
// Access codes
// ---------------------------------------------------------------------------

export async function listAccessCodes(): Promise<AccessCodeRow[]> {
  const session = requireMockSession();
  if (session.role === "student") return [];
  return [...accessCodes].sort(compareCreatedAtDesc).map(toAccessCodeRow);
}
function existingCodeSet(): Set<string> {
  return new Set<string>(accessCodes.map((entry) => entry.code.toUpperCase()));
}
function createAccessCodeRecord(params: {
  label: string; requestedCode: string; expiresAt: string | null;
  boundEmail: string | null; maxStudents: number | null;
}): CreatedAccessCode {
  const existingUpper = existingCodeSet();
  let plainCode = params.requestedCode;
  if (!plainCode) {
    plainCode = params.maxStudents !== null
      ? generatePersonalAccessCode(existingUpper)
      : generateReadableCode(new Set(accessCodes.map((entry) => entry.code)));
  } else if (existingUpper.has(plainCode.toUpperCase())) {
    throw new Error("This record already exists.");
  }
  const record: MockAccessCodeRecord = {
    id: createUuid(), label: params.label, code: plainCode, active: true,
    expires_at: params.expiresAt, created_at: nowIso(),
    max_students: params.maxStudents, students_used: 0, bound_email: params.boundEmail,
  };
  accessCodes.push(record);
  return { id: record.id, label: record.label, code: record.code, email: record.bound_email, max_students: record.max_students };
}
export async function createAccessCode(input: {
  label: string; code?: string; expires_at?: string; max_students?: number | null; email?: string;
}): Promise<CreatedAccessCode> {
  const session = requireStaffSession();
  const label = typeof input.label === "string" ? input.label.trim() : "";
  if (!label) throw new Error("Please enter a label for this access code.");
  const boundEmail = parseBoundEmail(input.email as unknown);
  const maxStudents = parseMaxStudents(input.max_students as unknown, boundEmail);
  const expiresAt = parseOptionalExpiry(input.expires_at as unknown);
  const requestedCode = typeof input.code === "string" ? input.code.trim() : "";
  const created = createAccessCodeRecord({ label, requestedCode, expiresAt, boundEmail, maxStudents });
  // Target is the code row id only: the plain code must never enter activity detail.
  safeRecordStaffAction(actorFromSession(session), "create_access_code", { target_id: created.id });
  return created;
}
export async function createAccessCodesBatch(
  items: BatchCodeInput[], expires_at?: string,
): Promise<{ created: CreatedAccessCode[]; failed: { email: string; error: string }[] }> {
  const session = requireStaffSession();
  if (!Array.isArray(items)) throw new Error("Please provide the student list.");
  if (items.length > MAX_BATCH_ACCESS_CODES) throw new Error("You can add at most 300 students at a time.");
  const expiresAt = parseOptionalExpiry(expires_at as unknown);
  const created: CreatedAccessCode[] = [];
  const failed: { email: string; error: string }[] = [];
  const seenEmails = new Set<string>();
  for (const item of items) {
    const rawItem: unknown = item;
    if (!isRecord(rawItem)) { failed.push({ email: "", error: "Enter the student's full name." }); continue }
    const rawEmail: unknown = rawItem["email"];
    const email = typeof rawEmail === "string" ? normalizeEmail(rawEmail) : "";
    const rawName: unknown = rawItem["name"];
    const name = typeof rawName === "string" ? normalizeDisplayName(rawName) : "";
    if (name.length < 2 || name.length > 80) { failed.push({ email, error: "Enter the student's full name." }); continue }
    if (!isValidEmail(email)) { failed.push({ email, error: "Enter a valid email address." }); continue }
    if (seenEmails.has(email)) { failed.push({ email, error: "This email is already in the list." }); continue }
    seenEmails.add(email);
    if (accessCodes.some((entry) => entry.bound_email === email)) {
      failed.push({ email, error: "A code already exists for this email." }); continue;
    }
    try {
      created.push(createAccessCodeRecord({ label: name, requestedCode: "", expiresAt, boundEmail: email, maxStudents: 1 }));
    } catch (error) {
      failed.push({ email, error: error instanceof Error ? error.message : "This student could not be added." });
    }
  }
  // Count only: codes and emails never enter the activity detail.
  if (created.length > 0) safeRecordStaffAction(actorFromSession(session), "create_access_codes_batch", { count: created.length });
  return { created, failed };
}
export async function setAccessCodeActive(id: string, active: boolean): Promise<void> {
  const session = requireStaffSession();
  if (typeof active !== "boolean") throw new Error("Choose whether this access code is active.");
  const record = accessCodes.find((entry) => entry.id === id);
  if (!record) throw new Error("The requested item was not found.");
  record.active = active;
  safeRecordStaffAction(actorFromSession(session), "set_access_code_active", { target_id: id, active });
}

// ---------------------------------------------------------------------------
// Council accounts (list: staff read-only; create/remove: owner)
// ---------------------------------------------------------------------------

export async function listCouncil(): Promise<CouncilMember[]> {
  requireStaffSession();
  return credentials
    .filter((entry) => entry.role === "council")
    .map((entry) => ({ user_id: entry.user_id, email: entry.email, created_at: entry.created_at }));
}
export async function createCouncil(input: { email: string; password: string }): Promise<void> {
  const session = requireOwnerSession();
  const email = typeof input.email === "string" ? normalizeEmail(input.email) : "";
  if (!isValidEmail(email)) throw new Error("Enter a valid email address.");
  const password = typeof input.password === "string" ? input.password : "";
  if (password.length < 12) throw new Error("Password must be at least 12 characters.");
  if (credentials.some((entry) => entry.email === email) || students.some((entry) => entry.email === email)) {
    throw new Error("An account with this email already exists.");
  }
  const userId = createUuid();
  credentials.push({ user_id: userId, email, password, fullName: displayNameFromEmail(email), role: "council", created_at: nowIso() });
  safeRecordStaffAction(actorFromSession(session), "create_council", { target_id: userId });
}
export async function removeCouncil(userId: string): Promise<void> {
  const session = requireOwnerSession();
  const index = credentials.findIndex((entry) => entry.user_id === userId && entry.role === "council");
  if (index < 0) throw new Error("The requested item was not found.");
  credentials.splice(index, 1);
  safeRecordStaffAction(actorFromSession(session), "remove_council", { target_id: userId });
}

// ---------------------------------------------------------------------------
// Overview statistics
// ---------------------------------------------------------------------------

async function computeVisibleDevicesTotal(): Promise<number> {
  const userIds = new Set<string>([
    ...credentials.map((c) => c.user_id),
    ...students.map((s) => s.user_id),
  ]);
  const deviceIds = new Set<string>();
  for (const userId of userIds) {
    for (const row of await listUserDevices(userId)) deviceIds.add(row.device_id);
  }
  return deviceIds.size;
}
export async function getStats(): Promise<PortalStats> {
  const session = requireStaffSession();
  // Re-sync the activity actor so counters and recent logins are
  // computed for exactly this caller (council never sees owner rows).
  setActivityActor(actorFromSession(session));
  const documentsByKind: PortalStats["documents_by_kind"] = {
    past_exam: 0, mock_exam: 0, guide: 0, notes: 0, other: 0,
  };
  for (const doc of documents) documentsByKind[doc.kind] += 1;
  const recentLogins = getRecentLogins();
  const counters = getActivityCounters();
  const loginCounters = getMockLoginCounters();
  let devicesTotal = counters.devices_total;
  try { devicesTotal = await computeVisibleDevicesTotal() } catch { devicesTotal = counters.devices_total }
  return {
    students_total: students.length,
    students_active: students.filter((s) => s.status === "active").length,
    students_revoked: students.filter((s) => s.status === "revoked").length,
    logins_today: loginCounters.logins_today,
    logins_7d: loginCounters.logins_7d,
    active_students_7d: loginCounters.active_students_7d,
    documents_total: documents.length,
    documents_by_kind: documentsByKind,
    views_7d: loginCounters.views_7d,
    alerts_open: counters.alerts_open,
    client_errors_24h: counters.client_errors_24h,
    devices_total: devicesTotal,
    recent_logins: recentLogins,
  };
}

// Sync the activity store with a session restored from localStorage.
setActivityActor(actorFromSession(currentSession));

// ---- appended by f4_client ----
export async function resendStudentCode(
  userId: string, opts?: { expires_at?: string },
): Promise<CreatedAccessCode> {
  const session = requireStaffSession();
  const trimmedUserId = typeof userId === "string" ? userId.trim() : "";
  const student = students.find((entry) => entry.user_id === trimmedUserId);
  if (!trimmedUserId || !student) throw new Error("The requested item was not found.");
  if (student.status === "revoked") throw new Error("Restore this student first.");
  const expiresAt = parseOptionalExpiry(opts?.expires_at);
  const current = student.access_code_id
    ? accessCodes.find((entry) => entry.id === student.access_code_id) ?? null
    : null;
  let created: CreatedAccessCode;
  if (current && current.max_students === 1 && current.bound_email === student.email) {
    // Replace the plain code in place: the access-code list (which is
    // what mock sign-in checks) now holds only the new code, so the
    // old string stops working immediately. The plain code is kept
    // only in this return value and never in the activity detail.
    current.code = generatePersonalAccessCode(existingCodeSet());
    if (expiresAt !== null) current.expires_at = expiresAt;
    created = { id: current.id, label: current.label, code: current.code, email: student.email, max_students: 1 };
  } else {
    // Shared group code (or no code yet): leave it untouched for every
    // other student and move this student to a new personal code.
    created = createAccessCodeRecord({
      label: student.full_name, requestedCode: "", expiresAt, boundEmail: student.email, maxStudents: 1,
    });
    student.access_code_id = created.id;
  }
  safeRecordStaffAction(actorFromSession(session), "resend_code", { target_id: student.user_id });
  return created;
}
export async function regenerateAccessCode(
  codeId: string, opts?: { expires_at?: string; reactivate?: boolean },
): Promise<CreatedAccessCode> {
  const session = requireStaffSession();
  const trimmedCodeId = typeof codeId === "string" ? codeId.trim() : "";
  const record = accessCodes.find((entry) => entry.id === trimmedCodeId);
  if (!trimmedCodeId || !record) throw new Error("The requested item was not found.");
  if (record.max_students !== 1) throw new Error("Group codes cannot be regenerated. Create a personal code instead.");
  const expiresAt = parseOptionalExpiry(opts?.expires_at);
  record.code = generatePersonalAccessCode(existingCodeSet());
  if (expiresAt !== null) record.expires_at = expiresAt;
  if (opts?.reactivate === true) record.active = true;
  safeRecordStaffAction(actorFromSession(session), "regenerate_code", { target_id: record.id });
  return { id: record.id, label: record.label, code: record.code, email: record.bound_email, max_students: record.max_students };
}
export async function resetCouncilPassword(userId: string): Promise<{ email: string; password: string }> {
  const session = requireOwnerSession();
  const trimmedUserId = typeof userId === "string" ? userId.trim() : "";
  const credential = credentials.find((entry) => entry.user_id === trimmedUserId && entry.role === "council");
  if (!trimmedUserId || !credential) throw new Error("The requested item was not found.");
  credential.password = randomFrom(CODE_ALPHABET, 16);
  safeRecordStaffAction(actorFromSession(session), "reset_council_password", { target_id: credential.user_id });
  return { email: credential.email, password: credential.password };
}
