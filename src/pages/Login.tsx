import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  AlertCircle,
  Eye,
  EyeOff,
  GraduationCap,
  KeyRound,
  Loader2,
  Mail,
  User,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/contexts/AuthContext";
import { cn } from "@/lib/utils";
import { getSafeErrorMessage } from "@/lib/errors";
import { renderTurnstile, resetTurnstile } from "@/lib/turnstile";
import { signIn } from "@/services/portalApi";
import type { Role, SignInResult } from "@/types/portal";

interface FieldErrors {
  email?: string;
  secret?: string;
  fullName?: string;
}

interface VisibilityToggleProps {
  visible: boolean;
  controlsId: string;
  fieldLabel: string;
  disabled: boolean;
  onToggle: () => void;
}

interface FieldErrorProps {
  id: string;
  message?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FALLBACK_ERROR =
  "We could not sign you in. Check your email, your full name (students only) and your password or access code. If you pasted it, remove any extra spaces.";
const DEVICE_WARNING_STORAGE_KEY = "es_device_warning";
const TURNSTILE_TOKEN_MAX_CHARS = 4096;
const FOCUS_VISIBLE_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function readTurnstileSiteKey(): string {
  try {
    const env: unknown = import.meta.env;
    if (typeof env !== "object" || env === null) return "";
    const value: unknown = (env as Record<string, unknown>)[
      "VITE_TURNSTILE_SITE_KEY"
    ];
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

const TURNSTILE_SITE_KEY = readTurnstileSiteKey();

function deviceWarningMessage(result: SignInResult): string | null {
  if (result.warning !== "device_limit") return null;

  const devices: unknown = result.devices_30d;
  if (typeof devices === "number" && Number.isFinite(devices)) {
    const count = Math.trunc(devices);
    if (count > 0) {
      return `You have used ${count} devices in 30 days. Sharing your access can get it suspended.`;
    }
  }

  return "You have used more than 3 devices in 30 days. Sharing your access can get it suspended.";
}

function storeDeviceWarning(
  message: string,
  result: SignInResult,
): void {
  try {
    if (typeof window === "undefined") return;
    window.sessionStorage.setItem(
      DEVICE_WARNING_STORAGE_KEY,
      JSON.stringify({
        message,
        warning: "device_limit",
        devices_30d:
          typeof result.devices_30d === "number" &&
          Number.isFinite(result.devices_30d)
            ? Math.trunc(result.devices_30d)
            : null,
        at: new Date().toISOString(),
      }),
    );
  } catch {
    // Navigation state carries the same message when storage is blocked.
  }
}

const baseInputClass =
  "h-12 w-full max-w-full min-w-0 touch-manipulation rounded-sm border border-border bg-input ps-11 text-base text-foreground shadow-none transition-colors placeholder:text-muted-foreground/70 focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-60";

function inputClassName(hasError: boolean, hasVisibilityToggle = false): string {
  return cn(
    baseInputClass,
    hasVisibilityToggle ? "pe-14" : "pe-4",
    hasError &&
      "border-destructive focus:border-destructive focus:ring-destructive/30",
  );
}

function homePathForRole(role: Role): string {
  return role === "council" || role === "owner" ? "/council" : "/library";
}

function hasUnsafeNextPath(value: string): boolean {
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

function resolveNextPath(state: unknown, fallback = "/library"): string {
  if (typeof state !== "object" || state === null || !("next" in state)) {
    return fallback;
  }

  const next = (state as { next?: unknown }).next;

  if (
    typeof next !== "string" ||
    next.length === 0 ||
    next.length > 2048 ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.startsWith("/\\") ||
    hasUnsafeNextPath(next) ||
    next === "/login" ||
    next.startsWith("/login?") ||
    next.startsWith("/login#") ||
    next.startsWith("/login/")
  ) {
    return fallback;
  }

  return next;
}

function emailValueError(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return "Enter your email address.";
  if (!EMAIL_PATTERN.test(trimmed)) return "Enter a valid email address.";
  return undefined;
}

function secretValueError(value: string): string | undefined {
  if (!value.trim()) return "Enter your password or access code.";
  return undefined;
}

function fullNameValueError(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length > 80) return "Full name must be 80 characters or fewer.";
  return undefined;
}

function focusFirstField(ids: string[]): void {
  for (const id of ids) {
    const element = document.getElementById(id);
    if (element) {
      element.focus();
      return;
    }
  }
}

function VisibilityToggle({
  visible,
  controlsId,
  fieldLabel,
  disabled,
  onToggle,
}: VisibilityToggleProps) {
  const label = visible ? `Hide ${fieldLabel}` : `Show ${fieldLabel}`;

  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={visible}
      aria-controls={controlsId}
      onClick={onToggle}
      disabled={disabled}
      className={`absolute top-1/2 end-1 inline-flex h-11 w-11 min-h-11 min-w-11 -translate-y-1/2 touch-manipulation items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground ${FOCUS_VISIBLE_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
    >
      {visible ? (
        <EyeOff className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
      ) : (
        <Eye className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
      )}
    </button>
  );
}

function FieldError({ id, message }: FieldErrorProps) {
  if (!message) return null;

  return (
    <p
      id={id}
      aria-live="polite"
      className="mt-2 break-words text-base leading-6 text-destructive"
    >
      {message}
    </p>
  );
}

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const { role, isLoading: authLoading, refresh } = useAuth();

  const [email, setEmail] = useState("");
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [fullName, setFullName] = useState("");

  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileError, setTurnstileError] = useState<string | null>(null);
  const turnstileContainerRef = useRef<HTMLDivElement | null>(null);

  const suppressSignedInRedirectRef = useRef(false);

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return;

    const container = turnstileContainerRef.current;
    if (!container) {
      setTurnstileError(
        "The security check could not be loaded. Check your connection and try again.",
      );
      return;
    }

    let cancelled = false;

    const handleToken = (token: string): void => {
      if (cancelled) return;
      const rawToken = typeof token === "string" ? token : "";
      const cleanToken =
        rawToken.length <= TURNSTILE_TOKEN_MAX_CHARS ? rawToken : "";
      setTurnstileToken(cleanToken);
      if (cleanToken) {
        setTurnstileError(null);
      } else {
        setTurnstileError("Please complete the security check again.");
      }
    };

    setTurnstileToken("");
    void renderTurnstile(container, TURNSTILE_SITE_KEY, handleToken).catch(
      () => {
        if (cancelled) return;
        setTurnstileToken("");
        setTurnstileError(
          "The security check could not be loaded. Check your connection and try again.",
        );
      },
    );

    return () => {
      cancelled = true;
      resetTurnstile();
      try {
        container.replaceChildren();
      } catch {
        // The widget container is going away with the page anyway.
      }
    };
  }, []);

  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted) return;
      // A page restored from the back/forward cache may be serving the
      // next person on a shared phone. Never resurrect the previous
      // person's typed email, name, secret or security-check token.
      setEmail("");
      setSecret("");
      setShowSecret(false);
      setFullName("");
      setServerError(null);
      setFieldErrors({});
      resetTurnstile();
      setTurnstileToken("");
      if (TURNSTILE_SITE_KEY) {
        setTurnstileError("Please complete the security check again.");
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    return () => {
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, []);

  useEffect(() => {
    if (role && !suppressSignedInRedirectRef.current) {
      navigate(resolveNextPath(location.state, homePathForRole(role)), {
        replace: true,
      });
    }
  }, [location.state, navigate, role]);

  const applyFieldError = (
    field: keyof FieldErrors,
    message: string | undefined,
  ) => {
    setFieldErrors((previous) => {
      const nextErrors: FieldErrors = { ...previous };
      nextErrors[field] = message;
      return nextErrors;
    });
  };

  const handleEmailChange = (event: ChangeEvent<HTMLInputElement>) => {
    setEmail(event.target.value);
    setServerError(null);
    if (fieldErrors.email) applyFieldError("email", undefined);
  };

  const handleSecretChange = (event: ChangeEvent<HTMLInputElement>) => {
    setSecret(event.target.value);
    setServerError(null);
    if (fieldErrors.secret) applyFieldError("secret", undefined);
  };

  const handleFullNameChange = (event: ChangeEvent<HTMLInputElement>) => {
    setFullName(event.target.value);
    setServerError(null);
    if (fieldErrors.fullName) applyFieldError("fullName", undefined);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSubmitting) return;

    const errors: FieldErrors = {};
    const emailError = emailValueError(email);
    const secretError = secretValueError(secret);
    const nameError = fullNameValueError(fullName);

    if (emailError) errors.email = emailError;
    if (secretError) errors.secret = secretError;
    if (nameError) errors.fullName = nameError;

    setFieldErrors(errors);

    if (Object.keys(errors).length > 0) {
      setServerError(null);
      focusFirstField(["login-email", "login-secret", "login-full-name"]);
      return;
    }

    // The disabled submit button is the primary enforcement; this guard
    // also covers implicit submission (Enter in an input) and any click
    // that raced a just-expired widget token.
    if (TURNSTILE_SITE_KEY && !turnstileToken) {
      setServerError(null);
      setTurnstileError("Please complete the security check again.");
      turnstileContainerRef.current?.focus();
      return;
    }

    setServerError(null);
    setIsSubmitting(true);

    const trimmedFullName = fullName.trim();

    try {
      const result = await signIn({
        email: email.trim().toLowerCase(),
        secret,
        ...(trimmedFullName ? { full_name: trimmedFullName } : {}),
        ...(turnstileToken ? { turnstile_token: turnstileToken } : {}),
      });
      suppressSignedInRedirectRef.current = true;
      // The session cookie is set, but the auth context only learns who is signed in from
      // GET /api/me. Without this refresh the guarded page saw no role and bounced straight
      // back to the sign-in form (the browser showed a cleared form and no error).
      try { await refresh(); } catch { /* the cookie is set and the role below is authoritative */ }
      setSecret("");
      setShowSecret(false);
      // Turnstile tokens are single-use. Reset on success too, in case the
      // navigation below is interrupted and this form stays mounted.
      resetTurnstile();
      setTurnstileToken("");

      const signedInRole = result.role;
      const warningMessage = deviceWarningMessage(result);
      if (warningMessage) {
        storeDeviceWarning(warningMessage, result);
      }

      navigate(
        resolveNextPath(location.state, homePathForRole(signedInRole)),
        {
          replace: true,
          ...(warningMessage
            ? { state: { deviceWarning: warningMessage } }
            : {}),
        },
      );
    } catch (error) {
      // A presented token may already have been consumed or rejected by
      // the verifier. Force a fresh one rather than letting the user
      // resubmit a dead token in a loop.
      resetTurnstile();
      setTurnstileToken("");
      setShowSecret(false);
      const message = getSafeErrorMessage(error);
      setServerError(message || FALLBACK_ERROR);
      // Move focus to the error summary so keyboard and screen-reader
      // users land on it instead of staying on the submit button.
      window.setTimeout(() => {
        document.getElementById("login-error")?.focus();
      }, 0);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (authLoading || role) {
    // `role` is present only for the brief render before the effect above
    // navigates to the role home (or the validated `next` path) — show the
    // session loader rather than a blank page.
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

  const emailDescribedBy = fieldErrors.email
    ? "login-email-error"
    : undefined;
  const secretDescribedBy = fieldErrors.secret
    ? "login-secret-error"
    : undefined;
  const fullNameDescribedBy = fieldErrors.fullName
    ? "login-full-name-hint login-full-name-error"
    : "login-full-name-hint";
  const turnstileDescribedBy = turnstileError
    ? "login-turnstile-hint login-turnstile-error"
    : "login-turnstile-hint";
  const turnstileMissing = Boolean(TURNSTILE_SITE_KEY) && !turnstileToken;

  return (
    <main className="relative min-h-[100dvh] overflow-x-clip bg-background text-foreground">
      <div
        className="relative z-10 mx-auto flex min-h-[100dvh] w-full min-w-0 max-w-md flex-col justify-center px-4 py-8 sm:px-6 sm:py-12"
        style={{
          paddingTop: "max(1.5rem, env(safe-area-inset-top))",
          paddingBottom: "max(1.5rem, env(safe-area-inset-bottom))",
          paddingLeft: "max(1rem, env(safe-area-inset-left))",
          paddingRight: "max(1rem, env(safe-area-inset-right))",
        }}
      >
        <section
          aria-labelledby="login-brand"
          className="surface-raised w-full max-w-full min-w-0 overflow-hidden motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 duration-200"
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
                Student exam portal
              </p>
              <h1
                id="login-brand"
                className="mt-3 break-words text-3xl font-medium text-foreground sm:text-4xl"
              >
                Sign in
              </h1>
              <p className="mx-auto mt-3 max-w-sm break-words text-base leading-6 text-muted-foreground">
                Enter your email and the access code or password you
                received. Students also enter their full name.
              </p>
            </div>

            {serverError && (
              <div
                id="login-error"
                tabIndex={-1}
                role="alert"
                aria-live="polite"
                className={`mt-6 flex min-w-0 max-w-full scroll-mt-6 items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-start text-destructive ${FOCUS_VISIBLE_CLASS}`}
              >
                <AlertCircle
                  className="mt-0.5 h-[18px] w-[18px] shrink-0"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
                <p className="min-w-0 flex-1 break-words text-base leading-6">
                  {serverError}
                </p>
              </div>
            )}

            <form
              noValidate
              onSubmit={handleSubmit}
              className="mt-5 min-w-0 max-w-full space-y-4 text-start sm:mt-7 sm:space-y-5"
            >
              <div className="min-w-0">
                <label
                  htmlFor="login-email"
                  className="mb-2 block text-base font-medium text-foreground"
                >
                  Email
                </label>
                <div className="relative min-w-0">
                  <Mail
                    className="pointer-events-none absolute top-1/2 start-4 h-[18px] w-[18px] -translate-y-1/2 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <input
                    id="login-email"
                    name="email"
                    type="email"
                    maxLength={254}
                    autoComplete="email"
                    autoCapitalize="none"
                    autoCorrect="off"
                    inputMode="email"
                    enterKeyHint="next"
                    dir="ltr"
                    spellCheck={false}
                    placeholder="you@example.com"
                    value={email}
                    onChange={handleEmailChange}
                    disabled={isSubmitting}
                    required
                    aria-invalid={Boolean(fieldErrors.email)}
                    aria-describedby={emailDescribedBy}
                    className={inputClassName(Boolean(fieldErrors.email))}
                  />
                </div>
                <FieldError id="login-email-error" message={fieldErrors.email} />
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="login-secret"
                  className="mb-2 block text-base font-medium text-foreground"
                >
                  Password or access code
                </label>
                <div className="relative min-w-0">
                  <KeyRound
                    className="pointer-events-none absolute top-1/2 start-4 h-[18px] w-[18px] -translate-y-1/2 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <input
                    id="login-secret"
                    name="password"
                    type={showSecret ? "text" : "password"}
                    maxLength={1024}
                    autoComplete="current-password"
                    autoCapitalize="none"
                    autoCorrect="off"
                    enterKeyHint="next"
                    dir="ltr"
                    spellCheck={false}
                    placeholder="Enter your password or access code"
                    value={secret}
                    onChange={handleSecretChange}
                    disabled={isSubmitting}
                    required
                    aria-invalid={Boolean(fieldErrors.secret)}
                    aria-describedby={secretDescribedBy}
                    className={inputClassName(
                      Boolean(fieldErrors.secret),
                      true,
                    )}
                  />
                  <VisibilityToggle
                    visible={showSecret}
                    controlsId="login-secret"
                    fieldLabel="password or access code"
                    disabled={isSubmitting}
                    onToggle={() => setShowSecret((visible) => !visible)}
                  />
                </div>
                <FieldError
                  id="login-secret-error"
                  message={fieldErrors.secret}
                />
              </div>

              <div className="min-w-0">
                <label
                  htmlFor="login-full-name"
                  className="mb-2 block text-base font-medium text-foreground"
                >
                  Full name <span className="font-normal text-muted-foreground">(students only)</span>
                </label>
                <div className="relative min-w-0">
                  <User
                    className="pointer-events-none absolute top-1/2 start-4 h-[18px] w-[18px] -translate-y-1/2 text-muted-foreground"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <input
                    id="login-full-name"
                    name="full_name"
                    type="text"
                    maxLength={80}
                    autoComplete="name"
                    autoCapitalize="words"
                    autoCorrect="off"
                    inputMode="text"
                    enterKeyHint="go"
                    dir="auto"
                    spellCheck={false}
                    placeholder="Your full name"
                    value={fullName}
                    onChange={handleFullNameChange}
                    disabled={isSubmitting}
                    aria-invalid={Boolean(fieldErrors.fullName)}
                    aria-describedby={fullNameDescribedBy}
                    className={inputClassName(Boolean(fieldErrors.fullName))}
                  />
                </div>
                <p
                  id="login-full-name-hint"
                  className="mt-2 break-words text-base leading-6 text-muted-foreground"
                >
                  Students: your full name exactly as registered. Council and owner: leave this empty.
                </p>
                <FieldError
                  id="login-full-name-error"
                  message={fieldErrors.fullName}
                />
              </div>

              {TURNSTILE_SITE_KEY && (
                <div className="min-w-0">
                  <span
                    id="login-turnstile-label"
                    className="mb-2 block text-base font-medium text-foreground"
                  >
                    Security check
                  </span>
                  <div
                    id="login-turnstile"
                    ref={turnstileContainerRef}
                    tabIndex={-1}
                    role="group"
                    aria-labelledby="login-turnstile-label"
                    aria-describedby={turnstileDescribedBy}
                    aria-invalid={Boolean(turnstileError)}
                    className={`flex min-h-[72px] w-full max-w-full min-w-0 items-center justify-center overflow-hidden rounded-sm border border-border bg-input px-3 py-2 ${FOCUS_VISIBLE_CLASS}`}
                  />
                  <p
                    id="login-turnstile-hint"
                    className="mt-2 break-words text-base leading-6 text-muted-foreground"
                  >
                    Complete this check to sign in. It protects student
                    accounts from bots.
                  </p>
                  <FieldError
                    id="login-turnstile-error"
                    message={turnstileError ?? undefined}
                  />
                </div>
              )}

              <Button
                type="submit"
                disabled={isSubmitting || turnstileMissing}
                aria-busy={isSubmitting}
                aria-describedby={
                  TURNSTILE_SITE_KEY ? "login-turnstile-hint" : undefined
                }
                className="h-12 min-h-12 w-full touch-manipulation rounded-sm text-base"
              >
                {isSubmitting ? (
                  <>
                    <Loader2
                      className="me-2 h-5 w-5 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                    <span>Signing in…</span>
                  </>
                ) : (
                  "Sign in"
                )}
              </Button>
            </form>

            <div className="mt-5 space-y-4 border-t border-border pt-5 sm:mt-7">
              <p className="text-center">
                <Link
                  to="/privacy"
                  className={`inline-flex min-h-11 touch-manipulation items-center justify-center rounded-sm px-3 text-base font-medium text-foreground underline decoration-muted-foreground/60 underline-offset-4 transition-colors hover:text-primary ${FOCUS_VISIBLE_CLASS}`}
                >
                  Privacy policy
                </Link>
              </p>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
