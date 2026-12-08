# n08 — student flow UI audit (Login + Turnstile, Terms gate, AuthContext terms helper)

Wave: CONTRACT v4 (v4.1 rules 3–5 and 7, v4.4 client services contract, v4.5 UI
items for Login/Terms/App). Files owned and produced here:
`src/App.tsx`, `src/pages/Login.tsx`, `src/pages/Terms.tsx`,
`src/lib/turnstile.ts`, `src/contexts/AuthContext.tsx`, this note.

## What was implemented

### `src/lib/turnstile.ts` (new)
- `loadTurnstile(): Promise<void>` — lazily appends exactly
  `https://challenges.cloudflare.com/turnstile/v0/api.js`, shares one promise
  across concurrent callers, resolves immediately if `window.turnstile` is
  already present, and polls briefly for the API in case `load` fires before
  the global is exposed. On error/timeout (15s) it rejects, removes the
  script element, and clears the cached promise so the next call retries
  cleanly instead of waiting on events that already fired.
- `renderTurnstile(container, siteKey, onToken): Promise<string>` — validates
  inputs, awaits the loader, then calls `turnstile.render` with `theme:"auto"`
  and `size:"flexible"` (no horizontal overflow at 360px). Success calls
  `onToken(token)`; expiry and error call `onToken("")` so callers clear any
  stale token. Re-rendering the same container with the same site key updates
  the stored callback and resets the widget; a caller-cleared container
  (childElementCount 0) is treated as stale and re-rendered fresh, which is
  what makes React StrictMode remounts and the Login cleanup safe.
- `resetTurnstile(widgetId?)` — resets the active (or named) widget, falling
  back to a bare `reset()`; never throws. Tokens are single-use, so Login
  resets after every attempt.
- No `any`, no leaked secrets: the site key is a public client key read from
  `VITE_TURNSTILE_SITE_KEY`; the secret never appears in client code.

### `src/pages/Login.tsx`
- Unchanged unified form, validation, safe-error handling, focus management,
  visibility toggle, and role/`next` redirect behaviour.
- Turnstile widget renders only when `VITE_TURNSTILE_SITE_KEY` is set
  (unset = widget absent, nothing breaks, matching v4.1 rule 7). The submit
  button is disabled while no token exists, and `handleSubmit` re-checks the
  token so implicit submission (Enter key) cannot bypass it. Focus moves to
  the widget group when a submit is attempted without a token.
- The token is sent as `turnstile_token` through the v4 `signIn` signature.
  After every failed attempt the widget is reset and the token cleared (a
  presented token may already be consumed); the same reset happens on success
  in case navigation is interrupted.
- Device-limit warning: when the sign-in result carries
  `warning === 'device_limit'`, Login builds
  `You have used <N> devices in 30 days. Sharing your access can get it
  suspended.` from `devices_30d` when available (otherwise a count-free
  variant), stores it in `sessionStorage` under `es_device_warning` as JSON
  `{message, warning, devices_30d, at}`, and also passes it in navigation
  state. Storage failures are swallowed — navigation state still carries it.
- Script-load failure in the widget region shows a connection-oriented
  `aria-live` error and keeps submit disabled (fail closed, matching the
  server, which requires the token whenever `TURNSTILE_SECRET` is set).

### `src/pages/Terms.tsx` (new)
- Standalone mobile-first page (44px targets, safe-area padding, token
  palette only): personal-access rule, study-only/no-copying rule, traceable
  stamped copies with the view reference, device/activity logging with
  180-day retention and council/owner-only visibility, and sanctions
  (warning, suspension, revocation). Links to `/privacy`.
- Native checkbox (label wraps input + text, `min-h-11` row) gates the
  `I agree` button; the button is also disabled while submitting or while
  the terms status is not known to be "not accepted" (loading/error), so an
  acceptance can never be posted against an unverified version.
- Submit calls `acceptTerms(version)` (version from AuthContext, falling
  back to `v1`), then best-effort `refreshTerms()`, then navigates to the
  validated destination (`/library` or `/doc/:id` from the preserved `next`;
  anything else falls back to `/library`). A double-submit ref guard plus
  disabled state make double clicks harmless; accepted-state navigation is
  also handled by effect and by the App route shell, so no redirect loop is
  possible (destinations never include `/terms`).
- Failure paths: accept-error alert with focus moved to it and the checkbox
  left ticked for immediate retry; unknown-status alert with an explicit
  retry; loader while the session/terms lookup is pending; a "Sign out
  instead" escape hatch that works even when the status lookup is broken.

### `src/App.tsx`
- All previous behaviour kept verbatim: module-level tracker init, lazy
  routes, Suspense loader, route error boundary with reload, configuration
  gate (privacy still reachable), Toaster, page tracker, `RequireAuth`,
  `RequireStaff`, role-based `/` redirect, LoginRoute deep-link ownership,
  and the always-mounted `CookieBanner`.
- New lazy `/terms` route: `RequireAuth` → `TermsRoute`. Students who have
  accepted are bounced to their validated destination; council/owner go to
  their role home; unknown status renders the Terms page (which offers
  retry) instead of looping.
