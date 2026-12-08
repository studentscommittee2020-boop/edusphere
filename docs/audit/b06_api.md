# Audit B06 — client service layer and shared types

Scope: `src/services/portalApi.ts`, `src/types/portal.ts`,
`docs/PORTAL-API.md`. Method: line-by-line comparison against the
contract, including v3.1–v3.9, for everything touching these files.
This batch is headless (no shell, no other files available), so no
command output was captured here: runtime verification is recorded
as UNVERIFIED below and must be re-run by the integrator. The
starting STATUS block (typecheck clean; vitest 94 passed, 1 failed
in `src/test/examFilename.test.ts`, owned by w08) is the last known
test state before these changes.

## Verified

1. Types match the contract exactly: `Role`, `Track`, `DocKind`, `ExamType`, `PortalDocument`, `DocumentAccess`, `StudentRow`, `AccessCodeRow`, `CouncilMember`, extended `PortalStats` (`alerts_open`, `client_errors_24h`, `devices_total`, `recent_logins: RecentLogin[]`), `DeviceInfo`, `RecentLogin`, `ActivityEvent(Type)`, `ActivityQuery`, `UserDeviceRow`, `AbuseFlag(Kind)`, `ClientErrorSummary`, `TrackEvent(Type)`, `ClientInfo`, `DocumentFilters.exam_type`, `UploadMeta` — no shape was changed, only doc comments were added.
2. `signIn` sends the canonical `{ email, secret, full_name?, client }` body to `student-login`, lowercases/trims the email, and calls `supabase.auth.setSession` with the returned tokens; `studentLogin`/`staffLogin` remain thin wrappers that sign out again on role mismatch and throw the generic message.
3. Mock parity: every exported function delegates to the same-named `portalMock.ts` export when `VITE_PORTAL_MOCK === '1'`, including the v3 additions (`trackEvents`, `listActivity`, `listUserDevices`, `getAbuseFlags`, `getErrorSummary`, `getStats`), with unchanged signatures.
4. Column discipline: `listDocuments` selects only public document columns (never `storage_path`/`uploaded_by` into client types); `listStudents` never selects the access-code linkage; `listAccessCodes` reads `access_codes_public` only, so `code_hash` cannot reach the browser through this layer.
5. `getDocumentAccess` uses direct `fetch` with the session token, the anon key as `apikey`, and device/session headers; it returns the stamped `ArrayBuffer` in memory (never a URL), decodes `X-Doc-Title`/`X-Doc-Kind`/`X-Watermark` with fallbacks, and surfaces the server JSON error on non-200.
6. `uploadDocument` validates PDF/size/meta, writes to `<semester>/<track>/<uuid>.pdf` in `library`, inserts the row, and removes the object when the insert fails; `deleteDocument` keeps the contracted storage-then-row order.
7. `staff-admin` action names and params match the contract (`create_access_code`, `set_access_code_active`, `set_student_status`, `create_council`, `remove_council`, `list_council`); the invoke helper adds `x-device-id`/`x-session-id` to every `staff-admin` call and nowhere else.
8. `toPortalStats` tolerates pre-v3 payloads (missing counters default to 0, missing `user_id`/`device` map to null), and the v3 mappers (`toActivityEvent`, `toUserDeviceRow`, `toClientErrorSummary`) map the migration-104 columns to the contracted types.
9. `listActivity` orders by `id` desc with a default limit of 100 clamped to 500, which pairs correctly with the `before_id` keyset cursor; `listUserDevices` orders by `last_seen` desc.
10. Owner hiding is enforced server-side (RLS on `activity_events`/`user_devices`, filtering inside `portal_stats()`/`abuse_flags()`/`error_summary()`); this layer deliberately applies no client-side owner filter and no role pre-checks, so council and owner call the identical functions for Overview, Files, Students, Activity, Alerts, Access codes and the read-only Council list (v3.9).
11. RPC argument names match migration 104: `abuse_flags({p_hours})`, `error_summary({p_hours})`, `portal_stats()` with no args.
12. `trackEvents` never throws in either mode and uses the session token when signed in, the anon key otherwise.

## Defects found and fixed

