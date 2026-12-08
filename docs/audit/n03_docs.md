# n03 audit — get-document grant/consume flow + stamp view serial

## Files owned and changed

- `supabase/functions/get-document/index.ts` — delivery grant + consume flow (contract v4.3), terms gate, velocity throttle, per-view serial insertion, response headers.
- `supabase/functions/_shared/stamp.ts` — `stampPdf` accepts `opts.viewCode?`; footer `· Ref <code>`, Keywords metadata, custom `PortalViewCode` info entry. All previous behaviour preserved when the code is absent.
- `src/test/stamp.test.ts` — every pre-existing test kept verbatim; new tests for the view serial (footer via a capturing fake lib, Keywords + custom info entry via real pdf-lib reload, and no-view-code backward compatibility).
- This note.

## What was implemented

### `get-document` (contract v4.1.5/6, v4.3)

- Body discrimination is strict: `{ document_id, action: "grant" }` (grant) or `{ document_id, grant_id }` (consume). Everything else — old single-call shape, `action` present with `grant_id`, unknown actions, missing/invalid ids — returns `400 { error: "Invalid request." }`. Oversized bodies still return 413 before auth.
- Check order for both modes: auth (`getCaller`, 401 `Sign in first.`) → role (`getRole`, which uses `student_access_active`; unknown/revoked/inactive-code users get the generic 403) → ban check (fail-closed `banned_until`, plus lookup failure = banned) → terms (students only, `student_terms_accepted(p_user_id)`; `false` → `403 { error: "Accept the terms first.", code: "terms_required" }`, rpc error → 500 fail-closed; staff exempt) → mode-specific checks.
- Grant mode only: hourly quota (existing 120 `document_views`/hour count, applied to every role, → 429 `Too many documents opened. Try again later.`), then velocity (students only, `recent_distinct_docs(p_user, p_minutes=10)`; at 15 or more distinct documents → 429 `You are opening documents very quickly. Wait a few minutes and try again.` plus a `logActivity` row `event=violation`, `severity=2`, `detail={kind:"velocity", distinct_documents, window_minutes:10}` with device columns; rpc error/invalid count → 500 fail-closed), then document existence (404 `Document not found.` / 500 on load error or missing `storage_path`), then `issue_delivery_grant(p_user, p_doc, p_device, p_ttl_seconds=60)` → `200 { grant_id, expires_in: 60 }`. No view is recorded and no `doc_view` activity is logged in grant mode.
- Consume mode: `consume_delivery_grant(p_grant, p_user, p_doc, p_device)` from `x-device-id`/request device facts. Rpc error → 500; anything other than `true` (missing, expired, already used, user/document/device mismatch) → `403 { error: "Open the document again." }`. The atomic single-use guarantee itself lives in the database function.
- After consumption: document load, watermark identity (student row re-checked `status = active` at stamp time; staff use `user_metadata` display name with email fallback), then the `document_views` row is inserted FIRST with a fresh `view_code`. Serials are 8 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, generated locally with rejection sampling over `crypto.getRandomValues` (no modulo bias, no predictable PRNG) — the same alphabet as the database `new_view_code()` helper. Insertion retries with a fresh serial only on unique violation (`23505`), up to 5 attempts total; other insert errors and exhausted retries return the generic 500.
- Download (50 MiB cap, checked on both the blob size and the buffered bytes), then `stampPdf(..., { viewCode })`. Stamping failure → 500 and the unstamped bytes are never returned (fail closed, as before). The `doc_view` activity row (v3) is logged only after a successful stamp, via `waitUntil` when available, and never blocks the response.
- Success response: `200 application/pdf`, `Cache-Control: no-store`, `X-Doc-Title`/`X-Doc-Kind`/`X-Watermark` as before, plus `X-View-Code: <serial>` with `Access-Control-Expose-Headers` extended to include it, and `Content-Length`. `buildStampedPdfHeaders` gained an optional `viewCode` input and emits the header only when one is supplied, so existing callers are unchanged.

### `stamp.ts` (contract v4.1.2, v4.3)

- `StampPdfOptions.viewCode?: string`. The value is WinAnsi-sanitized, trimmed, internal whitespace removed and capped at 64 characters; empty/absent stamps byte-for-byte as before (footer without `Ref`, Keywords exactly `["portal-stamp"]`).
- Footer line becomes `Licensed to <name> <email> · <YYYY-MM-DD> · not for distribution · Ref <code>`; the existing footer font-shrink logic absorbs the longer line.
- Metadata: Keywords become `["portal-stamp", <code>]`, and the serial is written under the custom info key `PortalViewCode`. pdf-lib has no public custom-metadata setter, so the entry is written through the document's info-dict accessor when the injected module exposes one (both the npm and esm.sh builds do), falling back to resolving the trailer `Info` reference via the document context; structural narrowing only, no `any`. A minimal injected implementation without those internals still gets the footer + Keywords representation.
- Title/Subject/Producer behaviour is unchanged.

