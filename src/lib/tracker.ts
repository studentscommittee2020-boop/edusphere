import { getClientInfo } from "@/lib/device";
import { trackEvents } from "@/services/portalApi";
import type { ClientInfo, TrackEvent } from "@/types/portal";

export type TrackDetailValue = string | number | boolean | null;
export type TrackDetail = Record<string, TrackDetailValue>;

const QUEUE_MAX = 200;
const FLUSH_INTERVAL_MS = 30000;
const FLUSH_BATCH_MAX = 25;
const FLUSH_TIMEOUT_MS = 10000;
const VIOLATION_RATE_LIMIT_MS = 10000;
const VIOLATION_MAP_MAX = 100;
const ERROR_DEDUPE_MS = 60000;
const ERROR_MAP_MAX = 200;
const ERROR_CAP_PER_PAGE = 5;
const MAX_FLUSH_RETRIES = 1;
const DETAIL_KEY_MAX_LENGTH = 40;
const DETAIL_VALUE_MAX_LENGTH = 300;
const DETAIL_MAX_KEYS = 20;
const PATH_MAX_LENGTH = 500;
const DOC_ID_MAX_LENGTH = 128;
const STACK_MAX_LENGTH = 1000;
const MESSAGE_MAX_LENGTH = 300;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const EMAIL_LIKE = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const DETAIL_DANGEROUS_KEYS: ReadonlySet<string> = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

interface QueuedTrackEvent {
  event: TrackEvent;
  retryCount: number;
}

let queue: QueuedTrackEvent[] = [];
let flushInterval: ReturnType<typeof setInterval> | null = null;
let flushPromise: Promise<void> | null = null;
let coreInstalled = false;
let errorHandlersInstalled = false;
let capturedErrorCount = 0;

const recentErrors = new Map<string, number>();
const recentViolations = new Map<string, number>();

interface CapturedError {
  message: string;
  source?: string;
  line?: number;
  column?: number;
  error?: unknown;
}

function stripControlChars(value: string): string {
  return value.replace(CONTROL_CHARS, " ");
}

/**
 * Defence in depth for text that is stored server-side and later read
 * by council staff: email addresses and bearer-shaped tokens that end
 * up inside an exception message or stack are not needed to fix the
 * bug (the event is already attributed to the signed-in account), so
 * they are scrubbed before the event leaves the browser.
 */
function scrubSensitiveText(value: string): string {
  return value
    .replace(BEARER_TOKEN, "Bearer [redacted]")
    .replace(EMAIL_LIKE, "[email]");
}

function currentPath(): string | undefined {
  try {
    return typeof window !== "undefined"
      ? window.location.pathname
      : undefined;
  } catch {
    return undefined;
  }
}

function inferDocIdFromPath(): string | undefined {
  const path = currentPath();
  if (!path) return undefined;

  const match = /^\/doc\/([^/]+)/.exec(path);
  const candidate = match?.[1];
  return candidate && candidate.length > 0 ? candidate : undefined;
}

function clientInfoForFlush(): ClientInfo {
  try {
    return getClientInfo();
  } catch {
    return {
      device_id: "",
      session_id: "",
      screen: "",
      language: "",
      timezone: "",
      platform: "",
    };
  }
}

function isDeviceOffline(): boolean {
  try {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  } catch {
    return false;
  }
}

function sanitizeDetail(
  input: TrackDetail | undefined,
): TrackDetail | undefined {
  if (!input) return undefined;

  const result: TrackDetail = {};
  let count = 0;

  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (count >= DETAIL_MAX_KEYS) break;

    const key = stripControlChars(rawKey).trim().slice(0, DETAIL_KEY_MAX_LENGTH);
    if (!key || DETAIL_DANGEROUS_KEYS.has(key)) continue;

    let value: TrackDetailValue;
    if (typeof rawValue === "string") {
      value = stripControlChars(rawValue).slice(0, DETAIL_VALUE_MAX_LENGTH);
    } else if (typeof rawValue === "number") {
      if (!Number.isFinite(rawValue)) continue;
      value = rawValue;
    } else if (typeof rawValue === "boolean" || rawValue === null) {
      value = rawValue;
    } else {
      continue;
    }

    result[key] = value;
    count += 1;
  }

  return count > 0 ? result : undefined;
}

