import { Link } from "react-router-dom";
import {
  Activity,
  ArrowLeft,
  Cookie,
  Eye,
  FileText,
  Lock,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";

interface PrivacySection {
  icon: LucideIcon;
  title: string;
  body: string;
}

const SECTIONS: PrivacySection[] = [
  {
    icon: ShieldCheck,
    title: "Your account",
    body: "To sign in, the portal stores your account email and, for students, your full name and whether your access is active. Access codes are never stored in plain text; only a hash is kept. Your successful sign-ins, failed sign-in attempts, login time and login count may be recorded so administrators can see recent activity and protect the paid access code.",
  },
  {
    icon: Cookie,
    title: "Cookies on your device",
    body: "The portal uses only first-party, essential cookies with SameSite=Lax, Secure when the site is served over HTTPS, and path=/. The es_did cookie identifies this device or browser for 400 days. The es_sid cookie identifies the current browser session and expires when the browser session ends. The es_session cookie keeps you signed in (HttpOnly, for up to 12 hours) and is cleared when you sign out or it expires. These cookies are essential for security, abuse prevention and bug fixing, so the portal works without a separate cookie opt-in, and the notice can be dismissed once you have read it. The portal may also keep a short device-limit warning in this tab's session storage until you dismiss it or sign out. The portal uses no advertising cookies and no third-party trackers.",
  },
  {
    icon: FileText,
    title: "Documents and views",
    body: "Past exams, mock exams, guides and other study documents are kept in private storage and are viewable only in the browser after you sign in. Students never receive a direct or signed document URL. The server stamps a copy of the PDF for each request with your name and email, and the viewer adds its own watermark. When you open a document, the portal records which document was opened, when, how long it stayed on screen, and the highest page reached.",
  },
  {
    icon: Activity,
    title: "Activity recorded and why",
    body: "For abuse prevention, account-sharing detection, bug fixing and protecting access to the paid documents, the portal may record your IP address, country and city, browser, operating system, device type, screen size, language, timezone and user agent; successful and failed sign-ins and sign-outs; pages visited; documents opened and closed, time spent and pages reached; errors that break a page; attempts to print, save, copy, drag, right-click, screenshot or open developer tools in the document viewer; and, for administrators, management actions such as uploading or deleting documents, creating access codes, and revoking or restoring a student.",
  },
  {
    icon: Eye,
    title: "Who can see it and how long it is kept",
    body: "Activity records are visible only to the portal administrators. They are kept for 180 days and then deleted. The portal does not sell personal information, does not use it for advertising, and does not share it with third parties.",
  },
  {
    icon: Lock,
    title: "Access, retention and deletion requests",
    body: "If your access is revoked, you will no longer be able to sign in or view documents. To ask what records are held about you, to correct them, or to request deletion, contact support. We may need to verify that the request comes from the account holder before changing or deleting records, and essential records may need to be kept briefly where there is an open abuse or security matter.",
  },
];

export default function Privacy() {
  return (
    <main
      className="min-h-dvh max-w-full bg-background py-10 text-foreground sm:py-12"
      style={{
        paddingLeft: "max(1rem, env(safe-area-inset-left))",
        paddingRight: "max(1rem, env(safe-area-inset-right))",
        paddingBottom: "max(2.5rem, env(safe-area-inset-bottom))",
      }}
    >
      <div className="mx-auto w-full min-w-0 max-w-3xl">
        <Link
          to="/"
          className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-sm text-base font-medium leading-6 text-foreground transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          <ArrowLeft aria-hidden="true" strokeWidth={1.5} className="h-[18px] w-[18px] shrink-0" />
          Back to portal
        </Link>

        <header className="mt-6 min-w-0">
          <h1 className="break-words text-3xl font-medium lg:text-4xl">Privacy</h1>
          <p className="mt-3 max-w-2xl break-words text-base leading-6 text-muted-foreground">
            How the EduSphere student portal handles your account and the
            documents you view.
          </p>
        </header>

        <div className="mt-8 min-w-0 space-y-4">
          {SECTIONS.map((section) => {
            const Icon = section.icon;
            return (
              <section
                key={section.title}
                className="min-w-0 max-w-full rounded-lg border border-border bg-card p-4 text-card-foreground sm:p-6"
              >
                <div className="mb-3 flex min-w-0 max-w-full items-center gap-3">
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground"
                    aria-hidden="true"
                  >
                    <Icon aria-hidden="true" strokeWidth={1.5} className="h-[18px] w-[18px]" />
                  </span>
                  <h2 className="min-w-0 break-words text-lg font-medium leading-6">{section.title}</h2>
                </div>
                <p
                  dir="auto"
                  className="break-words text-start text-base leading-7 text-muted-foreground"
                >
                  {section.body}
                </p>
              </section>
            );
          })}
        </div>
      </div>
    </main>
  );
}