## Edge cases handled

- Replay/double-submit: a grant is consumed by one atomic database update; a second consume (sequential or concurrent) receives `false` → 403. A client retry after a lost response must request a fresh grant — by design.
- Expired, cross-user, cross-document and cross-device grants all collapse to the same 403 `Open the document again.` (no oracle about which check failed). Device binding uses the validated `x-device-id`; when neither call carries a device id the database contract permits the consume (grant and consume are still bound to user + document + 60 s TTL).
- Terms are re-checked on consume, so acceptance/version changes between grant and consume are honoured; staff never hit the terms rpc.
- Velocity semantics chosen: the check runs before issuing, so the 16th distinct document inside 10 minutes is refused (count ≥ 15 → 429). It applies to students only (staff remain under the 120/hour quota). Every refused attempt writes its own severity-2 violation row; logging failure never changes the 429.
- Race between role resolution and stamping: a student revoked mid-request is re-checked against the `students` row before the view insert and receives the generic 403.
- Insert-first ordering (per contract) means a download or stamp failure after the insert leaves a counted view row with no delivered bytes, and the grant is already burned. This is deliberate: the serial exists before stamping because it is stamped into the copy. Quota therefore counts failed deliveries too.
- Serial collision: practically unreachable at portal scale (~31^8 space), but retried with a fresh serial up to 5 attempts; a non-uniqueness insert error is never retried.
- All rpc failures (terms, velocity count, grant issue/consume) fail closed with the generic 500 prepare message and log only the sanitised error code — no codes, tokens, device ids or emails are logged, and no new error detail is leaked in responses.
- Velocity count parsing tolerates numeric strings from PostgREST but refuses missing/non-finite/negative values with a 500 rather than guessing.

## Tests

`src/test/stamp.test.ts` keeps all five pre-existing tests unchanged and adds four:

- Capturing fake lib: footer text is exactly `… · not for distribution · Ref ABCD2345` (serial trimmed), Keywords are `["portal-stamp", "ABCD2345"]`, and no diagonal watermark tile carries the serial.
- Capturing fake lib without a view code: footer and Keywords are identical to the pre-v4 behaviour.
- Real pdf-lib: reload shows the serial in Keywords and readable under the `PortalViewCode` info entry, with Title/Subject/Producer untouched.
- Real pdf-lib without a view code: Keywords are exactly `portal-stamp` and no custom entry exists.

Not executed in this batch (headless): the integrator must run the vitest suite, `deno check` (or the repo typecheck) over the edge functions, and a local Supabase integration pass against migration 107 — grant happy path, double-consume, expired grant, wrong device/user/document, terms gate, velocity at 15 distinct grants, quota, and a stamp-failure 500. Treat those as UNVERIFIED until run.

## What other owners must do / assumptions to confirm

- **n01 (migration 107):** the function depends on exact rpc names/parameters: `student_terms_accepted(p_user_id)`, `recent_distinct_docs(p_user, p_minutes)`, `issue_delivery_grant(p_user, p_doc, p_device, p_ttl_seconds)`, `consume_delivery_grant(p_grant, p_user, p_doc, p_device)`, plus `document_views.view_code` with its unique index. Serials are generated in the edge function with the same alphabet as `new_view_code()`; if the product wants the database helper called instead, swap `generateViewCode()` for the rpc — the retry loop is already shaped for it.
- **n05 (portalApi):** `getDocumentAccess` must perform grant then consume with the same `x-device-id`/`x-session-id` headers on both calls, map `X-View-Code` into `DocumentAccess.watermark.viewCode`, surface `terms_required` (message prefix) for routing to `/terms`, and not auto-retry a failed consume with a new grant silently (that would burn velocity budget).
- **n06 (portalMock):** mirror the two-call semantics in mock mode or deliberately bypass them; if the mock stamps with `stampPdf`, passing a `viewCode` is optional and safe either way.
- **n08/n09 (UI/viewer):** display `Ref <viewCode>` supplied via `DocumentAccess`; nothing in the viewer needs to change server-side.
- **Product confirm (velocity):** two judgement calls are flagged for the owner — threshold semantics are "15 allowed, 16th refused" (count checked before issuing), and the throttle applies to students only, staff being covered by the hourly quota. If either reading is wrong, the change is localised to the grant branch of `get-document/index.ts`.
- No new environment variables are required by these files (`ACCESS_CODE_PEPPER` and Turnstile belong to `student-login`/`staff-admin`).
