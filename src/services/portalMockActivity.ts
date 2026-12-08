import type {
  AbuseFlag,
  AbuseFlagKind,
  ActivityEvent,
  ActivityEventType,
  ActivityQuery,
  ClientErrorSummary,
  ClientInfo,
  DeviceInfo,
  RecentLogin,
  Role,
  TrackEvent,
  TrackEventType,
  UserDeviceRow,
} from "../types/portal";

export interface MockActor {
  user_id: string | null;
  email: string;
  full_name: string;
  role: Role;
}

const PERMISSION_ERROR = "You do not have permission to do that.";
const OWNER_EMAIL = "owner@example.com";
const OWNER_USER_ID = "55555555-5555-4555-8555-000000000002";
const HOUR_MS = 60 * 60 * 1000;

function actorOf(user_id: string, email: string, full_name: string, role: Role): MockActor {
  return { user_id, email, full_name, role };
}
const SARA = actorOf("44444444-4444-4444-8444-000000000001", "sara@example.com", "Sara Haddad", "student");
const OMAR = actorOf("44444444-4444-4444-8444-000000000002", "omar@example.com", "Omar Khalil", "student");
const LINA = actorOf("44444444-4444-4444-8444-000000000003", "lina@example.com", "Lina Mansour", "student");
const YOUSSEF = actorOf("44444444-4444-4444-8444-000000000004", "youssef@example.com", "Youssef Nabil", "student");
const MARIAM = actorOf("44444444-4444-4444-8444-000000000005", "mariam@example.com", "Mariam Saleh", "student");
const COUNCIL = actorOf("55555555-5555-4555-8555-000000000001", "council@example.com", "Student Council", "council");
const OWNER = actorOf(OWNER_USER_ID, OWNER_EMAIL, "Portal Owner", "owner");
const KNOWN_ACTORS: MockActor[] = [SARA, OMAR, LINA, YOUSSEF, MARIAM, COUNCIL, OWNER];

interface StoredDevice {
  user_id: string;
  device_id: string;
  first_seen: string;
  last_seen: string;
  login_count: number;
  last_ip: string | null;
  last_country: string | null;
  city: string | null;
  browser: string | null;
  os: string | null;
  device_type: DeviceInfo["device_type"];
  screen: string | null;
  language: string | null;
  timezone: string | null;
  user_agent: string | null;
}

type EventDraft = Omit<ActivityEvent, "id">;
interface DraftOptions {
  user_id?: string | null;
  email?: string | null;
  full_name?: string | null;
  role?: string | null;
  doc_id?: string | null;
  doc_title?: string | null;
  path?: string | null;
  session_id?: string | null;
  severity?: 0 | 1 | 2;
  detail?: Record<string, string | number | boolean | null>;
  device?: DeviceInfo;
}

let currentActor: MockActor | null = null;
let events: ActivityEvent[] = [];
let devices: StoredDevice[] = [];
let nextId = 1;

/**
 * Local user-agent parser. Categories match the server parser: familiar
 * browser product names; device types mobile/tablet/desktop/bot/unknown.
 */