function pruneTimedMap(
  map: Map<string, number>,
  now: number,
  ttlMs: number,
  maxEntries: number,
): void {
  for (const [key, timestamp] of map.entries()) {
    if (now - timestamp >= ttlMs) {
      map.delete(key);
    }
  }

  while (map.size > maxEntries) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

function trimQueueToMax(): void {
  while (queue.length > QUEUE_MAX) {
    queue.shift();
  }
}

function withFlushTimeout(promise: Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("Track flush timed out"));
    }, FLUSH_TIMEOUT_MS);

    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          error instanceof Error ? error : new Error("Track flush failed"),
        );
      },
    );
  });
}

function handleVisibilityChange(): void {
  try {
    if (document.visibilityState === "hidden") {
      void flushTracker();
    }
  } catch {
    // Tracking must never break the page.
  }
}

function handlePageHide(): void {
  void flushTracker();
}

function ensureCore(): void {
  if (coreInstalled) return;
  coreInstalled = true;

  try {
    if (typeof setInterval === "function") {
      flushInterval = setInterval(() => {
        void flushTracker();
      }, FLUSH_INTERVAL_MS);
    }
  } catch {
    flushInterval = null;
  }

  try {
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", handlePageHide);
    }
  } catch {
    // The periodic flush still applies.
  }

  try {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }
  } catch {
    // The periodic flush still applies.
  }
}

/**
 * No signed-out gate is attempted in this module. It receives no auth
 * state: AuthContext owns the user/role, and `es_session` is sent by
 * `trackEvents` as a same-origin cookie credential rather than read
 * here. A `document.cookie` probe is not a reliable substitute for a
 * session that may not be script-readable, and a reload with a still
 * valid session would look identical to a signed-out load. Anonymous
 * requests must therefore be rejected or ignored by `/api/track`
 * before any D1 write. This module bounds its anonymous surface by
 * never enqueueing `page`/`consent` events and by capping
 * `client_error` events per page load.
 */
export function flushTracker(): Promise<void> {
  if (flushPromise) return flushPromise;
  if (queue.length === 0) return Promise.resolve();

  flushPromise = (async (): Promise<void> => {
    try {
      while (queue.length > 0) {
        // Checked before every batch, so interval, visibilitychange,
        // pagehide and logout flushes all obey the same offline rule.
        // Queued events are retained for a later flush while offline.
        if (isDeviceOffline()) break;

        const batchItems = queue.slice(0, FLUSH_BATCH_MAX);
        queue = queue.slice(FLUSH_BATCH_MAX);
        const batch = batchItems.map((item) => item.event);

        try {
          await withFlushTimeout(
            trackEvents(batch, clientInfoForFlush()),
          );
        } catch {
          // `trackEvents` is specified as never throwing; treat any
          // failure (including a hung request on a dead mobile
          // connection) as eligible for exactly one retry on a later
          // flush, then drop the event. This bounds a persistent
          // outage to the initial attempt plus one retry instead of
          // requeueing forever every flush interval.
          const retryableBatch: QueuedTrackEvent[] = [];
          for (const item of batchItems) {
            if (item.retryCount < MAX_FLUSH_RETRIES) {
              retryableBatch.push({
                event: item.event,
                retryCount: item.retryCount + 1,
              });
            }
          }
          if (retryableBatch.length > 0) {
            queue = [...retryableBatch, ...queue];
            trimQueueToMax();
          }
          break;
        }
      }
    } finally {
      flushPromise = null;
    }
  })();

  return flushPromise;
}

export function track(event: TrackEvent): void {
  try {
    // Removed for free-plan request/D1-write cost. This check is at
    // the generic boundary so no caller can reintroduce either event
    // type through `track()`.
    if (event.event === "page" || event.event === "consent") return;

    ensureCore();

    const clean: TrackEvent = { event: event.event };

    if (typeof event.path === "string") {
      const cleanPath = stripControlChars(event.path).trim().slice(0, PATH_MAX_LENGTH);
      if (cleanPath) clean.path = cleanPath;
    }

    if (typeof event.doc_id === "string") {
      const cleanDocId = stripControlChars(event.doc_id)
        .trim()
        .slice(0, DOC_ID_MAX_LENGTH);
      if (cleanDocId) clean.doc_id = cleanDocId;
    }

    const cleanDetail = sanitizeDetail(event.detail);
    if (cleanDetail) clean.detail = cleanDetail;

    queue.push({ event: clean, retryCount: 0 });
    trimQueueToMax();

    // A logout must be delivered while the caller's token is still valid,
    // before AuthContext discards the local session.
    if (clean.event === "logout") {
      void flushTracker();
    }
  } catch {
    // Tracking must never break the application.
  }
}

