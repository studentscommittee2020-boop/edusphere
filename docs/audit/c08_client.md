# c08 — Client port to the Cloudflare API (audit note)

## Scope owned here

- `src/services/portalApi.ts` — real mode rewritten against the v5.4
  Worker API; mock dispatch and every exported signature kept.
- `src/contexts/AuthContext.tsx` — session from `GET /api/me`; no
  Supabase import anywhere.
- `src/lib/supabase.ts` — reduced to the removal comment plus
  `export {}` (nothing owned here imports it any more).
- `src/vite-env.d.ts` — `VITE_SUPABASE_*` declarations dropped;
  `VITE_PORTAL_MOCK` and `VITE_TURNSTILE_SITE_KEY` declared.
- `package.json` — `@supabase/supabase-js` removed; `cf:build`,
  `cf:dev`, `cf:migrate:local`, `cf:deploy` scripts and the
  `wrangler` / `@cloudflare/workers-types` devDependencies added.
  Every other dependency and script is unchanged.

## What was ported

Endpoint mapping (real mode; all calls use
`credentials: 'same-origin'` and carry `X-Requested-With: portal`):

| Service function | Was | Now |
|---|---|---|
| `signIn` | `student-login` edge fn + `auth.setSession` | `POST /api/auth/signin` with `client` in the body; role validated before returning; cookie-only session |
| `studentLogin` / `staffLogin` | wrappers + supabase sign-out on role mismatch | same wrappers; mismatch clears the cookie via `logout()` |
| `logout` | `supabase.auth.signOut()` | `POST /api/auth/signout`; a 401 (already signed out) is success |
| `trackEvents` | signed edge-fn URL + anon key | `POST /api/track`, cookie when signed in, `keepalive`, same 25-event / 28k-char batching, never throws |
| `listDocuments` | PostgREST query builder | `GET /api/documents?...` with `semester/track/course/kind/exam_type/year/search/limit/offset` |
| `listCourseFacets` / `listCourses` | `library_courses` RPC + client-side fallback paging | `GET /api/courses` (facet rows with `kind` + `count`); `listCourses` still aggregates client-side exactly as before |
| `getDocumentAccess` | grant + open edge-fn calls with bearer + apikey | `POST /api/documents/grant` then `POST /api/documents/open`, cookie session + device headers; parses `X-Doc-Title`, `X-Doc-Kind`, `X-Watermark`, `X-View-Code` |
| `uploadDocument` | Storage upload + `documents` insert (with cleanup on failure) | `XMLHttpRequest` multipart `POST /api/staff/documents` (`file` + `meta` JSON) for progress events; server owns the R2 key and the row insert |
| `deleteDocument` | read path, delete object, delete row | `DELETE /api/staff/documents/:id`; server deletes row then object |
| `listStudents` / `setStudentStatus` / `resetUserDevices` | `students` table / `staff-admin` | `GET /api/staff/students`, `POST .../students/:id/status`, `POST .../students/:id/reset-devices` (returns the deleted count) |
| `listAccessCodes` / `createAccessCode` / `createAccessCodesBatch` / `setAccessCodeActive` | `access_codes_public` view / `staff-admin` | `GET /api/staff/codes`, `POST /api/staff/codes`, `POST /api/staff/codes/batch`, `POST .../codes/:id/active`; `max_students: null` is still sent explicitly for shared codes |
| `listCouncil` | `staff-admin` `list_council` | `GET /api/staff/council` (council rows only, readable by council and owner) |
| `createCouncil` / `removeCouncil` | `staff-admin` (owner-only actions) | `POST` / `DELETE /api/owner/council(/:id)` (owner-only on the server) |
| `getTermsStatus` / `acceptTerms` | `terms_status` / `accept_terms` RPCs | `GET /api/terms`, `POST /api/terms/accept` with `{version, device}` |
| `getStats` | `portal_stats` RPC | `GET /api/staff/stats`, same tolerant mapping (missing counters default to 0, missing device objects to null) |
| `listActivity` | PostgREST filters on `activity_events` | `GET /api/staff/activity?...` with the same query fields and the 1..500 limit clamp |
| `listUserDevices` | `user_devices` table | `GET /api/staff/devices/:userId` |
| `getAbuseFlags` / `getErrorSummary` | `abuse_flags` / `error_summary` RPCs | `GET /api/staff/abuse-flags?hours=`, `GET /api/staff/error-summary?hours=`, same 1..720 clamp |

