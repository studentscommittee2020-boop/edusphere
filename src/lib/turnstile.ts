const TURNSTILE_SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js";
const TURNSTILE_LOAD_TIMEOUT_MS = 15000;
const TURNSTILE_POLL_MS = 100;

interface TurnstileRenderOptions {
  sitekey: string;
  callback: (token: string) => void;
  "expired-callback"?: () => void;
  "error-callback"?: () => void;
  theme?: string;
  size?: string;
}

interface TurnstileApi {
  render: (container: HTMLElement, options: TurnstileRenderOptions) => string;
  reset: (widgetId?: string) => void;
  remove?: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi | undefined;
  }
}

interface ActiveWidget {
  widgetId: string;
  siteKey: string;
  onToken: (token: string) => void;
}

const activeWidgets = new WeakMap<HTMLElement, ActiveWidget>();

let loadPromise: Promise<void> | null = null;
let activeWidgetId: string | null = null;
let activeContainer: HTMLElement | null = null;
let widgetCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getTurnstileApi(): TurnstileApi | null {
  try {
    if (typeof window === "undefined") return null;
    const candidate: unknown = window.turnstile;
    if (!isRecord(candidate)) return null;
    if (typeof candidate.render !== "function") return null;
    if (typeof candidate.reset !== "function") return null;
    return candidate as unknown as TurnstileApi;
  } catch {
    return null;
  }
}

function callTokenHandler(
  handler: (token: string) => void,
  token: string,
): void {
  try {
    handler(token);
  } catch {
    // A widget callback must never break the third-party script or the page.
  }
}

function removeActiveWidget(container: HTMLElement, api: TurnstileApi): void {
  const active = activeWidgets.get(container);
  if (!active) return;

  activeWidgets.delete(container);
  if (activeWidgetId === active.widgetId) {
    activeWidgetId = null;
    activeContainer = null;
  }

  try {
    api.remove?.(active.widgetId);
  } catch {
    // Removing an already-detached widget is best-effort.
  }
}

function waitForTurnstile(
  script: HTMLScriptElement,
  appendScript: boolean,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTimers = (): void => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
    };

    const cleanupListeners = (): void => {
      try {
        script.removeEventListener("load", handleLoad);
      } catch {
        // The load promise has already settled.
      }
      try {
        script.removeEventListener("error", handleError);
      } catch {
        // The load promise has already settled.
      }
    };

    const finishSuccess = (): void => {
      if (settled || !getTurnstileApi()) return;
      settled = true;
      try {
        script.dataset.turnstileLoaded = "true";
      } catch {
        // Dataset marking is an optimisation for retry detection only.
      }
      cleanupTimers();
      cleanupListeners();
      if (loadPromise !== null) {
        loadPromise = null;
      }
      resolve();
    };

    const finishFailure = (): void => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      cleanupListeners();
      if (loadPromise !== null) {
        loadPromise = null;
      }
      try {
        script.remove();
      } catch {
        // A later call will reuse or retry the script element best-effort.
      }
      reject(new Error("Turnstile failed to load"));
    };

    const handleLoad = (): void => {
      try {
        script.dataset.turnstileLoaded = "true";
      } catch {
        // Polling below still detects the API when it becomes available.
      }
      finishSuccess();
    };

    const handleError = (): void => {
      finishFailure();
    };

    try {
      script.addEventListener("load", handleLoad);
      script.addEventListener("error", handleError);
    } catch {
      finishFailure();
      return;
    }

    if (appendScript) {
      try {
        const host: HTMLElement | null = document.head ?? document.body;
        if (!host) {
          finishFailure();
          return;
    }
        host.appendChild(script);
      } catch {
        finishFailure();
        return;
      }
    }

    // Some browsers and test doubles expose window.turnstile immediately
    // after the script element fires (or without firing load at all).
    // Polling makes normal rendering resilient without busy-waiting.
    pollTimer = setInterval(() => {
      finishSuccess();
    }, TURNSTILE_POLL_MS);
    finishSuccess();

    timeoutTimer = setTimeout(() => {
      finishFailure();
    }, TURNSTILE_LOAD_TIMEOUT_MS);
  });
}

/**
 * Loads the Cloudflare Turnstile script lazily. Concurrent calls share one
 * promise, a ready API resolves immediately, and a failed load removes the
 * script element so a subsequent call can retry cleanly.
 */
