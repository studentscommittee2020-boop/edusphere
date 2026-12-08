# n06 — Mock layer audit (portalMock v4)

## What I implemented

Files owned and delivered: `src/services/portalMock.ts`,
`src/test/portalMock.test.ts` (original tests untouched, v4 describe
appended), `src/test/abuseControls.test.ts` (new), and this note.

### `portalMock.ts` now mirrors every v4 service function 1:1

- **`signIn` / `studentLogin` / `staffLogin`** — `signIn` accepts
  `{ email, secret, full_name?, turnstile_token? }` and returns the
  full `SignInResult`. `studentLogin` and `staffLogin` stay
  `Promise<void>` wrappers for existing callers (they discard the
  result). A `turnstile_token` is accepted and ignored in mock mode
  (no verification service exists locally; the real edge function
  verifies when `TURNSTILE_SECRET` is set). All failures keep the
  single generic `Invalid name, email or access code` message and
  still record `login_failed` events.
- **Personal codes bound to emails and `max_students`** —
  `createAccessCode` now accepts `max_students` and `email` and
  returns `CreatedAccessCode` (`{ id, label, code, email,
  max_students }`). Defaults: bound email ⇒ `max_students` 1;
  explicit `null` ⇒ shared group code; invalid cap (< 1, fractional,
  non-number) rejected. Personal codes are generated as
  `XXXX-XXXX-XXXX` from the unambiguous alphabet; shared codes keep
  the readable `WORD-####-WORD` format. `listAccessCodes()` maps the
  new `AccessCodeRow` fields; `students_used` is computed live from
  the students bound to each code. The seeded `DEMO-1234` stays a
  shared code (`max_students: null`, `bound_email: null`).
  Sign-in enforces binding and capacity exactly like
  `code_allows_student`: bound-email mismatch → generic 401; capped
  code admits a newcomer only while `used < max_students`; a student
  already bound to the code always re-enters. Codes are compared
  case-insensitively (trimmed) at sign-in, like the real lookup.
- **`createAccessCodesBatch(items, expires_at?)`** — one personal
  code per row, label = student name. Per-row failures (bad/short
  name, invalid email, duplicate inside the batch, email already
  bound to a code) are collected in `failed` in input order without
  aborting the batch; the first valid occurrence wins and no partial
  duplicates are created. More than 300 rows or an invalid expiry
  rejects the whole call before anything is created. Only a count
  (`{ count }`) enters the activity log — never a code or an email.
- **Device counting + warning at the 4th device** —
  `completeStudentSignIn` counts distinct devices for the student in
  the last 30 days (from recent login events, or from sign-ins since
  the last reset when one has happened). Students only: at 4+
  devices the result is `{ role: 'student', warning: 'device_limit',
  devices_30d: n }` and a `violation` event with
  `detail: { kind: 'device_limit', devices: n }` is recorded (the
  activity mock assigns violation severity 1). At ≤ 3 devices the
  result is exactly `{ role: 'student' }`, preserving the old shape.
  This mirrors v4.4's mock rule ("a warning when the mock device
  count exceeds 3"); the hard block at the 6th device and the
  severity-2 tier are server-only behaviour.
- **`resetUserDevices(userId): Promise<number>`** — staff only,
  unknown student → "not found". Returns the number of currently
  visible devices deleted. The underlying activity store rows cannot
  be deleted from this file, so reset keeps a per-user snapshot
  (`device_id → login_count` + cutoff): snapshotted devices are
  hidden from `listUserDevices` until used again (their
  `login_count` passing the snapshot, or a `last_seen` strictly after
  the cutoff, makes them visible), and the 30-day warning count
  restarts from post-reset sign-ins (tracked by user-agent key).
  `getStats().devices_total` is recomputed through the filtered
  wrapper so overview numbers agree after a reset.
- **Terms acceptance in memory** — `CURRENT_TERMS_VERSION = 'v1'`,
  `getTermsStatus()` and `acceptTerms(version)` mirror the real RPCs:
  students start unaccepted, a wrong version is rejected
  ("no longer current"), staff report `accepted: false` and cannot
  accept. Seeded students and the legacy shared-code cohort
  (sign-in with a `max_students: null` code such as `DEMO-1234`) are
  pre-accepted in this demo store so pre-v4 flows and existing tests
  keep working; personal-code students must accept explicitly.
  `getDocumentAccess` refuses an unaccepted student with an error
  whose message starts with `terms_required` (staff exempt), and
  `isTermsRequiredError(error)` is exported for the same check the
  real `portalApi` performs.
