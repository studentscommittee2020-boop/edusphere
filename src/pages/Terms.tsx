import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  AlertTriangle,
  Eye,
  FileText,
  GraduationCap,
  Loader2,
  LogOut,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { getSafeErrorMessage } from "@/lib/errors";
import { acceptTerms } from "@/services/portalApi";

const FALLBACK_ACCEPT_ERROR =
  "We could not save your acceptance. Please try again.";
const FOCUS_VISIBLE_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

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

function resolveTermsDestination(state: unknown): string {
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

  if (next === "/library" || next.startsWith("/library?") || next.startsWith("/library#") || next.startsWith("/library/")) {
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

function TermsLoader() {
  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 text-foreground">
      <div
        className="flex min-w-0 flex-col items-center gap-4"
        role="status"
        aria-live="polite"
      >
        <Loader2
          className="h-8 w-8 animate-spin text-primary motion-reduce:animate-none"
          aria-hidden="true"
        />
        <p className="text-base text-muted-foreground">
          Checking your session…
        </p>
      </div>
    </main>
  );
}

export default function Terms() {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    role,
    termsVersion,
    termsAccepted,
    isTermsLoading,
    termsError,
    refreshTerms,
    signOut,
  } = useAuth();

  const [agreed, setAgreed] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const signingOutRef = useRef(false);
  const refreshAttemptedRef = useRef(false);

  const destination = resolveTermsDestination(location.state);
  const trimmedTermsVersion =
    typeof termsVersion === "string" ? termsVersion.trim() : "";
  const safeTermsVersion = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(
    trimmedTermsVersion,
  )
    ? trimmedTermsVersion
    : null;

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      // A restored page must never arrive with the previous person's
      // checkbox already ticked on a shared phone.
      setAgreed(false);
      setSubmitError(null);
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  // Defensive: App.tsx already redirects staff away from /terms, but never
  // depend on a single layer staying mounted in the expected order.
  useEffect(() => {
    if (role === "council" || role === "owner") {
      navigate("/council", { replace: true });
    }
  }, [navigate, role]);

  useEffect(() => {
    if (role === "student" && termsAccepted === true) {
      navigate(resolveTermsDestination(location.state), { replace: true });
    }
  }, [location.state, navigate, role, termsAccepted]);

  // AuthContext normally loads the terms status while resolving the student
  // session. If that left the status merely unknown (no result, no error),
  // make exactly one recovery attempt from here instead of stranding the
  // student on a disabled form.
  useEffect(() => {
    if (
      role === "student" &&
      termsAccepted === null &&
      !isTermsLoading &&
      termsError === null &&
      !refreshAttemptedRef.current
    ) {
      refreshAttemptedRef.current = true;
      void refreshTerms();
    }
  }, [isTermsLoading, refreshTerms, role, termsAccepted, termsError]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current || !agreed || termsAccepted !== false) {
      return;
    }

    const version = safeTermsVersion ?? "v1";

    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);

    try {
      await acceptTerms(version);
      // The RPC succeeded, so acceptance is a server-side fact even if the
      // status refresh that follows hits a transient network error. Refresh
      // best-effort, then continue to the page the student wanted; the
      // App.tsx terms guard (and the get-document edge function) remain
      // the enforcement layers if anything is still inconsistent.
      try {
        await refreshTerms();
      } catch {
        // refreshTerms records its own error state; navigation still applies.
      }
      navigate(destination, { replace: true });
    } catch (error) {
      const message = getSafeErrorMessage(error);
      setSubmitError(message || FALLBACK_ACCEPT_ERROR);
      window.setTimeout(() => {
        document.getElementById("terms-submit-error")?.focus();
      }, 0);
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSignOut = (): void => {
    if (signingOutRef.current) return;
    signingOutRef.current = true;
    void signOut()
      .catch(() => undefined)
      .finally(() => {
        navigate("/login", { replace: true });
      });
  };

  const handleRetryStatus = (): void => {
    if (isTermsLoading) return;
    void refreshTerms();
  };

  if (role === null || (isTermsLoading && termsAccepted === null)) {
    return <TermsLoader />;
  }

  if (role !== "student") {
    return <TermsLoader />;
  }

  const statusUnknown = termsAccepted === null;
  const canSubmit = agreed && !isSubmitting && termsAccepted === false;

  return (
    <main className="relative min-h-[100dvh] overflow-x-clip bg-background text-foreground">
      <div
        className="relative z-10 mx-auto flex min-h-[100dvh] w-full min-w-0 max-w-2xl flex-col justify-center px-4 py-8 sm:px-6 sm:py-12"
        style={{
          paddingTop: "max(1.5rem, env(safe-area-inset-top))",
          paddingBottom: "max(1.5rem, env(safe-area-inset-bottom))",
          paddingLeft: "max(1rem, env(safe-area-inset-left))",
          paddingRight: "max(1rem, env(safe-area-inset-right))",
        }}
      >
        <section
          aria-labelledby="terms-title"
          className="surface-raised w-full max-w-full min-w-0 overflow-hidden"
        >
          <div className="min-w-0 max-w-full p-4 sm:p-8">
            <div className="min-w-0 text-center">
              <div
                aria-hidden="true"
                className="mx-auto flex h-14 w-14 items-center justify-center rounded-lg bg-primary text-primary-foreground"
              >
                <GraduationCap className="h-6 w-6" strokeWidth={1.5} />
              </div>
              <p className="eyebrow mt-5 max-w-full justify-center text-sm">
                Before you open documents
              </p>
              <h1
                id="terms-title"
                className="mt-3 break-words text-3xl font-medium text-foreground sm:text-4xl"
              >
                Terms of use
              </h1>
              <p className="mx-auto mt-3 max-w-xl break-words text-base leading-6 text-muted-foreground">
                Please read these rules once. You only need to accept them
                when they change.
              </p>
            </div>

            <div className="mt-6 space-y-5">
              <ul className="space-y-4 text-start">
                <li className="flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card px-4 py-3">
                  <ShieldCheck
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                    <strong className="font-medium">Your access is personal.</strong>{" "}
                    Do not share your email, password or access code, or your
                    signed-in session, with anyone.
                  </p>
                </li>

                <li className="flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card px-4 py-3">
                  <FileText
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                    <strong className="font-medium">
                      For your own study only.
                    </strong>{" "}
                    Do not copy, download, print, share, forward, redistribute
                    or upload portal documents anywhere else.
                  </p>
                </li>

                <li className="flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card px-4 py-3">
                  <Eye
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                    <strong className="font-medium">Every copy is traceable.</strong>{" "}
                    Each document you open is stamped with your name and email
                    and a view reference, so a leaked copy can be traced back
                    to the account that opened it.
                  </p>
                </li>

                <li className="flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card px-4 py-3">
                  <Smartphone
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                    <strong className="font-medium">Your activity is logged.</strong>{" "}
                    Your devices, sign-ins, pages and documents opened, time
                    spent, errors and protection violations are recorded to
                    prevent abuse and fix bugs. These records are kept for
                    180 days and are seen only by the portal administrators.
                  </p>
                </li>

                <li className="flex min-w-0 items-start gap-3 rounded-lg border border-border bg-card px-4 py-3">
                  <AlertTriangle
                    className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <p className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                    <strong className="font-medium">If the rules are broken.</strong>{" "}
                    The portal team may warn you, suspend your access, or
                    revoke it permanently.
                  </p>
                </li>
              </ul>

              <p className="break-words text-base leading-6 text-muted-foreground">
                Read the{" "}
                <Link
                  to="/privacy"
                  className={`inline-flex min-h-11 touch-manipulation items-center justify-center rounded-sm px-1 font-medium text-foreground underline decoration-muted-foreground/60 underline-offset-4 transition-colors hover:text-primary ${FOCUS_VISIBLE_CLASS}`}
                >
                  Privacy policy
                </Link>{" "}
                for what is collected and why.
              </p>
            </div>

            {statusUnknown && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-6 flex min-w-0 items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-start text-destructive"
              >
                <AlertTriangle
                  className="mt-0.5 h-[18px] w-[18px] shrink-0"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="break-words text-base leading-6">
                    {termsError ??
                      "We could not check the terms status. Please try again."}
                  </p>
                  <button
                    type="button"
                    onClick={handleRetryStatus}
                    disabled={isTermsLoading}
                    className={`mt-3 inline-flex min-h-11 touch-manipulation items-center justify-center rounded-sm bg-primary px-5 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 ${FOCUS_VISIBLE_CLASS} disabled:cursor-not-allowed disabled:opacity-60`}
                  >
                    Try again
                  </button>
                </div>
              </div>
            )}

            {submitError && (
              <div
                id="terms-submit-error"
                tabIndex={-1}
                role="alert"
                aria-live="polite"
                className={`mt-6 flex min-w-0 scroll-mt-6 items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-start text-destructive ${FOCUS_VISIBLE_CLASS}`}
              >
                <AlertTriangle
                  className="mt-0.5 h-[18px] w-[18px] shrink-0"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <p className="min-w-0 flex-1 break-words text-base leading-6">
                  {submitError}
                </p>
              </div>
            )}

            <form
              noValidate
              onSubmit={handleSubmit}
              className="mt-6 min-w-0 border-t border-border pt-6 text-start"
            >
              <label
                htmlFor="terms-agree"
                className="flex min-h-11 min-w-0 cursor-pointer touch-manipulation items-start gap-3 rounded-lg px-2 py-3"
              >
                <input
                  id="terms-agree"
                  name="terms_agreement"
                  type="checkbox"
                  checked={agreed}
                  disabled={isSubmitting || termsAccepted !== false}
                  onChange={(event) => {
                    setAgreed(event.target.checked);
                    setSubmitError(null);
                  }}
                  aria-describedby="terms-agree-hint"
                  className="mt-0.5 h-6 w-6 shrink-0 accent-primary"
                />
                <span className="min-w-0 flex-1 break-words text-base leading-6 text-foreground">
                  I have read and agree to these terms of use.
                  {safeTermsVersion ? ` (Version ${safeTermsVersion})` : ""}
                </span>
              </label>
              <p
                id="terms-agree-hint"
                className="mt-1 break-words ps-11 text-base leading-6 text-muted-foreground"
              >
                Tick the box, then choose I agree. You will only be asked
                again if the terms change.
              </p>

              <Button
                type="submit"
                disabled={!canSubmit}
                aria-busy={isSubmitting}
                className="mt-5 h-12 min-h-12 w-full touch-manipulation rounded-sm text-base"
              >
                {isSubmitting ? (
                  <>
                    <Loader2
                      className="me-2 h-5 w-5 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                    <span>Saving…</span>
                  </>
                ) : (
                  "I agree"
                )}
              </Button>
            </form>

            <div className="mt-5 border-t border-border pt-5 text-center">
              <button
                type="button"
                onClick={handleSignOut}
                disabled={isSubmitting}
                className={`inline-flex min-h-11 touch-manipulation items-center justify-center gap-2 rounded-sm px-3 text-base font-medium text-foreground transition-colors hover:text-primary ${FOCUS_VISIBLE_CLASS} disabled:cursor-not-allowed disabled:opacity-60`}
              >
                <LogOut className="h-[18px] w-[18px] shrink-0" strokeWidth={1.5} aria-hidden="true" />
                Sign out instead
              </button>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