export function loadTurnstile(): Promise<void> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.reject(new Error("Turnstile is unavailable."));
  }

  if (getTurnstileApi()) {
    return Promise.resolve();
  }

  if (loadPromise) {
    return loadPromise;
  }

  let existing: Element | null = null;
  try {
    existing = document.querySelector(
      `script[src="${TURNSTILE_SCRIPT_URL}"]`,
    );
  } catch {
    existing = null;
  }

  if (existing instanceof HTMLScriptElement) {
    let alreadyLoaded = false;
    try {
      alreadyLoaded = existing.dataset.turnstileLoaded === "true";
    } catch {
      alreadyLoaded = false;
    }

    if (alreadyLoaded) {
      // The script previously reported load but the API is absent. Remove
      // the stale element rather than waiting forever on events that have
      // already fired.
      try {
        existing.remove();
      } catch {
        // Fall through and create a fresh element below.
      }
    } else {
      loadPromise = waitForTurnstile(existing, false);
      return loadPromise;
    }
  }

  const script = document.createElement("script");
  script.src = TURNSTILE_SCRIPT_URL;
  script.async = true;
  try {
    script.dataset.turnstileLoader = "edusphere";
  } catch {
    // The loader marker is diagnostic only.
  }

  loadPromise = waitForTurnstile(script, true);
  return loadPromise;
}

/**
 * Renders (or reuses) the Turnstile widget in a container and resolves with
 * its widget id. The callback receives a non-empty token on success and an
 * empty string when the widget expires or errors, so callers can simply
 * clear any stored token. Re-rendering the same container with the same site
 * key updates the callback and resets the widget; a container cleared by the
 * caller is treated as stale and rendered afresh.
 */
export async function renderTurnstile(
  container: HTMLElement,
  siteKey: string,
  onToken: (token: string) => void,
): Promise<string> {
  if (!container) {
    throw new Error("Turnstile container is unavailable.");
  }

  const cleanSiteKey = typeof siteKey === "string" ? siteKey.trim() : "";
  if (!cleanSiteKey) {
    throw new Error("Turnstile site key is required.");
  }
  if (typeof onToken !== "function") {
    throw new Error("Turnstile token callback is required.");
  }

  await loadTurnstile();

  const api = getTurnstileApi();
  if (!api) {
    throw new Error("Turnstile is unavailable.");
  }

  const existing = activeWidgets.get(container);
  if (existing) {
    if (existing.siteKey === cleanSiteKey) {
      existing.onToken = onToken;
      const hasRenderedContent = container.childElementCount > 0;
      if (hasRenderedContent) {
        try {
          api.reset(existing.widgetId);
        } catch {
          // The stored widget id remains usable for the caller.
        }
        activeWidgetId = existing.widgetId;
        activeContainer = container;
        return existing.widgetId;
      }
    }
    removeActiveWidget(container, api);
    try {
      container.replaceChildren();
    } catch {
      // Rendering into the container below is still attempted.
    }
  }

  const rendered: unknown = api.render(container, {
    sitekey: cleanSiteKey,
    callback: (token: string) => {
      const current = activeWidgets.get(container);
      if (current) {
        callTokenHandler(current.onToken, token);
      }
    },
    "expired-callback": () => {
      const current = activeWidgets.get(container);
      if (current) {
        callTokenHandler(current.onToken, "");
      }
    },
    "error-callback": () => {
      const current = activeWidgets.get(container);
      if (current) {
        callTokenHandler(current.onToken, "");
      }
    },
    theme: "auto",
    size: "flexible",
  });

  const widgetId =
    typeof rendered === "string" && rendered.trim()
      ? rendered
      : typeof rendered === "number" && Number.isFinite(rendered)
        ? String(rendered)
        : `edusphere-turnstile-${(widgetCounter += 1)}`;

  activeWidgets.set(container, {
    widgetId,
    siteKey: cleanSiteKey,
    onToken,
  });
  activeWidgetId = widgetId;
  activeContainer = container;
  return widgetId;
}

/**
 * Resets the active widget (or the widget identified by `widgetId`) so a
 * fresh token is issued. Turnstile tokens are single-use, so callers should
 * reset after every sign-in attempt, successful or not.
 */
export function resetTurnstile(widgetId?: string): void {
  const api = getTurnstileApi();
  if (!api) return;

  const requestedId =
    typeof widgetId === "string" && widgetId.trim() ? widgetId : null;
  const containerWidgetId = activeContainer
    ? activeWidgets.get(activeContainer)?.widgetId
    : undefined;
  const targetId = requestedId ?? containerWidgetId ?? activeWidgetId;

  try {
    if (targetId) {
      api.reset(targetId);
    } else {
      api.reset();
    }
  } catch {
    try {
      api.reset();
    } catch {
      // Resetting an unavailable widget must never break the caller.
    }
  }
}
