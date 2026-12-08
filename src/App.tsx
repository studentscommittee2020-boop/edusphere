import {
  Component,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AlertTriangle, X } from "lucide-react";
import { Toaster } from "sonner";
import CookieBanner from "./components/CookieBanner";
import Layout from "./components/Layout";
import { useAuth } from "./contexts/AuthContext";
import { initTracker, trackPage } from "./lib/tracker";

// Install global error/rejection capture as early as this module loads.
// Child effects run before parent effects in React, so waiting for an
// effect in App left the login and library mounts unobserved for their
// first render. initTracker is idempotent and a no-op without window.
try {
  initTracker();
} catch {
  // Tracking must never prevent the app from booting.
}

const Login = lazy(() => import("./pages/Login"));
const Terms = lazy(() => import("./pages/Terms"));
const Library = lazy(() => import("./pages/Library"));
const DocumentViewer = lazy(() => import("./pages/DocumentViewer"));
const Council = lazy(() => import("./pages/Council"));
const Privacy = lazy(() => import("./pages/Privacy"));
const NotFound = lazy(() => import("./pages/NotFound"));

const DEVICE_WARNING_STORAGE_KEY = "es_device_warning";
const DEVICE_WARNING_GENERIC =
  "You have used more than 3 devices in 30 days. Sharing your access can get it suspended.";
const DEVICE_WARNING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function PageLoader() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-[100dvh] items-center justify-center bg-background"
    >
      <div
        aria-hidden="true"
        className="h-10 w-10 rounded-full border-2 border-primary border-t-transparent animate-spin"
      />
      <span className="sr-only">Loading…</span>
    </div>
  );
}

interface RouteErrorBoundaryProps {
  children: ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
}

/**
 * A failed lazy-chunk load (stale cached index after a redeploy, or a
 * dropped connection on mobile data) otherwise throws out of Suspense and
 * blanks the whole SPA with no way forward. Offer a reload instead.
 */
class RouteErrorBoundary extends Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  state: RouteErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <main
          role="alert"
          className="flex min-h-[100dvh] items-center justify-center bg-background px-4 text-foreground"
        >
          <div className="w-full max-w-md text-center">
            <h1 className="text-xl font-semibold">This page could not be loaded</h1>
            <p className="mt-3 text-sm leading-6 text-muted-foreground">
              The connection was interrupted, or a new version of the portal
              was just deployed. Reloading usually fixes this.
            </p>
            <button
              type="button"
              onClick={() => {
                window.location.reload();
              }}
              className="mt-6 inline-flex min-h-11 touch-manipulation items-center justify-center rounded-xl bg-primary px-5 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              Reload
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

function RoutePageTracker() {
  const location = useLocation();

  useEffect(() => {
    trackPage(location.pathname);
  }, [location.pathname]);

  return null;
}

function canonicalDeviceWarning(count: number): string {
  return `You have used ${count} devices in 30 days. Sharing your access can get it suspended.`;
}

function deviceCountFromUnknown(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const count = Math.trunc(value);
  return count >= 4 && count <= 99 ? count : null;
}

function parseStoredDeviceWarning(raw: string | null): string | null {
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim()) as unknown;
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.warning !== "device_limit") return null;

  const count = deviceCountFromUnknown(record.devices_30d);
  if (count === null) return null;

  const atValue: unknown = record.at;
  if (typeof atValue !== "string") return null;
  const atTime = Date.parse(atValue);
  if (!Number.isFinite(atTime)) return null;
  const age = Date.now() - atTime;
  if (age < 0 || age > DEVICE_WARNING_MAX_AGE_MS) return null;

  // Rebuild the text from the count instead of trusting the stored
  // message: anything written by another script or a previous person
  // on this shared device cannot choose the words the next student sees.
  return canonicalDeviceWarning(count);
}

function readNavigationDeviceWarning(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const message: unknown = (state as Record<string, unknown>).deviceWarning;
  if (typeof message !== "string" || !message.trim()) return null;
  const text = message.trim();
  if (text === DEVICE_WARNING_GENERIC) return DEVICE_WARNING_GENERIC;

  const match =
    /^You have used (\d+) devices in 30 days\. Sharing your access can get it suspended\.$/.exec(
      text,
    );
  if (!match) return null;
  const count = deviceCountFromUnknown(Number(match[1]));
  return count === null ? null : canonicalDeviceWarning(count);
}

/**
 * Dismissible banner for the v4 soft device allowance. The login page
 * stores the warning under `es_device_warning` (and in navigation state)
 * whenever sign-in succeeds with `warning === 'device_limit'`; this banner
 * is the single place that surfaces it on the destination page, survives a
 * reload within the tab session, and clears the stored value on dismiss.
 */
