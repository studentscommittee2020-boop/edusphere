# n04 — staff-admin (contract v4) audit note

Owner files: `supabase/functions/staff-admin/index.ts`, this note.
Scope: `create_access_code` with personal codes (HMAC lookup, no bcrypt),
`create_access_codes_batch`, `reset_user_devices`, `staff_action` logging
without secrets, owner/council permission rules, input validation
(email format, duplicates, max 300), per-item failure reporting.

## What was implemented

### `create_access_code { label, code?, expires_at?, max_students?, email? }`

- `max_students` resolution: an explicit value always wins (`null` =
  shared group code). When omitted, it defaults to `1` if `email` is
  given, otherwise `null`. `email` is also accepted under the alias
  `bound_email`. Explicit values must be a safe integer in
  `1..100000`, otherwise `400`.
- Email is normalised (trim + lowercase) and validated by the existing
  strict email pattern/length/control-char rules; invalid → `400`
  "A valid email is required."
- Personal codes (`max_students` not null):
  - Plain code is generated (`XXXX-XXXX-XXXX`, 12 chars from the
    contract alphabet, rejection-sampled) when `code` is absent; a
    supplied code is validated (10–72 printable) and normalised with
    `upper(trim(...))`.
  - Stored **only** as `code_lookup = hex(HMAC-SHA256(ACCESS_CODE_PEPPER, upper(trim(code))))`
    (`code_hash = null`, `max_students` and `bound_email` set). No bcrypt.
  - Duplicate plain code is checked with `verify_access_code_lookup`
    before insert and survives the race via the unique `code_lookup`
    index (SQLSTATE `23505` → `409`). Generated codes retry with a fresh
    code up to 3 attempts before failing `500`.
  - An active, unexpired code already bound to the same email → `409`
    "An access code for that email already exists." Expired/deactivated
    codes do not block reissue.
  - A hand-supplied personal code that reuses a live shared code's
    plaintext → `409` (student-login resolves lookups first, so the
    collision would shadow the shared code).
  - Missing/short pepper (< 16 chars, deployment guidance 32+ bytes)
    fails closed with `500` before any insert; never falls back to bcrypt.
- Shared/legacy codes (`max_students = null`): unchanged bcrypt path
  (`code_lookup = null`), including the existing
  `verify_access_code` duplicate check. When a pepper is configured the
  plaintext is also checked against `verify_access_code_lookup` so a
  shared code cannot shadow an existing personal code.
- Response `200` (unchanged status): `{ id, label, code, max_students,
  bound_email, email, expires_at }`. `email` mirrors `bound_email` so
  either field name works for the client mapper. Plain code returned
  once, `Cache-Control: no-store` (existing `json()` wrapper).

### `create_access_codes_batch { items: [{ name, email }], expires_at? }`

- Hard limits: `items` must be an array of 1–300 entries, otherwise
  whole-request `400`. Body cap raised 16 KB → 512 KB (still enforced
  while streaming) because 300 bounded rows legitimately exceed 16 KB.
- `expires_at` validated once for the whole batch (same messages as
  single create); pepper validated before any insert (fail-closed `500`,
  no partial batch of unusable rows).
- Pass 1 (no writes): per-item validation — record shape, email format,
  name 1–120 chars after control-strip (label = student name),
  within-batch duplicate emails (case-insensitive; first occurrence
  wins, later ones fail). `full_name`/`label` accepted as name aliases.
- Pass 2 (no writes): one chunked (100/request) lookup of active,
  unexpired `bound_email` rows for all surviving candidates. Lookup
  failure aborts the whole batch with `500` before inserting anything;
  emails that already have a live code fail per-item.
- Pass 3: each survivor gets a generated personal code
  (`max_students = 1`, `bound_email = email`, `code_hash = null`,
  `code_lookup` only) inserted independently. Unique-violation retries
  with a fresh code (max 3 attempts); any other failure is reported for
  that row only and the batch continues.
- Response `200 { created: CreatedAccessCode[], failed: [{ email, error }] }`
  with failures re-sorted into input order. Failed-row emails echo the
  caller's own input (normalised when valid, control-stripped/truncated
  when not) — never a generated code.

### `reset_user_devices { user_id }` (council and owner)

- Validates uuid → `400`. Staff targets (any `user_roles` row, including
  the hidden owner) → generic `403` permission error that does not
  confirm the account's role. Unknown student → `404`.
- Calls the service-role RPC `reset_user_devices(p_user_id)` and
  validates its integer result before claiming success; RPC failure or a
  non-integer result → `500`. Response `200 { deleted: n }`.

### Logging, permissions, preserved behaviour

- Every successful mutating action logs one `staff_action` row via the
  existing `logStaffAction`/`logActivity` path (device facts from the
  request headers, `waitUntil` when available): `create_access_code`
  (target = new code id), `create_access_codes_batch`
  (detail `{ action, created, failed }` counts only),
  `reset_user_devices` (target = student uuid), plus the pre-existing
  `set_access_code_active`, `set_student_status`, `create_council`,
  `remove_council`. No detail ever contains an access code, a password,
  or a target email; errors log sanitised codes only.
