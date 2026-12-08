/// <reference types="vite/client" />

/**
 * Typed access to the VITE_* variables this app reads. Anything not declared
 * here is a compile error at the `import.meta.env` site rather than an
 * `undefined` discovered at runtime.
 */
interface ImportMetaEnv {
  /** `'1'` runs the whole app against the in-memory mock services. */
  readonly VITE_PORTAL_MOCK?: string;
  /** Cloudflare Turnstile site key. Absent = no bot-check widget. */
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  /** Sentry DSN. Empty or absent disables Sentry entirely. */
  readonly VITE_SENTRY_DSN?: string;
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  /** Fraction of transactions traced, 0–1. Defaults to 1 in dev, 0.2 in prod. */
  readonly VITE_SENTRY_TRACES_SAMPLE_RATE?: string;
  /** Fraction of ordinary sessions replayed, 0–1. Errors always replay. */
  readonly VITE_SENTRY_REPLAY_SAMPLE_RATE?: string;
  readonly VITE_APP_VERSION?: string;
  /** PostHog project token. Omit this (or the host) to leave product analytics inert. */
  readonly VITE_POSTHOG_KEY?: string;
  /** Regional PostHog ingestion host, e.g. https://eu.i.posthog.com. */
  readonly VITE_POSTHOG_HOST?: string;
  /** Temporary Vercel Preview-only bypass for prepared staff review accounts. */
  readonly VITE_REVIEW_PHONE_BYPASS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