function parseUserAgent(ua: string): {
  browser: string | null;
  os: string | null;
  device_type: DeviceInfo["device_type"];
} {
  const text = ua.trim();
  if (!text) return { browser: null, os: null, device_type: "unknown" };
  const deviceType: DeviceInfo["device_type"] = /bot|crawler|spider|slurp|curl\/|wget|python-requests|okhttp/i.test(text)
    ? "bot"
    : /ipad|tablet/i.test(text) || (/android/i.test(text) && !/mobile/i.test(text))
      ? "tablet"
      : /iphone|ipod|android.*mobile|mobi/i.test(text)
        ? "mobile"
        : "desktop";
  let browser: string | null = null;
  const browserChecks: ReadonlyArray<readonly [RegExp, string]> = [
    [/edg(a|i|e)?\//i, "Edge"],
    [/opr\/|opera/i, "Opera"],
    [/firefox\/|fxios\//i, "Firefox"],
    [/crios\/|chrome\//i, "Chrome"],
    [/safari\//i, "Safari"],
  ];
  for (const [pattern, name] of browserChecks) {
    if (pattern.test(text)) { browser = name; break }
  }
  let os: string | null = null;
  const osChecks: ReadonlyArray<readonly [RegExp, string]> = [
    [/windows/i, "Windows"],
    [/iphone|ipad|ipod/i, "iOS"],
    [/android/i, "Android"],
    [/mac os x|macintosh/i, "macOS"],
    [/linux/i, "Linux"],
  ];
  for (const [pattern, name] of osChecks) {
    if (pattern.test(text)) { os = name; break }
  }
  return { browser, os, device_type: deviceType };
}

function deriveDeviceId(seed: string): string {
  let h1 = 5381;
  let h2 = 52711;
  for (let i = 0; i < seed.length; i += 1) {
    const code = seed.charCodeAt(i);
    h1 = ((h1 * 33) ^ code) >>> 0;
    h2 = ((h2 * 31) + code) >>> 0;
  }
  return `mockdev-${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function emptyDeviceInfo(): DeviceInfo {
  return {
    device_id: null, browser: null, os: null, device_type: null, ip: null,
    country: null, city: null, screen: null, language: null, timezone: null, user_agent: null,
  };
}
function toDeviceInfo(d: StoredDevice): DeviceInfo {
  return {
    device_id: d.device_id, browser: d.browser, os: d.os, device_type: d.device_type,
    ip: d.last_ip, country: d.last_country, city: d.city, screen: d.screen,
    language: d.language, timezone: d.timezone, user_agent: d.user_agent,
  };
}
function toUserDeviceRow(d: StoredDevice): UserDeviceRow {
  return {
    user_id: d.user_id, device_id: d.device_id, first_seen: d.first_seen, last_seen: d.last_seen,
    login_count: d.login_count, last_ip: d.last_ip, last_country: d.last_country,
    browser: d.browser, os: d.os, device_type: d.device_type, screen: d.screen,
    language: d.language, timezone: d.timezone,
  };
}
function cloneEvent(event: ActivityEvent): ActivityEvent {
  return { ...event, detail: { ...event.detail }, device: { ...event.device } };
}
function isOwnerSubject(role: string | null, email: string | null): boolean {
  return role === "owner" || (email !== null && email.trim().toLowerCase() === OWNER_EMAIL);
}
function isVisibleEvent(event: ActivityEvent): boolean {
  return currentActor?.role === "owner" || !isOwnerSubject(event.role, event.email);
}
function isVisibleDevice(device: StoredDevice): boolean {
  return currentActor?.role === "owner" || device.user_id !== OWNER_USER_ID;
}
function requireStaff(): void {
  if (!currentActor || (currentActor.role !== "council" && currentActor.role !== "owner")) {
    throw new Error(PERMISSION_ERROR);
  }
}

// Mirrors the server-side detail cleaning: flat primitives only,
// at most 20 keys, keys capped at 40 chars, strings at 300 chars.
// Non-finite numbers (NaN/Infinity, which JSON cannot represent)
// become null instead of leaking into stored events.
function sanitizeDetail(value: unknown): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [rawKey, item] of Object.entries(value as Record<string, unknown>)) {
    if (Object.keys(out).length >= 20) break;
    const key = rawKey.slice(0, 40);
    if (!key) continue;
    if (typeof item === "string") out[key] = item.slice(0, 300);
    else if (typeof item === "number") out[key] = Number.isFinite(item) ? item : null;
    else if (typeof item === "boolean" || item === null) out[key] = item;
  }
  return out;
}

function mostRecentDevice(userId: string | null): StoredDevice | null {
  if (!userId) return null;
  let best: StoredDevice | null = null;
  for (const device of devices) {
    if (device.user_id !== userId) continue;
    if (!best || Date.parse(device.last_seen) > Date.parse(best.last_seen)) best = device;
  }
  return best;
}
function deviceInfoForActor(actor: MockActor): DeviceInfo {
  const device = mostRecentDevice(actor.user_id);
  return device ? toDeviceInfo(device) : emptyDeviceInfo();
}
function deviceInfoForTracked(client: ClientInfo, userId: string | null): DeviceInfo {
  const deviceId = client.device_id ? client.device_id : null;
  const existing = userId && deviceId
    ? devices.find((d) => d.user_id === userId && d.device_id === deviceId)
    : undefined;
  if (existing) {
    return {
      ...toDeviceInfo(existing),
      screen: client.screen || existing.screen,
      language: client.language || existing.language,
      timezone: client.timezone || existing.timezone,
    };
  }
  const parsed = parseUserAgent(client.platform ?? "");
  return {
    device_id: deviceId, browser: parsed.browser, os: parsed.os, device_type: parsed.device_type,
    ip: null, country: null, city: null,
    screen: client.screen || null, language: client.language || null,
    timezone: client.timezone || null, user_agent: null,
  };
}
function appendEvent(draft: EventDraft): ActivityEvent {
  const event: ActivityEvent = { ...draft, id: nextId };
  nextId += 1;
  events.push(event);
  return event;
}
function compareNewestFirst(a: ActivityEvent, b: ActivityEvent): number {
  const byTime = Date.parse(b.at) - Date.parse(a.at);
  return byTime !== 0 ? byTime : b.id - a.id;
}
function clampHours(hours: number | undefined, fallback: number): number {
  const raw = hours === undefined || !Number.isFinite(hours) ? fallback : Math.floor(hours);
  return Math.min(720, Math.max(1, raw));
}
function latestAt(list: ActivityEvent[]): string {
  return [...list].sort(compareNewestFirst)[0]?.at ?? new Date(0).toISOString();
}
function groupBy<T>(items: T[], key: (item: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (k === null) continue;
    const existing = map.get(k);
    if (existing) existing.push(item);
    else map.set(k, [item]);
  }
  return map;
}
function lookupActorById(userId: string): MockActor | undefined {
  return KNOWN_ACTORS.find((a) => a.user_id === userId);
}
function lookupActorByEmail(email: string): MockActor | undefined {
  const target = email.trim().toLowerCase();
  return KNOWN_ACTORS.find((a) => a.email.toLowerCase() === target);
}
function identityForUser(
  userId: string, userEvents: ActivityEvent[],
): { email: string | null; full_name: string | null } {
  const sorted = [...userEvents].sort(compareNewestFirst);
  const known = lookupActorById(userId);
  return {
    email: sorted.find((e) => e.email)?.email ?? known?.email ?? null,
    full_name: sorted.find((e) => e.full_name)?.full_name ?? known?.full_name ?? null,
  };
}

function computeAbuseFlags(hoursInput: number | undefined): AbuseFlag[] {
  const hours = clampHours(hoursInput, 24);
  const start = Date.now() - hours * HOUR_MS;
  const inWindow = events.filter((e) => isVisibleEvent(e) && Date.parse(e.at) >= start);
  const flags: AbuseFlag[] = [];

  for (const [userId, userEvents] of groupBy(inWindow, (e) => e.user_id)) {
    if (userId === OWNER_USER_ID) continue;
    const identity = identityForUser(userId, userEvents);
    const deviceIds = new Set<string>();
    const ips = new Set<string>();
    const countries = new Set<string>();
    const docIds = new Set<string>();
    let docViewCount = 0;
    let violationCount = 0;
    for (const item of userEvents) {
      if (item.device.device_id) deviceIds.add(item.device.device_id);
      if (item.device.ip) ips.add(item.device.ip);
      if (item.device.country) countries.add(item.device.country);
      if (item.event === "doc_view") {
        docViewCount += 1;
        if (item.doc_id) docIds.add(item.doc_id);
      }
      if (item.event === "violation") violationCount += 1;
    }
    const addFlag = (
      flag: AbuseFlagKind, severity: 1 | 2, count: number,
      detail: Record<string, string | number | boolean | null>, relevant: ActivityEvent[],
    ): void => {
      flags.push({
        user_id: userId, email: identity.email, full_name: identity.full_name, flag,
        severity, count, window_hours: hours,
        last_at: latestAt(relevant.length > 0 ? relevant : userEvents), detail,
      });
    };
    const specs: Array<{
      flag: AbuseFlagKind; min: number; severity: 1 | 2; count: number;
      detail: Record<string, string | number | boolean | null>; relevant: ActivityEvent[];
    }> = [
      {
        flag: "many_devices", min: 3, severity: deviceIds.size >= 5 ? 2 : 1, count: deviceIds.size,
        detail: { devices: deviceIds.size },
        relevant: userEvents.filter((e) => e.device.device_id !== null),
      },
      {
        flag: "many_ips", min: 4, severity: ips.size >= 8 ? 2 : 1, count: ips.size,
        detail: { ips: ips.size },
        relevant: userEvents.filter((e) => e.device.ip !== null),
      },
      {
        flag: "many_countries", min: 2, severity: 2, count: countries.size,
        detail: { countries: countries.size },
        relevant: userEvents.filter((e) => e.device.country !== null),
      },
      {
        flag: "heavy_viewing", min: 60, severity: docViewCount >= 100 ? 2 : 1, count: docViewCount,
        detail: { views: docViewCount },
        relevant: userEvents.filter((e) => e.event === "doc_view"),
      },
      {
        flag: "many_documents", min: 25, severity: docIds.size >= 40 ? 2 : 1, count: docIds.size,
        detail: { documents: docIds.size },
        relevant: userEvents.filter((e) => e.event === "doc_view" && e.doc_id !== null),
      },
      {
        flag: "violations", min: 3, severity: violationCount >= 10 ? 2 : 1, count: violationCount,
        detail: { violations: violationCount },
        relevant: userEvents.filter((e) => e.event === "violation"),
      },
    ];
    for (const spec of specs) {
      if (spec.count >= spec.min) addFlag(spec.flag, spec.severity, spec.count, spec.detail, spec.relevant);
    }
  }

  const byEmail = groupBy(inWindow, (e) =>
    e.event === "login_failed" && e.email ? e.email.trim().toLowerCase() : null);
  for (const group of byEmail.values()) {
    if (group.length < 5) continue;
    const sorted = [...group].sort(compareNewestFirst);
    const latest = sorted[0];
    if (!latest || !latest.email) continue;
    flags.push({
      user_id: sorted.find((e) => e.user_id)?.user_id ?? null,
      email: latest.email,
      full_name: sorted.find((e) => e.full_name)?.full_name ?? lookupActorByEmail(latest.email)?.full_name ?? null,
      flag: "failed_logins",
      severity: group.length >= 15 ? 2 : 1,
      count: group.length,
      window_hours: hours,
      last_at: latestAt(group),
      detail: { attempts: group.length },
    });
  }

  const byDevice = groupBy(inWindow, (e) => {
    const deviceId = e.device.device_id;
    const uid = e.user_id;
    if (!deviceId || !uid) return null;
    const isStudent = e.role === "student" || lookupActorById(uid)?.role === "student";
    return isStudent ? deviceId : null;
  });
  for (const [deviceId, group] of byDevice) {
    const studentIds = new Set<string>(group.flatMap((e) => (e.user_id ? [e.user_id] : [])));
    if (studentIds.size < 3) continue;
    flags.push({
      user_id: null, email: null, full_name: null, flag: "shared_device", severity: 2,
      count: studentIds.size, window_hours: hours, last_at: latestAt(group),
      detail: { students: studentIds.size, users: studentIds.size, count: studentIds.size, device_id: deviceId },
    });
  }

  flags.sort((a, b) => {
    if (a.severity !== b.severity) return b.severity - a.severity;
    const byTime = Date.parse(b.last_at) - Date.parse(a.last_at);
    if (byTime !== 0) return byTime;
    if (a.flag !== b.flag) return a.flag < b.flag ? -1 : 1;
    const aEmail = a.email ?? "";
    const bEmail = b.email ?? "";
    return aEmail < bEmail ? -1 : aEmail > bEmail ? 1 : 0;
  });
  return flags;
}

function computeErrorSummary(hoursInput: number | undefined): ClientErrorSummary[] {
  const hours = clampHours(hoursInput, 168);
  const start = Date.now() - hours * HOUR_MS;
  const groups = groupBy(events, (event) => {
    if (!isVisibleEvent(event) || event.event !== "client_error" || Date.parse(event.at) < start) return null;
    const raw = event.detail["message"];
    return typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 200) : "Unknown error";
  });
  const out: ClientErrorSummary[] = [];
  for (const [message, group] of groups) {
    const latest = [...group].sort(compareNewestFirst)[0];
    if (!latest) continue;
    const users = new Set<string>();
    for (const item of group) if (item.user_id) users.add(item.user_id);
    out.push({
      message, count: group.length, users: users.size, last_at: latest.at,
      path: latest.path, browser: latest.device.browser, os: latest.device.os,
    });
  }
  out.sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    const byTime = Date.parse(b.last_at) - Date.parse(a.last_at);
    if (byTime !== 0) return byTime;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
  return out.slice(0, 50);
}

/* ------------------------------------------------------------------ */
/* Seed data (relative to module load, about 90 events over 14 days)  */
/* ------------------------------------------------------------------ */

const UA_CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
const UA_SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";
const UA_FIREFOX_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0";
const UA_CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const UA_SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const UA_SAFARI_IPAD = "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";

const SEED_NOW = Date.now();
function hoursAgoIso(hours: number): string { return new Date(SEED_NOW - hours * HOUR_MS).toISOString() }
function seedDocId(n: number): string { return `20000000-0000-4000-8000-${String(n).padStart(12, "0")}` }

const DOC_TITLES: string[] = [
  "Algebra I - Final Exam 2024", "Organic Chemistry - Midterm 2024", "Physics II - Past Exam 2023",
  "Data Structures - Mock Exam 2024", "Anatomy - Resit Exam 2023", "Thermodynamics - Final Exam 2024",
  "Linear Algebra - Final Exam 2023", "Cell Biology - Mock Exam 2024", "Calculus - Resit Exam 2024",
  "Programming Basics - Final Exam 2023", "Statistics - Midterm 2024", "Physiology - Final Exam 2024",
];

const seedDrafts: EventDraft[] = [];
let seedDocCounter = 0;

function seedDevice(
  actor: MockActor, deviceId: string, ua: string, ip: string, country: string,
  city: string, screen: string, language: string, timezone: string,
  firstSeenHours: number, lastSeenHours: number, loginCount: number,
): StoredDevice {
  const userId = actor.user_id;
  if (!userId) throw new Error("Seeded actors must have a user id.");
  const parsed = parseUserAgent(ua);
  const row: StoredDevice = {
    user_id: userId, device_id: deviceId,
    first_seen: hoursAgoIso(firstSeenHours), last_seen: hoursAgoIso(lastSeenHours),
    login_count: loginCount, last_ip: ip, last_country: country, city,
    browser: parsed.browser, os: parsed.os, device_type: parsed.device_type,
    screen, language, timezone, user_agent: ua,
  };
  devices.push(row);
  return row;
}
function addSeedEvent(
  actor: MockActor | null, device: StoredDevice | null, at: string,
  event: ActivityEventType, opts: DraftOptions = {},
): void {
  seedDrafts.push({
    at,
    user_id: opts.user_id ?? actor?.user_id ?? null,
    email: opts.email ?? actor?.email ?? null,
    full_name: opts.full_name ?? actor?.full_name ?? null,
    role: opts.role ?? actor?.role ?? null,
    event,
    doc_id: opts.doc_id ?? null,
    doc_title: opts.doc_title ?? null,
    path: opts.path ?? null,
    session_id: opts.session_id ?? null,
    severity: opts.severity ?? 0,
    detail: opts.detail ?? {},
    device: opts.device ?? (device ? toDeviceInfo(device) : emptyDeviceInfo()),
  });
}
function seedLogin(actor: MockActor, device: StoredDevice, hours: number, severity: 0 | 1 | 2 = 0): void {
  addSeedEvent(actor, device, hoursAgoIso(hours), "login", {
    path: actor.role === "student" ? "/library" : "/council", severity,
  });
}
function seedDocView(actor: MockActor, device: StoredDevice, hours: number): void {
  seedDocCounter += 1;
  const index = (seedDocCounter - 1) % DOC_TITLES.length;
  const title = DOC_TITLES[index] ?? "Untitled exam";
  const id = seedDocId(index + 1);
  addSeedEvent(actor, device, hoursAgoIso(hours), "doc_view", {
    doc_id: id, doc_title: title, path: `/view/${id}`,
    detail: { duration_seconds: 60 + ((seedDocCounter * 37) % 540) },
  });
}
function seedClientError(actor: MockActor, device: StoredDevice, hours: number, message: string, path: string): void {
  addSeedEvent(actor, device, hoursAgoIso(hours), "client_error", {
    path, detail: { message, source: "src/components/WatermarkedPdf.tsx", line: 42 },
  });
}
function seedLoginFailed(email: string, hours: number, reason: string): void {
  addSeedEvent(null, null, hoursAgoIso(hours), "login_failed", {
    email, full_name: null, role: null, path: "/login",
    detail: { reason }, device: { ...emptyDeviceInfo(), ip: "203.0.113.45" },
  });
}
function seedViolation(device: StoredDevice, hours: number, docN: number, title: string, kind: string): void {
  addSeedEvent(OMAR, device, hoursAgoIso(hours), "violation", {
    doc_id: seedDocId(docN), doc_title: title, path: `/view/${seedDocId(docN)}`,
    severity: 1, detail: { kind },
  });
}
function seedStaffAction(
  actor: MockActor, device: StoredDevice, hours: number,
  detail: Record<string, string | number | boolean | null>,
  doc: { id?: string; title?: string } = {},
): void {
  addSeedEvent(actor, device, hoursAgoIso(hours), "staff_action", {
    doc_id: doc.id ?? null, doc_title: doc.title ?? null, path: "/council", detail,
  });
}

const saraPhone = seedDevice(SARA, "sara-android-pixel-0001", UA_CHROME_ANDROID, "91.134.22.10", "LB", "Beirut", "412x915", "en-GB", "Asia/Beirut", 168, 2, 3);
const saraIphone = seedDevice(SARA, "sara-iphone-safari-0002", UA_SAFARI_IPHONE, "91.134.22.10", "LB", "Beirut", "390x844", "en-GB", "Asia/Beirut", 240, 5, 2);
const saraFirefox = seedDevice(SARA, "sara-windows-firefox-0003", UA_FIREFOX_WINDOWS, "82.66.14.3", "FR", "Paris", "1920x1080", "fr-FR", "Europe/Paris", 9, 9, 1);
const saraMac = seedDevice(SARA, "sara-macos-safari-0004", UA_SAFARI_MAC, "82.66.14.3", "FR", "Paris", "1512x982", "fr-FR", "Europe/Paris", 14, 14, 1);
const saraIpad = seedDevice(SARA, "sara-ipad-safari-0005", UA_SAFARI_IPAD, "87.123.9.8", "DE", "Berlin", "1180x820", "de-DE", "Europe/Berlin", 20, 20, 1);
const omarPhone = seedDevice(OMAR, "omar-android-chrome-0001", UA_CHROME_ANDROID, "185.20.10.5", "LB", "Beirut", "412x915", "en-GB", "Asia/Beirut", 216, 3, 3);
const omarLaptop = seedDevice(OMAR, "omar-windows-chrome-0002", UA_CHROME_WINDOWS, "178.135.44.2", "LB", "Beirut", "1366x768", "en-GB", "Asia/Beirut", 26, 26, 1);
const linaIphone = seedDevice(LINA, "lina-iphone-safari-0001", UA_SAFARI_IPHONE, "91.134.77.12", "LB", "Beirut", "390x844", "en-GB", "Asia/Beirut", 264, 4, 4);
const youssefWindows = seedDevice(YOUSSEF, "youssef-windows-chrome-001", UA_CHROME_WINDOWS, "46.154.9.31", "LB", "Beirut", "1366x768", "en-GB", "Asia/Beirut", 216, 6, 3);
const mariamMac = seedDevice(MARIAM, "mariam-macos-safari-0001", UA_SAFARI_MAC, "212.12.140.9", "LB", "Beirut", "1512x982", "en-GB", "Asia/Beirut", 240, 12, 3);
const councilLaptop = seedDevice(COUNCIL, "council-laptop-chrome-01", UA_CHROME_WINDOWS, "91.134.22.44", "LB", "Beirut", "1440x900", "en-GB", "Asia/Beirut", 120, 30, 2);
const councilPhone = seedDevice(COUNCIL, "council-phone-android-02", UA_CHROME_ANDROID, "185.20.10.99", "LB", "Beirut", "412x915", "en-GB", "Asia/Beirut", 1, 1, 1);
const ownerLaptop = seedDevice(OWNER, "owner-laptop-firefox-0001", UA_FIREFOX_WINDOWS, "78.40.12.7", "LB", "Beirut", "1440x900", "en-GB", "Asia/Beirut", 72, 2, 2);

// Logins (27): Sara has a login on each of her five devices inside 24 h.
// Her seventh login sits at 167 h (not exactly 168 h) so the last-7-days
// window boundary never depends on millisecond timing between seeding and reading.
for (const [device, hours, severity] of [
  [saraPhone, 2, 0], [saraIphone, 5, 0], [saraFirefox, 9, 1], [saraMac, 14, 1],
  [saraIpad, 20, 1], [saraPhone, 72, 0], [saraPhone, 167, 0], [saraIphone, 240, 0],
] as const) seedLogin(SARA, device, hours, severity);
for (const [device, hours] of [[omarPhone, 3], [omarLaptop, 26], [omarPhone, 96], [omarPhone, 216]] as const) seedLogin(OMAR, device, hours);
for (const [device, hours] of [[linaIphone, 4], [linaIphone, 48], [linaIphone, 144], [linaIphone, 264]] as const) seedLogin(LINA, device, hours);
for (const [device, hours] of [[youssefWindows, 6], [youssefWindows, 72], [youssefWindows, 216]] as const) seedLogin(YOUSSEF, device, hours);
for (const [device, hours] of [[mariamMac, 12], [mariamMac, 96], [mariamMac, 240]] as const) seedLogin(MARIAM, device, hours);
for (const [device, hours] of [[councilPhone, 1], [councilLaptop, 30], [councilLaptop, 120]] as const) seedLogin(COUNCIL, device, hours);
for (const [device, hours] of [[ownerLaptop, 2], [ownerLaptop, 72]] as const) seedLogin(OWNER, device, hours);

// Document views (30).
for (const h of [1, 15, 30, 55, 80, 130, 200, 300]) seedDocView(SARA, saraPhone, h);
seedDocView(SARA, saraIphone, 12);
seedDocView(SARA, saraFirefox, 18);
seedDocView(SARA, saraIpad, 22);
for (const h of [2, 22, 70, 150, 280]) seedDocView(OMAR, omarPhone, h);
seedDocView(OMAR, omarLaptop, 20);
for (const h of [3, 40, 120, 210, 320]) seedDocView(LINA, linaIphone, h);
for (const h of [7, 48, 160, 260]) seedDocView(YOUSSEF, youssefWindows, h);
for (const h of [13, 60, 180]) seedDocView(MARIAM, mariamMac, h);
seedDocView(COUNCIL, councilPhone, 5);

// Page views (6).
for (const [actor, device, hours, path] of [
  [SARA, saraPhone, 6, "/library"],
  [OMAR, omarPhone, 10, "/library"],
  [LINA, linaIphone, 18, "/library"],
  [YOUSSEF, youssefWindows, 48, "/library"],
  [MARIAM, mariamMac, 72, "/library"],
  [COUNCIL, councilLaptop, 96, "/council"],
] as const) addSeedEvent(actor, device, hoursAgoIso(hours), "page", { path });

// Violations for Omar (3, spread so the 7-day count stays below the flag threshold).
seedViolation(omarPhone, 48, 2, "Organic Chemistry - Midterm 2024", "contextmenu");
seedViolation(omarPhone, 144, 6, "Thermodynamics - Final Exam 2024", "print");
seedViolation(omarLaptop, 288, 1, "Algebra I - Final Exam 2024", "printscreen");

// Client errors (11): ResizeObserver x6, two other messages x3 and x2.
seedClientError(SARA, saraPhone, 2, "ResizeObserver loop limit exceeded", `/view/${seedDocId(1)}`);
seedClientError(OMAR, omarLaptop, 8, "ResizeObserver loop limit exceeded", `/view/${seedDocId(2)}`);
seedClientError(LINA, linaIphone, 26, "ResizeObserver loop limit exceeded", `/view/${seedDocId(3)}`);
seedClientError(SARA, saraFirefox, 50, "ResizeObserver loop limit exceeded", `/view/${seedDocId(4)}`);
seedClientError(YOUSSEF, youssefWindows, 96, "ResizeObserver loop limit exceeded", `/view/${seedDocId(5)}`);
seedClientError(MARIAM, mariamMac, 144, "ResizeObserver loop limit exceeded", `/view/${seedDocId(6)}`);
seedClientError(LINA, linaIphone, 5, "Failed to fetch dynamically imported module", "/library");
seedClientError(OMAR, omarPhone, 72, "Failed to fetch dynamically imported module", "/library");
seedClientError(SARA, saraPhone, 120, "Failed to fetch dynamically imported module", "/library");
seedClientError(COUNCIL, councilLaptop, 30, "ChunkLoadError: Loading chunk 42 failed", "/council");
seedClientError(MARIAM, mariamMac, 156, "ChunkLoadError: Loading chunk 42 failed", "/library");

// Failed logins (7): six for an unknown email inside 24 h, one older.
for (const h of [1, 3, 5, 8, 13, 21]) seedLoginFailed("unknown@example.com", h, "rejected");
seedLoginFailed("nadim@example.com", 72, "rejected");

// Staff actions (6, one of them the hidden owner).
seedStaffAction(COUNCIL, councilLaptop, 10,
  { action: "upload", kind: "past_exam", semester: "LS2", track: "english", course: "Algebra I", exam_type: "final", year: 2024 },
  { id: seedDocId(1), title: "Algebra I - Final Exam 2024" });
seedStaffAction(COUNCIL, councilLaptop, 28,
  { action: "upload", kind: "past_exam", semester: "LS1", track: "english", course: "Organic Chemistry", exam_type: "midterm", year: 2024 },
  { id: seedDocId(2), title: "Organic Chemistry - Midterm 2024" });
seedStaffAction(COUNCIL, councilPhone, 50,
  { action: "delete", kind: "mock_exam", semester: "LS3", track: "french", course: "Thermodynamics", exam_type: "final", year: 2023 },
  { title: "Thermodynamics - Final Exam 2024" });
seedStaffAction(COUNCIL, councilLaptop, 80, { action: "create_access_code" });
seedStaffAction(COUNCIL, councilLaptop, 110, { action: "set_student_status", status: "revoked" });
seedStaffAction(OWNER, ownerLaptop, 20, { action: "create_council" });

// Logouts (2).
addSeedEvent(SARA, saraPhone, hoursAgoIso(16), "logout", { path: "/library" });
addSeedEvent(OMAR, omarPhone, hoursAgoIso(96), "logout", { path: "/library" });

seedDrafts.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
events = seedDrafts.map((draft, index) => ({ ...draft, id: index + 1 }));
nextId = events.length + 1;

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export function setActivityActor(actor: MockActor | null): void {
  currentActor = actor ? { ...actor } : null;
}

function actorEvent(
  actor: MockActor | null, event: ActivityEventType, patch: Partial<EventDraft> = {},
): EventDraft {
  return {
    at: new Date().toISOString(),
    user_id: actor?.user_id ?? null,
    email: actor?.email ?? null,
    full_name: actor?.full_name ?? null,
    role: actor?.role ?? null,
    event,
    doc_id: null, doc_title: null, path: null, session_id: null, severity: 0, detail: {},
    device: actor ? deviceInfoForActor(actor) : emptyDeviceInfo(),
    ...patch,
  };
}

export function recordMockLogin(actor: MockActor, userAgent?: string, client?: ClientInfo): void {
  const now = new Date().toISOString();
  const ua = (userAgent ?? "").trim();
  const parsed = parseUserAgent(ua || client?.platform || "");
  const clientDeviceId = client?.device_id?.trim() ?? "";
  const deviceId = clientDeviceId
    || deriveDeviceId(`${actor.user_id ?? actor.email}|${ua || client?.platform || "unknown"}`);
  let stored = actor.user_id
    ? devices.find((d) => d.user_id === actor.user_id && d.device_id === deviceId)
    : undefined;
  const severity: 0 | 1 | 2 = !stored && actor.user_id !== null
    && devices.some((d) => d.user_id === actor.user_id) ? 1 : 0;
  if (stored) {
    stored.last_seen = now;
    stored.login_count += 1;
    if (parsed.browser) stored.browser = parsed.browser;
    if (parsed.os) stored.os = parsed.os;
    if (parsed.device_type !== "unknown") stored.device_type = parsed.device_type;
    if (client?.screen) stored.screen = client.screen;
    if (client?.language) stored.language = client.language;
    if (client?.timezone) stored.timezone = client.timezone;
    if (ua) stored.user_agent = ua;
  } else if (actor.user_id) {
    stored = {
      user_id: actor.user_id, device_id: deviceId, first_seen: now, last_seen: now, login_count: 1,
      last_ip: null, last_country: null, city: null,
      browser: parsed.browser, os: parsed.os, device_type: parsed.device_type,
      screen: client?.screen || null, language: client?.language || null,
      timezone: client?.timezone || null, user_agent: ua || null,
    };
    devices.push(stored);
  }
  const deviceInfo: DeviceInfo = stored
    ? {
        ...toDeviceInfo(stored),
        screen: client?.screen || stored.screen,
        language: client?.language || stored.language,
        timezone: client?.timezone || stored.timezone,
        user_agent: ua || stored.user_agent,
      }
    : {
        device_id: deviceId, browser: parsed.browser, os: parsed.os, device_type: parsed.device_type,
        ip: null, country: null, city: null,
        screen: client?.screen || null, language: client?.language || null,
        timezone: client?.timezone || null, user_agent: ua || null,
      };
  appendEvent(actorEvent(actor, "login", {
    at: now,
    path: actor.role === "student" ? "/library" : "/council",
    session_id: client?.session_id || null,
    severity, device: deviceInfo,
  }));
}

export function recordMockStaffAction(
  actor: MockActor, action: string,
  detail?: Record<string, string | number | boolean | null>,
): void {
  const clean = sanitizeDetail(detail);
  appendEvent(actorEvent(actor, "staff_action", {
    doc_id: typeof clean["doc_id"] === "string" ? clean["doc_id"] : null,
    doc_title: typeof clean["doc_title"] === "string" ? clean["doc_title"] : null,
    path: "/council",
    detail: { ...clean, action },
  }));
}
export function recordMockDocView(actor: MockActor, doc: { id: string; title: string }): void {
  appendEvent(actorEvent(actor, "doc_view", {
    doc_id: doc.id, doc_title: doc.title, path: `/view/${doc.id}`,
  }));
}
export function recordMockLoginFailed(email: string, reason: string): void {
  appendEvent(actorEvent(null, "login_failed", {
    email: email.trim().slice(0, 500), path: "/login", detail: sanitizeDetail({ reason }),
  }));
}

export function getRecentLogins(): RecentLogin[] {
  return events
    .filter((e) => e.event === "login" && isVisibleEvent(e))
    .sort(compareNewestFirst)
    .slice(0, 20)
    .map((e) => ({
      full_name: e.full_name ?? "", email: e.email ?? "", role: e.role ?? "",
      logged_at: e.at, user_id: e.user_id, device: { ...e.device },
    }));
}

// Login/view counters for the council overview, computed from the same
// visibility-filtered store as getRecentLogins/getActivityCounters so
// every overview number describes the same rows for the current actor.
export function getMockLoginCounters(): {
  logins_today: number; logins_7d: number; active_students_7d: number; views_7d: number;
} {
  const nowMs = Date.now();
  const startOfToday = new Date(nowMs);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfTodayMs = startOfToday.getTime();
  const sevenDaysAgoMs = nowMs - 7 * 24 * HOUR_MS;
  let loginsToday = 0;
  let logins7d = 0;
  let views7d = 0;
  const activeStudents = new Set<string>();
  for (const event of events) {
    if (!isVisibleEvent(event)) continue;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at)) continue;
    if (event.event === "login") {
      if (at >= startOfTodayMs) loginsToday += 1;
      if (at >= sevenDaysAgoMs) {
        logins7d += 1;
        if (event.role === "student") {
          const key = event.email ?? event.user_id;
          if (key) activeStudents.add(key);
        }
      }
    } else if (event.event === "doc_view" && at >= sevenDaysAgoMs) {
      views7d += 1;
    }
  }
  return {
    logins_today: loginsToday, logins_7d: logins7d,
    active_students_7d: activeStudents.size, views_7d: views7d,
  };
}

export function getActivityCounters(): { alerts_open: number; client_errors_24h: number; devices_total: number } {
  const flags = computeAbuseFlags(24);
  const start = Date.now() - 24 * HOUR_MS;
  const clientErrors24h = events.filter(
    (e) => isVisibleEvent(e) && e.event === "client_error" && Date.parse(e.at) >= start,
  ).length;
  const deviceIds = new Set<string>(devices.filter(isVisibleDevice).map((d) => d.device_id));
  return {
    alerts_open: flags.filter((f) => f.severity === 2).length,
    client_errors_24h: clientErrors24h,
    devices_total: deviceIds.size,
  };
}

const TRACKABLE_ALL: ReadonlySet<TrackEventType> = new Set<TrackEventType>([
  "page", "doc_open", "doc_close", "violation", "client_error", "logout", "consent",
]);
const TRACKABLE_ANONYMOUS: ReadonlySet<TrackEventType> = new Set<TrackEventType>([
  "page", "client_error", "consent",
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function findKnownDocTitle(docId: string): string | null {
  return events.find((e) => e.doc_id === docId && e.doc_title)?.doc_title ?? null;
}

export async function trackEvents(trackedEvents: TrackEvent[], client: ClientInfo): Promise<void> {
  try {
    if (!Array.isArray(trackedEvents)) return;
    const safeClient: ClientInfo = (client as ClientInfo | null | undefined) ?? {
      device_id: "", session_id: "", screen: "", language: "", timezone: "", platform: "",
    };
    const actor = currentActor;
    const device = deviceInfoForTracked(safeClient, actor?.user_id ?? null);
    const now = new Date().toISOString();
    for (const tracked of trackedEvents) {
      if (!tracked || typeof tracked !== "object") continue;
      if (!TRACKABLE_ALL.has(tracked.event)) continue;
      if (!actor && !TRACKABLE_ANONYMOUS.has(tracked.event)) continue;
      const rawDocId = typeof tracked.doc_id === "string" ? tracked.doc_id.trim() : "";
      const docId = UUID_PATTERN.test(rawDocId) ? rawDocId : null;
      appendEvent(actorEvent(actor, tracked.event, {
        at: now,
        doc_id: docId,
        doc_title: docId ? findKnownDocTitle(docId) : null,
        path: typeof tracked.path === "string" ? tracked.path.slice(0, 500) : null,
        session_id: safeClient.session_id || null,
        severity: tracked.event === "violation" ? 1 : 0,
        detail: sanitizeDetail(tracked.detail),
        device,
      }));
    }
  } catch {
    // Tracking must never break the caller.
    return;
  }
}

export async function listActivity(q?: ActivityQuery): Promise<ActivityEvent[]> {
  requireStaff();
  const rawLimit = q?.limit;
  let limit = 100;
  if (rawLimit !== undefined && Number.isFinite(rawLimit)) {
    limit = Math.min(500, Math.max(1, Math.floor(rawLimit)));
  }
  const search = q?.search?.trim().toLowerCase() ?? "";
  const sinceMs = q?.since ? Date.parse(q.since) : Number.NaN;
  return events
    .filter((e) => {
      if (!isVisibleEvent(e)) return false;
      if (q?.user_id && e.user_id !== q.user_id) return false;
      if (q?.event && e.event !== q.event) return false;
      if (q?.severity_min !== undefined && e.severity < q.severity_min) return false;
      if (Number.isFinite(sinceMs) && Date.parse(e.at) < sinceMs) return false;
      if (q?.before_id !== undefined && e.id >= q.before_id) return false;
      if (search) {
        const haystacks = [e.email ?? "", e.full_name ?? "", e.path ?? "", e.device.ip ?? ""];
        if (!haystacks.some((value) => value.toLowerCase().includes(search))) return false;
      }
      return true;
    })
    .sort(compareNewestFirst)
    .slice(0, limit)
    .map(cloneEvent);
}

export async function listUserDevices(userId: string): Promise<UserDeviceRow[]> {
  requireStaff();
  if (currentActor?.role !== "owner" && userId === OWNER_USER_ID) return [];
  return devices
    .filter((d) => d.user_id === userId)
    .sort((a, b) => {
      const byTime = Date.parse(b.last_seen) - Date.parse(a.last_seen);
      return byTime !== 0 ? byTime : a.device_id < b.device_id ? -1 : a.device_id > b.device_id ? 1 : 0;
    })
    .map(toUserDeviceRow);
}

export async function getAbuseFlags(hours?: number): Promise<AbuseFlag[]> {
  requireStaff();
  return computeAbuseFlags(hours).map((flag) => ({ ...flag, detail: { ...flag.detail } }));
}
export async function getErrorSummary(hours?: number): Promise<ClientErrorSummary[]> {
  requireStaff();
  return computeErrorSummary(hours).map((row) => ({ ...row }));
}