1. `src/services/portalApi.ts` — `getAbuseFlags` always returned an empty list against the real RPC: migration 104 returns the flag kind as `kind` (and no `window_hours`), while the mapper only read `flag`/`window_hours`; the mapper now accepts `kind` or `flag`, falls back to the detail count, and fills `window_hours` from the clamped requested window.
2. `src/services/portalApi.ts` — `signIn` trimmed the secret, which corrupts staff passwords with leading/trailing spaces; the secret is now sent verbatim (email/name handling unchanged).
3. `src/services/portalApi.ts` — `signIn` guessed the role from whether a name was present when the response role was missing/invalid (misrouting owners and staff who filled the name field); the role is now strictly validated before `setSession` and sign-in fails without storing a session.
4. `src/services/portalApi.ts` — `signIn` sent `full_name: ""` for staff; the field is now omitted when empty so an absent name cannot be misread as a provided one.
5. `src/services/portalApi.ts` — supabase-js transport wording ("Edge Function returned a non-2xx status code", invalid/no API key) and 42501/"staff access required" errors could reach the UI verbatim; error mapping now substitutes the operation fallback or the permission message, handles nested `{error:{message}}` payloads, and caps pass-through server messages at 500 characters.
6. `src/services/portalApi.ts` — `normalizeRpcHours` passed unbounded values to the RPCs; it now clamps to the server's 1..720 range so UI windows match computed windows.
7. `src/services/portalApi.ts` — `createAccessCode` accepted unparseable expiries and custom codes over 128 chars (which `student-login` would then reject forever, bricking the code); both are now rejected client-side with a plain message.
8. `src/services/portalApi.ts` — `listCouncil` returned the edge payload through an unchecked cast; rows are now mapped/validated and entries without a user id or email are omitted.
9. `src/services/portalApi.ts` — `uploadDocument` uploaded up to 50 MB before discovering a dead session, and object cleanup after a failed insert did not retry on a reported removal error; the uploader is now resolved first (an explicit auth error aborts before upload) and cleanup retries once.
10. `src/services/portalApi.ts` — `validatePdfFile` rejected valid PDFs that mobile pickers label `application/x-pdf` or `application/octet-stream`; those are now accepted with a `.pdf` name while other non-PDF mime types still throw.
11. `src/services/portalApi.ts` — `trackEvents` sent the entire caller queue as one POST, exceeding the track endpoint's 25-event/32 KB limits; it now batches at ≤25 events and ≤28,000 serialized characters and no-ops on empty/non-array input.
12. `src/services/portalApi.ts` — search sanitisation left the PostgREST `*` wildcard and control characters intact and allowed unbounded terms; both search builders now share one sanitiser (strip controls and `"(),*`, escape `\`/`%`/`_`, cap 100 chars).
13. `src/services/portalApi.ts` — `listActivity`/`listUserDevices`/`getDocumentAccess`/`deleteDocument` accepted malformed runtime values (`since`, `severity_min`, `before_id`, empty ids) into queries; they are now validated/clamped/trimmed in real mode with the existing friendly error messages.
14. `docs/PORTAL-API.md` — doc described the pre-v3 API (record_login, 10-item recent_logins, no device/tracking/activity sections, missing `exam_type` filter and device headers); rewritten to the v3.1–v3.9 contract including migration 104, `record_login_device` fallback, `track`, RPC shapes, owner hiding, and the council-readable Council list.
15. `src/types/portal.ts` — comments only: clarified `file_size` units, the caller-dependent `devices_total`, null semantics of `RecentLogin.user_id`/`device`, the service-clamped `ActivityQuery.limit`, and the client-filled `AbuseFlag.window_hours` (no type shapes changed).

## Not fixed here — another owner must change

1. `supabase/functions/staff-admin/index.ts` (w04) — verify/align `list_council` authorisation with v3.9: council must be able to read the council list (owner account never returned) while `create_council`/`remove_council` stay owner-only; this layer intentionally performs no role pre-check, so if the server still rejects council for `list_council` the Council accounts tab will error for council — UNVERIFIED from this batch (file not in context).
2. `supabase/functions/student-login/index.ts` (w03) — ensure the server treats an omitted/empty `full_name` as absent for staff, handles the now-verbatim secret (trimming only on the student-code branch if desired), sends `client` device facts into `record_login_device` with the `record_login` fallback, and writes the `login_failed` activity rows on 401/429 — UNVERIFIED from this batch (file not in context).
3. `supabase/functions/get-document/index.ts` and `supabase/functions/staff-admin/index.ts` (w04) — confirm `doc_view`/`staff_action` activity logging accepts the `x-device-id`/`x-session-id` headers this client sends and that staff-action `detail` never contains codes, passwords or target emails — UNVERIFIED from this batch (files not in context).
4. `supabase/migrations/104_activity_devices.sql` (w01, before it is first applied) — consider returning both `flag` and `window_hours` keys from `abuse_flags()` so the server payload matches the client `AbuseFlag` type natively; the client is tolerant meanwhile, but other callers may not be.
5. `src/lib/examFilename.ts` (w08) — the one failing test in the starting STATUS block (Arabic final exam returns `exam_type: null`) is in this file and untouched here; it must be fixed by its owner and the suite re-run.
6. `src/services/portalApi.ts` limitation (documented, needs a future wave) — `listCourses` aggregates counts by reading every visible document row because the contract defines no course-count RPC; on a very large library this could hit PostgREST row caps and undercount. A `course_counts()` RPC would belong to w01 (migration) plus a service change here in a later wave.
7. `src/components/council/FilesPanel.tsx` (w08) — real-mode `onProgress` fires only once with `100` because the storage upload API here exposes no progress events; the UI must treat it as a status signal, not a measured percentage (documented in `docs/PORTAL-API.md`).
8. Runtime verification (integrator) — UNVERIFIED in this headless batch: re-run `tsc -b --force`, the vitest suite (especially `src/test/portalMock.test.ts`), `scripts/e2e-local.mjs`, migration 104 on a real database, and the edge functions after applying these files; no command output was captured here.
