import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, Cookie } from "lucide-react";
import { hasConsentRecord, recordConsent } from "@/lib/cookies";
import { track } from "@/lib/tracker";

const FOCUS_VISIBLE_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export function CookieBanner() {
  const [isVisible, setIsVisible] = useState<boolean>(
    () => !hasConsentRecord(),
  );
  const [isExpanded, setIsExpanded] = useState<boolean>(false);

  useEffect(() => {
    if (!isVisible) return undefined;

    // Consent given in another tab (or behind a strict cookie policy
    // where the in-memory record is the only evidence) should dismiss
    // this tab's banner too instead of nagging on every focus change.
    const recheckConsent = (): void => {
      if (hasConsentRecord()) {
        setIsVisible(false);
      }
    };

    window.addEventListener("focus", recheckConsent);
    document.addEventListener("visibilitychange", recheckConsent);
    return () => {
      window.removeEventListener("focus", recheckConsent);
      document.removeEventListener("visibilitychange", recheckConsent);
    };
  }, [isVisible]);

  if (!isVisible) return null;

  const handleAccept = (): void => {
    recordConsent();
    setIsVisible(false);
    try {
      track({ event: "consent" });
    } catch {
      // Consent is already recorded locally; tracking is best-effort.
    }
  };

  return (
    <section
      aria-label="Cookies notice"
      className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-50 min-w-0 max-w-full sm:left-auto sm:right-4 sm:w-full sm:max-w-md"
    >
      <div className="min-w-0 max-w-full rounded-lg border border-border bg-card p-4 text-card-foreground shadow-sm">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground"
            aria-hidden="true"
          >
            <Cookie className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-medium leading-5">
              Cookies on this portal
            </h2>
            <p className="mt-0.5 text-sm leading-5 text-muted-foreground">
              Essential cookies only, for security and bug fixing. No ads or
              third-party trackers.
            </p>
          </div>
          <button
            type="button"
            aria-expanded={isExpanded}
            aria-controls="cookie-banner-details"
            aria-label={isExpanded ? "Hide cookie details" : "Show cookie details"}
            onClick={() => setIsExpanded((previous) => !previous)}
            className={`inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-sm border border-border bg-background text-foreground transition-colors hover:bg-muted motion-reduce:transition-none ${FOCUS_VISIBLE_CLASS}`}
          >
            <ChevronDown
              aria-hidden="true"
              strokeWidth={1.5}
              className={`h-[18px] w-[18px] transition-transform motion-reduce:transition-none ${isExpanded ? "rotate-180" : ""}`}
            />
          </button>
        </div>

        {isExpanded ? (
          <div
            id="cookie-banner-details"
            className="mt-2 max-h-[30dvh] min-w-0 overflow-y-auto overscroll-contain pe-1"
          >
            <ul className="space-y-1 text-sm leading-5 text-muted-foreground">
              <li className="break-words">
                <span className="font-medium text-foreground">es_did</span>{" "}
                identifies this device or browser for 400 days.
              </li>
              <li className="break-words">
                <span className="font-medium text-foreground">es_sid</span>{" "}
                keeps your current browser session.
              </li>
              <li className="break-words">
                <span className="font-medium text-foreground">es_consent</span>{" "}
                records that you have seen this notice for 180 days.
              </li>
            </ul>
            <p className="mt-2 break-words text-sm leading-5 text-muted-foreground">
              Sign-ins, pages and documents opened, time spent, errors and
              document-protection attempts may be recorded for up to 180 days
              to prevent abuse and fix bugs. Full details are on the Privacy
              page.
            </p>
          </div>
        ) : null}

        <div className="mt-3 flex min-w-0 gap-2">
          <button
            type="button"
            onClick={handleAccept}
            className={`inline-flex min-h-11 min-w-0 flex-1 items-center justify-center rounded-sm bg-primary px-4 text-base font-medium leading-6 text-primary-foreground transition-colors hover:bg-primary/90 motion-reduce:transition-none ${FOCUS_VISIBLE_CLASS}`}
          >
            OK, got it
          </button>
          <Link
            to="/privacy"
            className={`inline-flex min-h-11 min-w-0 flex-1 items-center justify-center rounded-sm border border-border bg-background px-4 text-base font-medium leading-6 text-foreground transition-colors hover:bg-muted motion-reduce:transition-none ${FOCUS_VISIBLE_CLASS}`}
          >
            Read more
          </Link>
        </div>
      </div>
    </section>
  );
}

export default CookieBanner;
