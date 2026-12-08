# Red-team audit r3 — document delivery (listing, grants, stamping, upload, delete)

Scope reviewed line by line: `functions/_lib/routes/documents.ts`,
`functions/_lib/grants.ts`, `functions/_lib/stamp.ts`,
`functions/_lib/routes/staffDocuments.ts`, against contract v2–v5.11
and the surrounding context files (`auth.ts`, `http.ts`, `validate.ts`,
`activity.ts`, `migrations/0001_init.sql`). Attacker model: a student
with a valid session sharing codes, a curious council member, an
anonymous scraper, a malicious or compromised file uploader, and a
holder of one stolen device/session. Status codes, messages and
response shapes for honest flows are unchanged; behaviour changes
only for attackers or malformed input.

## Attack register

| ID | Attack | Impact | Status | Where |
|---|---|---|---|---|
| D-01 | Quota bypass by pre-issuance: mint many grants while the hourly view count is low (quota was checked at grant time against `document_views` only, and open never re-checked), then spend them all inside their 60 s life. Same-document grants also evaded the velocity rule, which counts distinct documents. | Unlimited stamped copies per view code in a burst; defeats the 120/hour cap that backs abuse detection | Fixed | `documents.ts` `handleGrant` now counts delivered views + live unused grants; `handleOpen` re-checks the cap before consuming, and the view-row insert itself is conditional on the count. `grants.ts` `tryIssueGrant` enforces views+pending < cap atomically in one INSERT...SELECT. |
| D-02 | Concurrent grant/open races: parallel grant requests all pass a check-then-insert quota/velocity test before any row lands; parallel opens all pass a view-count test before any view row lands. | Cap overshoot proportional to parallelism (15 distinct docs/10 min and 120/hour both soft) | Fixed | `grants.ts` `tryIssueGrant` (quota and distinct-document limits inside the INSERT statement); `documents.ts` `handleOpen` conditional view insert (`INSERT...SELECT...WHERE count < cap`). Residual: a grant consumed in a race that fills the quota is burned and the caller gets the same 429 text — fail closed, honest impact only at the exact cap boundary. |
| D-03 | Grant replay / double-spend: present the same grant_id twice, sequentially or in parallel, to get two stamped PDFs from one grant. | Two copies under two view codes from one authorised open; breaks the single-use invariant | Verified sound, retained | `grants.ts` `consumeGrant` is one atomic `UPDATE...WHERE used_at IS NULL...RETURNING`; SQLite serialises it so exactly one caller wins, the loser gets 403 "Open the document again." Cross-user and cross-document presentation also fails (user_id and document_id are bound in the same statement). |
| D-04 | Device-binding bypass with a malformed device id: grants normalised device ids by trim/slice only, so an invalid presented id collapsed to NULL and satisfied the consume clause `(device_id IS NULL OR ? IS NULL OR device_id = ?)`. | A grant issued for one device consumable with garbage device input | Fixed | `grants.ts` `normalizePresentedDeviceId`: invalid non-empty ids become an unissuable sentinel ("invalid device" — the issued alphabet has no space, so no stored grant can equal it); `normalizeDeviceId` refuses non-alphabet ids at issue time. |
| D-05 | Device-binding bypass by omission: issue a grant with no device header, or consume with none, and the contract clause accepts any device for that (still same-user, 60 s, single-use) grant. | Weak binding only; attacker still needs the victim account's live session and the unguessable grant id | Accepted residual, not fixed | `grants.ts` `consumeGrant` keeps the v4.2 contract clause verbatim because honest clients/e2e may omit the header on one of the two calls. The session cookie remains the real credential; see "for another owner". |
| D-06 | Terms bypass: open a document as a student who never accepted terms, or get a grant while active and spend it after revocation. | Reading the library without accepting terms; revoked student keeping access through a pre-minted grant | Verified sound, retained | `documents.ts`: `assertTermsAccepted` runs before body parsing in both grant and open; `requireCaller` re-derives role/access per request (revoked student / dead code → 401 before either handler), and open re-checks `students.status`. Staff exemption is by contract. |
| D-07 | Velocity evasion by document churn counted on views instead of grants | Opening >15 distinct documents per 10 minutes | Verified sound, retained (+ race fixed in D-02) | Velocity counts distinct `delivery_grants` in the window (`recentDistinctDocs`), logs a severity-2 violation row, and is now also inside the atomic grant insert for students. |
| D-08 | Stamp resource exhaustion: a PDF with huge page dimensions (e.g. MediaBox 10^6 pt) makes the watermark tiling loops generate millions of positions per page; or thousands of pages make the per-page loop run unbounded inside the Worker CPU/memory limits. | Worker killed/OOM on open; one poisoned document denies service for every student who taps it and burns CPU budget | Fixed | `stamp.ts`: 50 MB input cap, 2,000-page cap, per-page position budget (early return in `watermarkPositions`), total-position budget across the document that throws (fail closed) instead of drawing a partial watermark. |
| D-09 | Identity-length exhaustion / header blowup: a DB name or email of unbounded length (DB checks only non-empty) is measured, drawn at every tile position, and echoed URI-encoded in `X-Watermark`; lone surrogates make `encodeURIComponent` throw (500 after the view was already recorded). | CPU/memory burn per open; availability loss for that student | Fixed | `documents.ts` `cleanWatermarkIdentity` (NFC, controls → space, lone surrogates → ?, 120/254 code-point caps) applied before stamping and headers; `stamp.ts` truncates name/email the same way before measuring/drawing. Honest names (≤80 chars by sign-in rules) are unaffected. |
| D-10 | PDF metadata injection: the Subject line was built from the raw email while the drawn watermark used the sanitized one. | Control characters / unencodable text in PDF metadata; inconsistent tracing claim vs pixels | Fixed | `stamp.ts` `setSubject` now uses the sanitized, truncated email. Title remains untouched per contract. |
| D-11 | Header injection through document fields: title/kind/watermark reach `X-Doc-Title`/`X-Doc-Kind`/`X-Watermark`. | Response splitting or spoofed headers if a title contained CR/LF | Verified sound + hardened | `documents.ts`: title goes through `encodeHeaderValue` (control/lone-surrogate cleanup + `encodeURIComponent`), kind must now be a contract enum value or the open fails closed 500, watermark values are the cleaned identity from D-09. Upload side already rejected controls via `cleanString`. |
| D-12 | Path traversal in upload: put `../`, absolute paths or a hostile filename into the R2 key via semester/track/title/filename. | Writing outside the four-segment key layout; overwriting unrelated objects | Verified sound, retained | `staffDocuments.ts`: semester is a strict pattern, track is an enum, the object name is 24 hex chars of SHA-256, and the client filename is never used. Listing/open/delete never accept a path from the client. Corrupt DB paths are refused by `isSafeStoragePath` in both open and delete (D-16). |
| D-13 | Upload memory exhaustion: a council/compromised account (or anyone able to reach the route behind a stolen council session) posts a giant or chunked multipart body; the handler buffered the whole file via `formData()`/`arrayBuffer()` before any size check that relied on the parsed File, and meta was parsed only after the file copy. | Worker OOM before validation; cost amplification in R2 | Partially fixed | `staffDocuments.ts`: declared `Content-Length` over 50 MB + 2 MB is rejected before `formData()`; meta JSON is length-capped (16 KB) and parsed/validated before the file bytes are copied; parsed byte length is still checked after read. Residual: a chunked body with no Content-Length is buffered by the platform multipart parser before route code runs — platform limit, see "for another owner". |
| D-14 | Junk/polyglot upload: a file starting with `%PDF-` but not a PDF is stored (magic-only check), pollutes the library, and then fails stamping for every student open (500). A real PDF polyglot header carries the marker plus active content. | Library integrity/availability; students hit errors | Partially fixed | `staffDocuments.ts` now also requires a `%%EOF` marker in the last 8 KB (same 400 message). Not a full parse by design: the contract specifies the magic-byte check, pdf-lib parsing at upload would reject files pdf.js tolerates but this portal stamps with pdf-lib anyway, and full validation risks breaking honest fixtures. Stamping failures at open still fail closed (no unstamped bytes). Parser-level decompression bombs inside a structurally valid PDF remain a residual of the pdf-lib parser itself. |
| D-15 | Delete vs re-upload race on the deterministic storage path: delete removes the row, then a concurrent re-upload of the same file inserts a new row for the same key and puts its object, then the deleter removes the R2 object under the live row. | Live document points at a missing object; every open 500s until someone re-uploads | Partially fixed | `staffDocuments.ts` `handleDelete` re-checks for a replacement row for the path before deleting the object and skips the R2 delete if one exists. Residual TOCTOU remains because D1 and R2 share no transaction; a complete fix needs per-upload unique keys, which changes the contract key format and the 409-dedup behaviour, so it is deferred deliberately. |
| D-16 | Poisoned `storage_path` row (written outside the upload route, e.g. via a future import bug) pointing at `../anything`, a URL, or a control-char key, then read by open or deleted by staff delete. | Reading/deleting arbitrary bucket keys, e.g. another document's object under a row the attacker controls | Fixed | `isSafeStoragePath` (length, no leading slash/backslash/scheme/controls, no empty/./.. segments) enforced in `documents.ts` open before `LIB.get` and in `staffDocuments.ts` delete before `LIB.delete`. Keys in the normal layout (and simple legacy test keys) pass. |
| D-17 | SQL injection / wildcard abuse in listing filters, including `search` pattern metacharacters (`%`, `_`, `\`) and unbounded limit/offset. | Data exfiltration beyond the listing, or expensive scans | Verified sound, retained | `documents.ts`: every clause is a fixed string with bound parameters; enums via `oneOf`, semester via strict pattern, `likeEscape` with `ESCAPE '\'`, limit ≤500 and offset ≤1,000,000 validated integers. `storage_path` and `uploaded_by` are never selected into responses. |
| D-18 | Student/anonymous access to staff document administration; probing document existence through delete. | Privilege escalation to delete library content | Verified sound, retained | `staffDocuments.ts` calls `requireCaller(env, req, ['council','owner'])` before the CSRF check and before any existence lookup in both upload and delete, so a student gets a uniform 403 for real and imaginary ids alike. IDs must also be UUIDs. |
| D-19 | Bidi/zero-width spoofing via document title or course (U+202E etc. survive `cleanString`, which only rejects C0/C1 controls). | A title that displays different text than it contains, shown to every student in the library | Fixed | `staffDocuments.ts` `cleanMetaText` strips invisible formatting characters and replaces lone surrogates for title and course (Arabic/French letters and marks that are visible text are untouched). |
| D-20 | Stamped-PDF response sniffing/caching via a browser or intermediary treating the bytes as HTML or caching them. | Content sniffing XSS context; a stamped copy served from cache to a different user/header context | Fixed (cache was already sound) | `documents.ts` open already sent `Cache-Control: no-store` with a fixed `application/pdf` type; added `X-Content-Type-Options: nosniff`. Bytes are a fresh `slice()` copy, never a shared buffer. |
| D-21 | View-code collision handling never retries because D1 reports the partial unique index by name (`uq_document_views_view_code`), not `document_views.view_code`. | Random 500s on open once collisions occur (birthday-bound at scale), possibly mistaken for an outage | Fixed | `documents.ts` `isViewCodeCollision` now matches `unique` + (`view_code` or `document_views`); still capped at 5 attempts and still fail-closed 500 afterwards. Probability per attempt is ~1 in 8.5×10^11 for the 31^8 space. |
| D-22 | Log injection / secret leakage through view rows, activity rows and console lines in the delivery paths. | Forged audit entries; codes/tokens in logs | Verified sound, retained | All `console.error` lines in owned files are static codes (no user input, no error messages). Activity rows carry ids and enum-ish metadata only; watermark identity is not logged beyond the resolved identity in `activity.ts`. Grant/view-code values appear only in the response to their owner. |
| D-23 | Document IDOR: any active student can open any listed document by guessing/enumerating ids. | — | By design, not a finding | The library is shared by product definition; listing already discloses every id to every active student, and staff may open the same viewer. Per-student ACLs do not exist in the contract. |
| D-24 | Viewer-protection bypass: a motivated student extracts the ArrayBuffer from devtools (or calls the API with curl) and saves the stamped PDF despite no download button. | Copying the document off-platform | Accepted residual (product design) | Delivery necessarily sends the bytes to the student's browser to render them; the control is the per-request stamp (name, email, date, view serial in pixels, footer, metadata) that traces the copy, which is the contract's stated model. Stronger prevention would require server-side rendering of page images — a different architecture, see "for another owner". |

## Notes on things verified sound (attacked, no change needed)

- Grant binding: user + document + optional device + expiry + single
  use, all in the consuming UPDATE; a grant for document A presented
  for document B, or by another user, consumes nothing (403).
- Open order: terms → quota → consume → document load → student
  re-check → view row → R2 read → magic check → stamp → bytes.
  Every failure before the stamp returns JSON; unstamped bytes have
  no path to the client.
- Listing surface: no `storage_path`, no uploader, no view counts;
  owner identity cannot appear (documents carry no owner field into
  responses and `uploaded_by` is never selected).
- Upload dedup race (existing behaviour kept): two concurrent
  identical uploads serialise on the unique `storage_path`; the
  loser returns the same 409 and does not roll back the shared
  object when the winner's row exists. Identical digest prefix
  means identical bytes up to SHA-256(96-bit) collision resistance.
- CSRF on state-changing delivery routes: `requireCaller` plus
  `assertSameSiteWrite` (custom header + origin + content-type)
  runs before body parsing in documents, and before `formData()`
  in staff upload.

## For another owner

- `functions/_lib/auth.ts` (`createSession` / `getCaller`): sessions
  store a `device_id` but no request is ever checked against it, and
  the session cookie is a pure bearer token — a stolen `es_session`
  cookie replays from any device/IP until expiry or revocation.
  Binding the session to the sign-in device (or at least alerting on
  device change) belongs to the auth owner; delivery cannot
  distinguish cookie theft from the legitimate device.
- `functions/_lib/device.ts` (`deviceFromRequest`): `x-device-id` /
  `x-session-id` and the sign-in `client` object are client-supplied
  and forgeable by any authenticated caller. The 3-device allowance,
  velocity attribution and the shared-device abuse flag can therefore
  be evaded (copy one approved id everywhere) or poisoned (present
  someone else's device id is impossible under your own user row,
  but rotating fresh ids self-triggers the allowance). Treated as a
  soft signal by the contract; flagging here because delivery
  device-binding inherits the same limitation.
- `functions/_lib/routes/documents.ts` listing (r3 owned, noted for
  the router owner): `GET /api/documents` has no per-user rate limit.
  At the stated scale (≤2,000 students, small catalogue) the indexed
  queries are cheap, but a shared-code scraper can paginate the
  whole catalogue; consider a router/WAF rate limit rather than a
  handler limit so the 155-check script's own listing bursts are
  unaffected.
- `functions/_lib/http.ts` (`handleError`): server-side log line
  includes the first 200 chars of the original error message.
  D1 errors should not echo bound values, but they are worth a
  second look by that owner for log-injection via crafted ids.
- Chunked upload bodies (platform): a multipart body without
  `Content-Length` is buffered by the Workers form-data parser
  before route code sees it; the pre-check in `staffDocuments.ts`
  covers declared lengths only. If upload abuse becomes a concern,
  the fix sits in front-door limits (WAF/request size), not here.
- Viewer files (`src/pages/DocumentViewer.tsx`,
  `src/components/WatermarkedPdf.tsx`, other owner): canvas
  rendering plus the second CSS watermark are deterrents only; the
  stamped bytes are the trace. Page-image server rendering would
  change the product's bandwidth/latency profile and is an
  architecture decision for the owner, not a delivery patch.
- `stamp.ts` parser residual (pdf-lib itself): a structurally valid
  PDF with a decompression bomb in object/xref streams can still
  make `PDFDocument.load` allocate heavily before any page-count
  check runs. Mitigations would be upload-time parsing with its
  own caps or a sandboxed parser service — both new architecture,
  flagged for the owner rather than half-fixed here.