- **View codes in `DocumentAccess`** — every `getDocumentAccess`
  generates a fresh unique 8-character code from
  `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (crypto RNG with rejection
  sampling, collision retry, counter fallback), passes it to the
  shared `stampPdf` as `viewCode`, and returns it as
  `watermark.viewCode`, alongside the unchanged name/email watermark
  and PDF bytes. Stamp failures still fail closed with the generic
  message and never return unstamped bytes.

### Tests

- `portalMock.test.ts`: all pre-existing tests kept verbatim; one
  appended describe covers personal-code binding/capacity, shared
  code counting, the terms gate for a personal-code student, the
  Sara device warning + reset flow, batch creation, and staff view
  codes.
- `abuseControls.test.ts` (new, 60+ assertions): bound-email and
  `max_students` enforcement (including a 2-seat shared-cap code),
  creation validation, list mapping with no plaintext leakage, batch
  success/failure/duplicate/300-row/expiry rules and activity-log
  hygiene (no codes or emails in `staff_action` detail), the
  4th-device warning boundary (no warning at devices 1–3, warning at
  4 and 5 with exact counts, driven by stubbed user agents), staff
  sign-ins never warning, reset semantics (count returned, list
  emptied, warning cleared, student forbidden, unknown user
  rejected), the `device_limit` violation event, terms
  accept/reject/exempt flows, view-code format + uniqueness across
  repeated opens, and the unchanged `studentLogin`/`staffLogin`
  `void` compatibility plus turnstile-token tolerance in mock mode.

## Edge cases handled

- **Race-free capacity check**: binding/capacity is evaluated before
  any mutation of the student row, so a failed sign-in never consumes
  a seat; an already-bound student never consumes a second seat.
- **Batch duplicates**: duplicate detection is case-insensitive on
  normalized emails and scoped to the batch plus already-bound
  emails; the first valid row wins, later rows fail individually.
- **Same-millisecond resets**: visibility after a reset uses the
  snapshot `login_count` comparison, not timestamps alone, so a
  device re-used in the same millisecond as the reset reappears
  correctly while untouched devices stay hidden.
- **Owner hiding**: device lists and stats still go through the
  activity store's visibility rules (council never sees owner
  devices; `listUserDevices(owner)` returns `[]` for council).
- **No secret leakage**: plain codes appear only in the
  `createAccessCode`/`createAccessCodesBatch` return values; lists,
  error messages and activity details never contain them (asserted
  in tests).
- **Revoked/inactive students**: unchanged — generic failure at
  sign-in, session-expired errors on document access, and the
  activity actor treats them as anonymous for tracking.
- **View-code collisions**: generation retries on the issued set and
  falls back to a counter-derived code; uniqueness holds for the
  life of the demo session.

## What another owner must do

- **n05 (`src/services/portalApi.ts`)**: delegate mock mode to these
  exact names — `signIn` (returning `SignInResult` through),
  `createAccessCode`, `createAccessCodesBatch`, `resetUserDevices`,
  `getTermsStatus`, `acceptTerms`, `isTermsRequiredError` — and keep
  `studentLogin`/`staffLogin` returning `void`. The mock
  `getDocumentAccess` already performs the terms check and returns
  `watermark.viewCode`; the real-mode grant→consume flow and header
  mapping stay in `portalApi`.
- **n03 (`_shared/stamp.ts`)**: `stampPdf` must accept
  `opts.viewCode?: string` (footer + metadata) — this mock passes it
  on every call.
- **n07 (AccessCodesPanel / StudentActivityDrawer)**: rely on
  `listAccessCodes()` fields `max_students`, `students_used`,
  `bound_email` and on `resetUserDevices` returning the deleted
  count; in mock mode a reset student re-signing in shows exactly
  one device afterwards.
- **n08 (App/Login/Terms)**: in mock mode, seeded and shared-code
  students arrive pre-accepted, so the `/terms` redirect only
  exercises for personal-code students; that is intentional demo
  behaviour, not a bug.