function DeviceWarningBanner() {
  const location = useLocation();
  const [message, setMessage] = useState<string | null>(null);
  const dismissedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (location.pathname === "/login") {
      // The warning belongs to the account that just signed in. On the
      // login page (signed out, expired, or sent back after sign-out)
      // it must never be shown to — or kept for — the next person.
      try {
        window.sessionStorage.removeItem(DEVICE_WARNING_STORAGE_KEY);
      } catch {
        // Storage may be unavailable; the render guard below still hides it.
      }
      setMessage(null);
      return;
    }

    let stored: string | null = null;
    try {
      stored = window.sessionStorage.getItem(DEVICE_WARNING_STORAGE_KEY);
    } catch {
      stored = null;
    }

    const nextMessage =
      parseStoredDeviceWarning(stored) ??
      readNavigationDeviceWarning(location.state);

    if (!nextMessage) {
      setMessage(null);
      return;
    }

    const dismissalKey = `${location.key}|${nextMessage}`;
    setMessage(dismissedKeyRef.current === dismissalKey ? null : nextMessage);
  }, [location.key, location.pathname, location.state]);

  if (!message || location.pathname === "/login") return null;

  const handleDismiss = (): void => {
    dismissedKeyRef.current = `${location.key}|${message}`;
    try {
      window.sessionStorage.removeItem(DEVICE_WARNING_STORAGE_KEY);
    } catch {
      // Storage may be unavailable; the in-memory dismissal still applies
      // to this navigation entry.
    }
    setMessage(null);
  };

  return (
    <div className="relative z-40 border-b border-primary/30 bg-card text-foreground">
      <div className="mx-auto flex w-full max-w-full min-w-0 max-w-6xl items-start gap-3 px-4 py-3">
        <AlertTriangle
          className="mt-0.5 h-5 w-5 shrink-0 text-primary"
          aria-hidden="true"
        />
        <p
          role="status"
          aria-live="polite"
          className="min-w-0 flex-1 break-words text-base leading-6"
        >
          {message}
        </p>
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss device warning"
          className="inline-flex min-h-11 min-w-11 shrink-0 touch-manipulation items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, role, isLoading } = useAuth();
  const location = useLocation();

  if (isLoading) return <PageLoader />;
  if (!user || !role) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ next: `${location.pathname}${location.search}` }}
      />
    );
  }
  return <>{children}</>;
}

function RequireStaff({ children }: { children: ReactNode }) {
  const { role, isStaff, isLoading } = useAuth();

  if (isLoading) return <PageLoader />;
  if (!isStaff) {
    return <Navigate to={role ? "/library" : "/login"} replace />;
  }
  return <>{children}</>;
}

function hasUnsafeTermsPath(value: string): boolean {
  if (/[\u0000-\u0020\u007f\\]/.test(value)) return true;

  const pathPart = value.split(/[?#]/)[0] ?? "";
  const lowerPath = pathPart.toLowerCase();
  if (
    lowerPath.includes("%2f") ||
    lowerPath.includes("%5c") ||
    lowerPath.includes("%00")
  ) {
    return true;
  }

  return pathPart.split("/").some((segment) => {
    if (segment.length === 0) return false;
    try {
      const decoded = decodeURIComponent(segment);
      return decoded === "." || decoded === "..";
    } catch {
      return true;
    }
  });
}

function resolveTermsNext(state: unknown): string {
  if (typeof state !== "object" || state === null || !("next" in state)) {
    return "/library";
  }

  const next = (state as { next?: unknown }).next;
  if (
    typeof next !== "string" ||
    next.length === 0 ||
    next.length > 2048 ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.startsWith("/\\") ||
    hasUnsafeTermsPath(next)
  ) {
    return "/library";
  }

  if (
    next === "/library" ||
    next.startsWith("/library?") ||
    next.startsWith("/library#") ||
    next.startsWith("/library/")
  ) {
    return next;
  }

  if (next.startsWith("/doc/")) {
    const documentId = next.slice("/doc/".length).split(/[/?#]/)[0];
    if (
      documentId &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(documentId)
    ) {
      return next;
    }
  }

  return "/library";
}

/**
 * Student terms gate for /library and /doc/:id. Staff are exempt. The
 * signed-in student's terms status comes from AuthContext, which resolves
 * it with getTermsStatus() on sign-in; while that lookup is in flight the
 * loader shows, a verified "not accepted" redirects to /terms preserving
 * the wanted destination, and an unknown status fails closed behind a
 * retry panel rather than silently opening protected content. The
 * get-document edge function enforces the same rule server-side.
 */
function RequireTermsAccepted({ children }: { children: ReactNode }) {
  const {
    isStudent,
    termsAccepted,
    isTermsLoading,
    termsError,
    refreshTerms,
    signOut,
  } = useAuth();
  const location = useLocation();
  const retryingRef = useRef(false);
  const [isRetrying, setIsRetrying] = useState(false);

  if (!isStudent) {
    return <>{children}</>;
  }

  if (isTermsLoading && termsAccepted === null) {
    return <PageLoader />;
  }

  if (termsAccepted === null) {
    const handleRetry = (): void => {
      if (retryingRef.current) return;
      retryingRef.current = true;
      setIsRetrying(true);
      void refreshTerms().finally(() => {
        retryingRef.current = false;
        setIsRetrying(false);
      });
    };

    const handleSignOut = (): void => {
      void signOut().catch(() => undefined);
    };

    return (
      <section
        role="alert"
        aria-live="polite"
        className="mx-auto w-full max-w-full min-w-0 max-w-md rounded-xl border border-destructive/30 bg-card px-4 py-5 text-foreground"
      >
        <h1 className="break-words text-xl font-semibold">
          We could not check the terms status
        </h1>
        <p className="mt-2 break-words text-base leading-6 text-muted-foreground">
          {termsError ??
            "We could not check the terms status. Please try again."}
        </p>
        <div className="mt-4 flex min-w-0 flex-col gap-3 sm:flex-row">
          <button
            type="button"
            onClick={handleRetry}
            disabled={isRetrying || isTermsLoading}
            className="inline-flex min-h-11 touch-manipulation items-center justify-center rounded-xl bg-primary px-5 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-60"
          >
            Try again
          </button>
          <button
            type="button"
            onClick={handleSignOut}
            className="inline-flex min-h-11 touch-manipulation items-center justify-center rounded-xl border border-border px-5 text-base font-medium text-foreground transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            Sign out
          </button>
        </div>
      </section>
    );
  }

  if (!termsAccepted) {
    return (
      <Navigate
        to="/terms"
        replace
        state={{ next: `${location.pathname}${location.search}` }}
      />
    );
  }

  return <>{children}</>;
}

/**
 * Route shell for /terms itself. Students who have not accepted (or whose
 * status could not be loaded, which the Terms page handles with a retry)
 * see the terms; accepted students are sent on to the page they wanted;
 * staff never need this page and go straight to their role home.
 */
function TermsRoute() {
  const { role, isLoading, termsAccepted } = useAuth();
  const location = useLocation();

  if (isLoading) return <PageLoader />;

  if (!role) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ next: `${location.pathname}${location.search}` }}
      />
    );
  }

  if (role !== "student") {
    return <Navigate to={homePathForRole(role)} replace />;
  }

  if (termsAccepted === true) {
    return <Navigate to={resolveTermsNext(location.state)} replace />;
  }

  return <Terms />;
}