Kept verbatim in behaviour: the mock-mode dispatch at the head of
every function; `isTermsRequiredError` (still accepts the prefixed
message, the plain server message, and a `code` field); the
operation-specific user-readable fallbacks and the server-message
sanitising (long/technical messages are replaced by the fallback);
the pre-upload PDF validation (extension/MIME tolerance for mobile
pickers, 50 MB cap) and metadata validation; the sign-in input
normalisation (email lower-cased, secret sent verbatim, optional
`full_name`/`turnstile_token` omitted when empty); the `toPortalStats`,
activity/device/abuse/error-summary mappers (all tolerant of
JSON-string payloads, string-or-number counts, and 0/1 booleans from
SQLite); and the track-event batching rules.

`AuthContext` now resolves identity from `GET /api/me`
(401 = signed out) and `signOut` posts to `/api/auth/signout` after
the existing bounded logout-event flush. The terms-gate state
machine (student lookup, failure keeps the last verified acceptance,
staff exempt) is unchanged. No token is read or stored by JS.

## Edge cases handled

- Null/empty/non-OK bodies: JSON parsing is guarded everywhere; a
  non-2xx response surfaces the server's generic message when present,
  otherwise the operation fallback. Network failures map to the
  "Could not reach the server" copy, matching previous behaviour.
- `getDocumentAccess`: a missing/invalid grant id, an empty PDF body,
  undecodable `X-Doc-Title`/`X-Watermark` headers, and terms-required
  responses on either step all fail with the same user-readable
  errors as before; the view code from `X-Watermark.viewCode` is
  overridden by `X-View-Code` when both exist.
- Upload: XHR progress is capped at 99 until the server confirms,
  a throwing progress callback never breaks the upload, and a minimal
  success body is completed from the validated metadata the caller
  already supplied. Non-2xx bodies are parsed for the server message.
- `AuthContext`: a transient network/5xx failure on `/api/me` keeps
  the previously verified identity instead of signing the user out;
  a 200 with an unusable role fails closed to signed-out; switching
  accounts drops the previous role and terms state before the new
  terms lookup runs; stale resolutions are discarded by sequence
  number on unmount, refresh races, and sign-out.
- Mock mode is untouched: `VITE_PORTAL_MOCK=1` still routes every
  function, including `signIn`/`logout`/`getTermsStatus`, to
  `portalMock.ts`, and `AuthContext` still subscribes to the mock
  session changes.

## Deviations from the Supabase reference (and why)

- Sign-in success no longer stores tokens: the v5 cookie is the
  session. `SignInResult` (`role`, optional `warning`, optional
  `devices_30d`) is returned exactly as before, but there is no
  `setSession` step and nothing JS-readable persists the login.
- `listCourseFacets` lost its client-side paging fallback: the old
  fallback existed only because the RPC might be missing and
  PostgREST capped responses at 1000 rows. `/api/courses` is the
  facet endpoint itself (v5.4), so the fallback tables are gone.
- Upload cleanup moved server-side: the client no longer knows the
  R2 key, so "insert failed, remove the object" is now the server's
  job in the same request. The observable contract (one document row
  or nothing) is preserved, just enforced server-side.
- `cf:build` is `vite build` (producing `dist` for `cf:dev` /
  `cf:deploy`); the full type-checked build remains `npm run build`.
- `AuthUser.id` in real mode is the server-supplied user id when
  `/api/me` includes `user_id`/`id`, otherwise the account email.
  v5.4 specifies `{role, email, full_name}` for `/api/me`, so no
  further identity is assumed.

## What another owner must do

- Remove every remaining import of `@/lib/supabase` and of
  `@supabase/supabase-js` outside these files, and stop reading
  `VITE_SUPABASE_*` env vars: the stub exports nothing and the
  dependency is gone, so any leftover import breaks the build.
  In particular the app shell's configuration diagnostic (which read
  `isSupabaseConfigured`/`isMockMode` from the old module) needs its
  Cloudflare equivalent; `isMockMode` is now computed locally where
  needed.
- The server owners (c04–c07) must confirm the response shapes this
  client tolerates: bare arrays are expected, but `{documents}`,
  `{students}`, `{codes}`, `{council}`, `{devices}`, `{events}`,
  `{flags}`/`{alerts}`, `{errors}` wrappers and `{document}` on
  upload are also accepted. Field names on the wire must match the
  client types (`flag` or `kind` both work for abuse flags).
- The `terms` route owner (c04) should confirm the accept body field
  name: this client sends `{version, device}` per v5.4. If the route
  reads `device_id` instead, align one side.
- The `me` route owner (c04) may optionally add `user_id` to
  `GET /api/me`; the client uses it as `user.id` when present and
  falls back to the email otherwise.
- `npm install` must be run to regenerate the lockfile after the
  dependency swap (wrangler + workers-types in, supabase-js out);
  this change was authored without a shell, so the lockfile is not
  part of it.