- Permission gates unchanged: caller must be an unbanned `council` or
  `owner` (fail-closed ban lookup); `create_council`/`remove_council`
  remain owner-only; `list_council` stays staff read-only returning
  council rows only (owner never exposed, contract v3.9); all other
  actions in those roles are unchanged, including revoke-ban/rollback
  in `set_student_status` and orphan-cleanup in `create_council`.
- All responses remain `Cache-Control: no-store` JSON with the shared
  CORS handling; unknown action → `400`; no `any`, no TODOs.

## Edge cases handled

- Double submit of a single personal create: active-bound-email
  pre-check + lookup pre-check + unique index backstop (`409`, no
  second usable code from the sequential path).
- Batch containing the same email twice, an invalid email, a
  control-char-only name, a non-record item, or an email with a live
  code: each fails per-item with a readable reason; valid rows still
  succeed; the `failed` list preserves input order.
- Batch of 301 items / non-array `items` / empty array: whole-request
  `400`, nothing inserted. Oversized bodies: `413` while streaming.
- Pepper unset/short in an environment where personal codes are
  requested: `500`, nothing inserted (shared codes still work).
- Generated-code collision with an existing lookup: retried with a new
  code (single create and batch), never returned to the council.
- Expired/deactivated bound code for the same email: reissue allowed.
- `max_students` given as string/float/0/negative/huge: `400`.
  `max_students: null` with an email: stored as a bound shared code
  (bcrypt), honouring the explicit caller value.
- Reset called on the owner, a council account, a non-student, or a
  malformed id: `403`/`404`/`400` respectively, no device rows touched.
- HMAC normalisation (`upper(trim())`) matches student-login exactly,
  so case/padding differences in what the student types still resolve.

## Known residual risks (for the integrator / DB owner)

1. **Concurrent duplicate bound emails.** The active-bound-email check
   is a pre-check, not a transaction: two simultaneous requests for the
   same email (double-click race across two sessions, or single +
   batch in parallel) can both pass it, and the only DB uniqueness is
   on `code_lookup`, so two different live codes could end up bound to
   one email. Closing this needs a DB-side constraint from migration
   107's owner, e.g. a partial unique index on
   `access_codes(bound_email) WHERE bound_email IS NOT NULL AND active`.
   Sequential double submits (the realistic case) are fully blocked.
2. **Pepper rotation breaks personal codes.** Stored lookups are HMACs
   under the current pepper; rotating `ACCESS_CODE_PEPPER` orphans every
   personal code at once. Treat the pepper as a permanent secret:
   losing it means reissuing all personal codes.
3. Shared-code plaintext reuse of an *expired/deactivated* personal code
   is not detectable by lookup (the RPC only returns active codes);
   impact is nil because login only accepts active codes.

## What other owners must do

- **n01 (migration 107):** this function requires, before deploy, the
  `max_students` / `bound_email` / `code_lookup` columns (nullable
  `code_hash`), the `uq_access_codes_lookup` unique index,
  `verify_access_code_lookup(text)`, `reset_user_devices(uuid)`, and
  `verify_access_code` restricted to `code_lookup IS NULL` rows — all as
  specified in contract v4.2. Deploy the migration before this function
  version (inserts select the new columns).
- **Deploy/env owner:** set `ACCESS_CODE_PEPPER` (random, 32+ bytes) as a
  Supabase Edge Function secret wherever personal codes will be used;
  never commit it; do not rotate it without reissuing personal codes.
- **n02 (student-login):** normalisation for `code_lookup` must stay
  exactly `upper(trim(code))` to match `computeCodeLookup` here.
- **n05 (portalApi) / n06 (portalMock):** call actions
  `create_access_codes_batch` (`{ items: [{ name, email }], expires_at? }`
  → `{ created, failed }`, `created[]` shaped like the single-create
  response) and `reset_user_devices` (`{ user_id }` → `{ deleted }`);
  mirror the 300-item cap, duplicate rejection, per-item failures, and
  HMAC-lookup-only storage in the mock (mock must not bcrypt personal
  codes either if it asserts stored shape).
- **n07 (AccessCodesPanel / drawer):** send `x-device-id`/`x-session-id`
  headers as already required; generated personal codes may be shown
  once and downloaded as CSV from the browser as specced.

## Verification

UNVERIFIED: no typecheck, Deno check, or e2e run was possible in this
headless batch (no command execution). The integrator must run, at
minimum:

- `deno check supabase/functions/staff-admin/index.ts` (or the repo's
  edge typecheck) — expect clean, no `any` errors.
- Repo typecheck + vitest (`npm run typecheck`, `npx vitest run`) to
  confirm no client contract regressions.
- Against a local Supabase with migration 107 applied and
  `ACCESS_CODE_PEPPER` set: create a personal code (assert
  `code_hash IS NULL`, `code_lookup` = expected HMAC hex,
  `max_students = 1`, `bound_email` set, plaintext absent from logs);
  recreate for the same email (expect `409`); create a shared code
  (assert bcrypt hash, `code_lookup IS NULL`); run a 300-item batch
  with one duplicate, one invalid email, one pre-bound email (expect
  297 created / 3 failed in input order); run a 301-item batch (expect
  `400`, no rows); reset a student's devices twice (expect
  `{deleted: n}` then `{deleted: 0}`); confirm one `staff_action` row
  per successful action with no code/password/email in `detail`.