function homePathForRole(role: ReturnType<typeof useAuth>["role"]): string {
  if (role === "council" || role === "owner") return "/council";
  if (role === "student") return "/library";
  return "/login";
}

function RootRedirect() {
  const { role, isLoading } = useAuth();
  if (isLoading) return <PageLoader />;
  return <Navigate to={homePathForRole(role)} replace />;
}

function LoginRoute() {
  const { isLoading } = useAuth();
  if (isLoading) return <PageLoader />;
  // Render the login page even when a role resolves while it is mounted.
  // The login page is the single owner of the "already signed in" redirect
  // (validated `next` deep link, else the role home) — redirecting here as
  // well raced with it and nondeterministically dropped the deep link.
  return <Login />;
}

export default function App() {
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = "dark";
    document.documentElement.style.colorScheme = "dark";
  }, []);

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      // The browser restored this document from the back/forward cache.
      // Its DOM may still paint the previous signed-in person's library,
      // greeting or document list before any guard code runs again, so
      // force a fresh document load (which revalidates the session
      // cookie and re-runs every guard) instead of trusting the frozen
      // page. Same-document history moves do not set `persisted`.
      window.location.reload();
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  return (
    <BrowserRouter>
      <RoutePageTracker />
      <DeviceWarningBanner />
      <Toaster
        position="top-right"
        richColors
        closeButton
        visibleToasts={5}
        duration={7000}
        toastOptions={{ className: "edusphere-toast" }}
      />
      <RouteErrorBoundary>
        <Suspense fallback={<PageLoader />}>
          <Routes>
            <Route path="/login" element={<LoginRoute />} />
            <Route
              path="/terms"
              element={
                <RequireAuth>
                  <TermsRoute />
                </RequireAuth>
              }
            />

            <Route
              element={
                <RequireAuth>
                  <Layout />
                </RequireAuth>
              }
            >
              <Route
                path="/library"
                element={
                  <RequireTermsAccepted>
                    <Library />
                  </RequireTermsAccepted>
                }
              />
              <Route
                path="/doc/:id"
                element={
                  <RequireTermsAccepted>
                    <DocumentViewer />
                  </RequireTermsAccepted>
                }
              />
              <Route
                path="/council"
                element={
                  <RequireStaff>
                    <Council />
                  </RequireStaff>
                }
              />
            </Route>

            <Route path="/" element={<RootRedirect />} />
            <Route path="/privacy" element={<Privacy />} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </Suspense>
      </RouteErrorBoundary>
      <CookieBanner />
    </BrowserRouter>
  );
}