export function trackPage(_path: string): void {
  // Intentionally a cheap no-op. The signature is retained so existing
  // route-tracking callers compile unchanged, but no page event is
  // enqueued and no flush work is installed by this call.
  return;
}

export function trackViolation(
  kind: string,
  extra?: TrackDetail,
): void {
  try {
    const normalizedKind =
      typeof kind === "string" && kind.trim().length > 0
        ? stripControlChars(kind).trim().slice(0, DETAIL_KEY_MAX_LENGTH)
        : "violation";
    const now = Date.now();
    const last = recentViolations.get(normalizedKind);
    if (last !== undefined && now - last < VIOLATION_RATE_LIMIT_MS) {
      return;
    }
    pruneTimedMap(
      recentViolations,
      now,
      VIOLATION_RATE_LIMIT_MS,
      VIOLATION_MAP_MAX,
    );
    recentViolations.set(normalizedKind, now);

    let docId = inferDocIdFromPath();
    const detail: TrackDetail = sanitizeDetail(extra) ?? {};
    delete detail.doc_id;

    if (extra && typeof extra.doc_id === "string") {
      const extraDocId = stripControlChars(extra.doc_id).trim().slice(0, DOC_ID_MAX_LENGTH);
      if (extraDocId) docId = extraDocId;
    }
    detail.kind = normalizedKind;

    const violationEvent: TrackEvent = {
      event: "violation",
      detail,
    };
    const path = currentPath();
    if (path) violationEvent.path = path;
    if (docId) violationEvent.doc_id = docId;

    track(violationEvent);
  } catch {
    // Tracking must never break the application.
  }
}

export function trackDocOpen(docId: string): void {
  const cleanDocId =
    typeof docId === "string"
      ? stripControlChars(docId).trim().slice(0, DOC_ID_MAX_LENGTH)
      : "";
  if (!cleanDocId) return;

  const openEvent: TrackEvent = { event: "doc_open", doc_id: cleanDocId };
  const path = currentPath();
  if (path) openEvent.path = path;
  track(openEvent);
}

export function trackDocClose(
  docId: string,
  seconds: number,
  pagesViewed: number,
): void {
  const cleanDocId =
    typeof docId === "string"
      ? stripControlChars(docId).trim().slice(0, DOC_ID_MAX_LENGTH)
      : "";
  if (!cleanDocId) return;

  const safeSeconds = Number.isFinite(seconds)
    ? Math.max(0, Math.round(seconds))
    : 0;
  const safePages = Number.isFinite(pagesViewed)
    ? Math.max(0, Math.round(pagesViewed))
    : 0;

  const closeEvent: TrackEvent = {
    event: "doc_close",
    doc_id: cleanDocId,
    detail: {
      seconds: safeSeconds,
      pages_viewed: safePages,
    },
  };
  const path = currentPath();
  if (path) closeEvent.path = path;
  track(closeEvent);
}