- New `RequireTermsAccepted` guard wrapping `/library` and `/doc/:id` only:
  staff pass through untouched; students wait behind the loader while
  `getTermsStatus()` (via AuthContext) resolves; `accepted:false` redirects
  to `/terms` with `state.next` = current path+search; `accepted:true`
  renders the page (even if a later background refresh transiently failed);
  unknown/error renders a fail-closed retry + sign-out panel. `/council`
  is deliberately not wrapped (staff exempt, and students are already
  rejected by `RequireStaff`).
- `DeviceWarningBanner`: reads `es_device_warning` from `sessionStorage`
  (JSON or plain text) with navigation-state fallback, re-reads on every
  navigation, truncates stored text to 500 chars, and renders a dismissible
  token-styled banner (44px dismiss button, `role="status"`). Dismissal
  removes the storage key and is remembered per navigation entry so a
  re-render cannot resurrect it, while a genuinely new warning on a later
  navigation still shows.

### `src/contexts/AuthContext.tsx`
- Every prior field and behaviour retained (role resolution with the
  sequence guards, transient-error tolerance, revoked-account sign-out,
  bounded logout tracking flush, mock-session handling).
- Added terms helper state: `termsVersion`, `termsAccepted`
  (`boolean | null`; `true` for exempt staff), `isTermsLoading`,
  `termsError`, and `refreshTerms()`. Students resolve their status with
  `getTermsStatus()` as part of session resolution, so guards never flash
  protected content or bounce prematurely. Sequence-guarded: a sign-out,
  account switch, or provider unmount invalidates any in-flight lookup, a
  token-refresh revalidation for the same account keeps the previously
  verified accepted state on transient failure, and a different account
  always starts from `null`. Mock mode uses the same path through the
  mocked service. `signOut` also clears `es_device_warning` so one
  student's warning can never surface for the next account on a shared
  browser.

## Edge cases handled
- Turnstile script blocked/slow/absent, concurrent loaders, expired or
  error callbacks clearing the token, single-use token replay after a
  failed sign-in, StrictMode double-mount (stale-widget detection),
  widget unmount mid-load (cancelled flag + reset + cleared container).
- Implicit form submission bypassing a disabled button; submit attempted
  with an expired token; whitespace-only site key treated as unset.
- Device warning with storage blocked (private mode), malformed/oversized
  stored values, stale warnings across accounts (cleared on sign-out),
  dismissal surviving re-renders but not suppressing future warnings.
- Terms status race between session resolution, token refresh, account
  switch, and sign-out; transient lookup failure after a verified
  acceptance (no bounce back to /terms); first-load failure (fail-closed
  retry panel, server-side `get-document` gate as the backstop).
- Open-redirect hardening on every `next` consumer (library/doc whitelist,
  `//` and `/\` rejected, `/terms`/`/login` loops impossible).
- Double-click/double-submit on Sign in and I agree; sign-out while a
  widget or terms request is in flight; 360px layout (flexible widget size,
  `min-w-0`/`break-words` throughout, no horizontal overflow).

## What other owners must do / verify
- n05 (`portalApi.ts`): `signIn` must accept `turnstile_token` and return
  `SignInResult` (`warning`, `devices_30d`); export `getTermsStatus()` and
  `acceptTerms(version)` with the v4.4 signatures (mock-mirrored by n06).
  This wave imports exactly those names.
- n06 (`portalMock.ts`): mock `getTermsStatus`/`acceptTerms` must behave
  per student (a fresh demo student should be able to exercise the /terms
  flow), and mock `signIn` should be able to return a `device_limit`
  warning for the banner path.
- n02 (edge): when `TURNSTILE_SECRET` is set, require and verify
  `turnstile_token` (generic 401 + `bot_check` failed-login row on
  failure); ensure CORS allows the login call as before.
- n01 (migration 107): `terms_status()` / `accept_terms()` / current
  version `'v1'` must match the shapes consumed here (`{version, accepted}`).
- n09 (viewer): handle `terms_required` errors by routing to `/terms`
  (the App guard should already prevent reaching the viewer unaccepted,
  but the server remains authoritative).
- Deploy owner: set `VITE_TURNSTILE_SITE_KEY` (Cloudflare Pages, rebuild
  required) and `TURNSTILE_SECRET` (edge env) together; setting only the
  site key makes the server reject every login once the secret exists,
  and setting only the secret leaves the client with no widget to produce
  a token. Both unset = previous behaviour, unchanged.

## Verification status
UNVERIFIED: this wave ran in a headless batch with no command execution,
so typecheck, unit tests, and e2e were not run by this owner. The
integrator must run the project typecheck, Vitest suite, and the local
e2e pass, and confirm the Login widget renders when
`VITE_TURNSTILE_SITE_KEY` is set (and is fully absent when it is not),
that an unaccepted student lands on `/terms` and returns to the requested
library/document after agreeing, and that a `device_limit` sign-in shows
the dismissible banner on the destination page.