function captureClientError(input: CapturedError): void {
  try {
    if (capturedErrorCount >= ERROR_CAP_PER_PAGE) return;

    const message = scrubSensitiveText(
      stripControlChars(
        typeof input.message === "string" && input.message.trim().length > 0
          ? input.message.trim()
          : "Unknown error",
      ),
    ).slice(0, MESSAGE_MAX_LENGTH);

    const sourceOnly =
      typeof input.source === "string"
        ? input.source.trim().split(/[?#]/)[0]
        : undefined;
    const source =
      typeof sourceOnly === "string" && sourceOnly.length > 0
        ? stripControlChars(sourceOnly).slice(0, MESSAGE_MAX_LENGTH)
        : undefined;
    const line =
      typeof input.line === "number" &&
      Number.isFinite(input.line) &&
      input.line > 0
        ? Math.round(input.line)
        : undefined;
    const column =
      typeof input.column === "number" &&
      Number.isFinite(input.column) &&
      input.column > 0
        ? Math.round(input.column)
        : undefined;

    const dedupeKey = `${message}|${source ?? ""}|${line ?? 0}`;
    const now = Date.now();
    const lastSeen = recentErrors.get(dedupeKey);
    if (lastSeen !== undefined && now - lastSeen < ERROR_DEDUPE_MS) {
      return;
    }

    pruneTimedMap(recentErrors, now, ERROR_DEDUPE_MS, ERROR_MAP_MAX);

    recentErrors.set(dedupeKey, now);
    capturedErrorCount += 1;

    const detail: TrackDetail = { message };
    if (source) detail.source = source;
    if (line !== undefined) detail.line = line;
    if (column !== undefined) detail.column = column;

    if (input.error instanceof Error && input.error.stack) {
      detail.stack = scrubSensitiveText(stripControlChars(input.error.stack)).slice(
        0,
        STACK_MAX_LENGTH,
      );
    } else if (typeof input.error === "string" && input.error.trim().length > 0) {
      detail.stack = scrubSensitiveText(stripControlChars(input.error)).slice(
        0,
        STACK_MAX_LENGTH,
      );
    }

    const errorEvent: TrackEvent = {
      event: "client_error",
      detail,
    };
    const path = currentPath();
    if (path) errorEvent.path = path;
    track(errorEvent);
  } catch {
    // Error reporting must never introduce a second error.
  }
}

function handleErrorEvent(event: ErrorEvent): void {
  captureClientError({
    message: event.message || "Unknown error",
    source: event.filename || undefined,
    line: event.lineno || undefined,
    column: event.colno || undefined,
    error: event.error,
  });
}

function handleWindowOnError(
  message: unknown,
  source?: unknown,
  lineno?: unknown,
  colno?: unknown,
  error?: unknown,
): boolean {
  captureClientError({
    message:
      typeof message === "string" && message.trim().length > 0
        ? message
        : error instanceof Error
          ? error.message
          : "Unknown error",
    source: typeof source === "string" ? source : undefined,
    line: typeof lineno === "number" ? lineno : undefined,
    column: typeof colno === "number" ? colno : undefined,
    error,
  });
  return false;
}

function handleUnhandledRejection(event: Event): void {
  const record = event as unknown as Record<string, unknown>;
  const reason: unknown = record.reason;

  if (reason instanceof Error) {
    captureClientError({ message: reason.message, error: reason });
  } else if (typeof reason === "string" && reason.trim().length > 0) {
    captureClientError({ message: reason, error: reason });
  } else {
    captureClientError({
      message: "Unhandled promise rejection",
      error: reason,
    });
  }
}

export function initTracker(): void {
  ensureCore();
  if (errorHandlersInstalled) return;
  if (typeof window === "undefined") return;
  errorHandlersInstalled = true;

  let errorListenerInstalled = false;
  try {
    window.addEventListener("error", handleErrorEvent);
    errorListenerInstalled = true;
  } catch {
    errorListenerInstalled = false;
  }

  if (!errorListenerInstalled) {
    // Only fall back to window.onerror when addEventListener failed, and
    // chain any handler that was already installed instead of silently
    // replacing it. Installing both unconditionally made every error
    // arrive twice and clobbered other libraries' handlers.
    try {
      const previousOnError = window.onerror;
      window.onerror = (message, source, lineno, colno, error) => {
        handleWindowOnError(message, source, lineno, colno, error);
        if (typeof previousOnError === "function") {
          try {
            return (
              previousOnError(message, source, lineno, colno, error) ??
              false
            );
          } catch {
            return false;
          }
        }
        return false;
      };
    } catch {
      // Error reporting is best-effort.
    }
  }

  try {
    window.addEventListener("unhandledrejection", handleUnhandledRejection);
  } catch {
    // Rejection reporting is best-effort.
  }
}

function isDevtoolsLikelyOpen(): boolean {
  try {
    if (typeof window === "undefined") return false;

    // Phones have no docked DevTools, and mobile browser chrome animating
    // changes innerHeight enough to trip a naive outer/inner delta check.
    // Flagging ordinary phone scrolling as a violation would poison the
    // abuse signal, so the heuristic only runs on fine pointers.
    try {
      if (window.matchMedia("(pointer: coarse)").matches) return false;
    } catch {
      // Fall through to the size checks below.
    }
    if (window.innerWidth < 768) return false;

    const widthDelta = window.outerWidth - window.innerWidth;
    const heightDelta = window.outerHeight - window.innerHeight;
    return widthDelta > 200 || heightDelta > 200;
  } catch {
    return false;
  }
}

export function installViewerGuards(
  element: Element | null | undefined,
  docId: string,
): () => void {
  if (!element) {
    return () => undefined;
  }

  let cleaned = false;
  let devtoolsInterval: ReturnType<typeof setInterval> | null = null;

  const checkDevtools = (): void => {
    if (!isDevtoolsLikelyOpen()) return;
    let widthDelta = 0;
    let heightDelta = 0;
    try {
      widthDelta = window.outerWidth - window.innerWidth;
      heightDelta = window.outerHeight - window.innerHeight;
    } catch {
      widthDelta = 0;
      heightDelta = 0;
    }
    trackViolation("devtools", {
      doc_id: docId,
      width_delta: widthDelta,
      height_delta: heightDelta,
    });
  };

  const handleContextMenu = (event: Event): void => {
    event.preventDefault();
    trackViolation("context_menu", { doc_id: docId });
  };

  const handleCopy = (event: Event): void => {
    event.preventDefault();
    trackViolation("copy", { doc_id: docId });
  };

  const handleCut = (event: Event): void => {
    event.preventDefault();
    trackViolation("cut", { doc_id: docId });
  };

  const handleDragStart = (event: Event): void => {
    event.preventDefault();
    trackViolation("drag", { doc_id: docId });
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "PrintScreen") {
      event.preventDefault();
      trackViolation("screenshot", {
        doc_id: docId,
        shortcut: "PrintScreen",
      });
      return;
    }

    // F12 and Ctrl+Shift+I/J/C cannot be blocked reliably, and blocking
    // F12 breaks legitimate keyboard use. Record them as devtools
    // violations without intercepting the key.
    if (event.key === "F12") {
      trackViolation("devtools", {
        doc_id: docId,
        shortcut: "F12",
      });
      return;
    }

    if (!event.ctrlKey && !event.metaKey) return;

    const key = event.key.toLowerCase();
    const shortcutPrefix = event.metaKey ? "cmd" : "ctrl";

    if (key === "p") {
      event.preventDefault();
      trackViolation("print", {
        doc_id: docId,
        shortcut: `${shortcutPrefix}+p`,
      });
      return;
    }

    if (key === "s") {
      event.preventDefault();
      if (event.shiftKey) {
        trackViolation("screenshot", {
          doc_id: docId,
          shortcut: `${shortcutPrefix}+shift+s`,
        });
      } else {
        trackViolation("save", {
          doc_id: docId,
          shortcut: `${shortcutPrefix}+s`,
        });
      }
      return;
    }

    if (
      event.shiftKey &&
      (key === "i" || key === "j" || key === "c")
    ) {
      trackViolation("devtools", {
        doc_id: docId,
        shortcut: `${shortcutPrefix}+shift+${key}`,
      });
    }
  };

  const handleBeforePrint = (): void => {
    trackViolation("print", {
      doc_id: docId,
      via: "beforeprint",
    });
  };

  const handleResize = (): void => {
    checkDevtools();
  };

  try {
    element.addEventListener("contextmenu", handleContextMenu);
  } catch {
    // Continue installing the remaining guards.
  }
  try {
    element.addEventListener("copy", handleCopy);
  } catch {
    // Continue installing the remaining guards.
  }
  try {
    element.addEventListener("cut", handleCut);
  } catch {
    // Continue installing the remaining guards.
  }
  try {
    element.addEventListener("dragstart", handleDragStart);
  } catch {
    // Continue installing the remaining guards.
  }

  try {
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", handleKeyDown, true);
      window.addEventListener("beforeprint", handleBeforePrint);
      window.addEventListener("resize", handleResize);
    }
  } catch {
    // Element-level guards are still active.
  }

  checkDevtools();

  try {
    if (typeof setInterval === "function") {
      devtoolsInterval = setInterval(checkDevtools, 4000);
    }
  } catch {
    devtoolsInterval = null;
  }

  return () => {
    if (cleaned) return;
    cleaned = true;

    try {
      element.removeEventListener("contextmenu", handleContextMenu);
    } catch {
      // Nothing useful remains to clean up.
    }
    try {
      element.removeEventListener("copy", handleCopy);
    } catch {
      // Nothing useful remains to clean up.
    }
    try {
      element.removeEventListener("cut", handleCut);
    } catch {
      // Nothing useful remains to clean up.
    }
    try {
      element.removeEventListener("dragstart", handleDragStart);
    } catch {
      // Nothing useful remains to clean up.
    }

    try {
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", handleKeyDown, true);
        window.removeEventListener("beforeprint", handleBeforePrint);
        window.removeEventListener("resize", handleResize);
      }
    } catch {
      // Nothing useful remains to clean up.
    }

    if (devtoolsInterval !== null) {
      clearInterval(devtoolsInterval);
      devtoolsInterval = null;
    }
  };
}
