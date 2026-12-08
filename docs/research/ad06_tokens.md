# AD06 — Session, Token and Delivery Design

## 1. Verdict

1. Nothing delivered to a browser can truly stop a determined student saving it: they get the bytes or the rendered page on their own device.
2. Your current edge-stamped, no-signed-URL design is the right deterrent: it stops clean-file forwarding and traces leaks, but is theatre against DevTools, a proxy, or a screenshot.
3. Add a short-lived, scoped delivery grant and a session-revocation check for the document endpoint; do not buy that as prevention, buy it as replay-window reduction and audit.
4. Signed URLs and browser Cache API caching of stamped PDFs would make things worse — bearer links and cross-user leakage on shared phones.
5. Per-page encrypted streaming is the only step that raises attacker effort, at high mobile/complexity cost; defer it until measured abuse justifies it.

## 2. Techniques ranked by value-for-effort

### 1. Per-request server-stamped PDF from an edge function, no signed URLs — keep

**How:** `get-document` downloads the private object with the service role, stamps name+email, returns bytes with `Cache-Control: no-store`; pdf.js renders them to canvas, plus the CSS overlay in `WatermarkedPdf.tsx`. pdf.js's display layer is an API to parse and render a binary PDF in the browser [https://mozilla.github.io/pdf.js/getting_started/].
**Stops:** casual forwarding of a clean file; anonymous download; “send me the link” sharing. Every leaked copy is attributable.
**Bypass:** determined attacker saves the response `ArrayBuffer` (Network tab, `fetch` interceptor, or by calling `getDocument` themselves), removes/ignores the overlay, or screenshots the canvas. The stamp survives screenshots and saved stamped bytes; it does not survive cropping/redrawing, and it never prevents capture.
**Mobile:** already works; whole-file delivery is actually kind to weak connections vs many round trips.
**Cost/privacy:** reuses existing Edge Function + pdf-lib; CPU per stamp scales with views. Stamping name+email on every page is personal data in the artefact — minimise retention of view logs containing it.

### 2. One-time, short-lived, scoped delivery token in front of the PDF — add, with retry grace

**How:** client mints an opaque token (≥128 bits entropy, per OWASP session-token guidance [https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html]) bound to user + document + `session_id` + device, expires in ~5 minutes, stored server-side only as a SHA-256 hash — OWASP recommends storing a one-way verifier, not the reusable token itself [https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html]. `get-document` consumes it atomically.
**Stops:** replay of a captured request hours later, token fixation, using one student's request URL for another document/account.
**Bypass:** the legitimate holder uses their own token once and saves the response — one-time tokens do not stop first-use exfiltration. They shrink the replay window, nothing more.
**Mobile:** strict one-use will break reloads, pdf.js retries and flaky networks; allow re-presentation by the *same* session/device within a short grace window, then expire. Cost is one extra Postgres read/update per view — negligible vs stamping.

### 3. Session/JWT hardening: revocation check, device signals, soft concurrency limits

**How:** keep Supabase's default 1-hour access token; for `get-document` only, check the JWT's `session_id` still exists in `auth.sessions` — Supabase documents exactly this as the way to ensure a token cannot be used after sign-out, for “the most sensitive actions” [https://supabase.com/docs/guides/auth/sessions.md]. Log `session_id` + device-id hash per view and flag (not instantly ban) >2–3 concurrent devices.
**Stops:** continued use after logout/ban, casual credential sharing across many phones.
**Bypass:** attacker uses their *own* account, or steals a live session; Supabase itself notes refresh-token reuse detection “does not guard against the case where a user's session is stolen from their device” [https://supabase.com/docs/guides/auth/sessions.md]. A copied device cookie is just a copied cookie.
**Reality check:** by default Supabase sessions “last indefinitely” with “an unlimited number of active sessions on as many devices” [https://supabase.com/docs/guides/auth/sessions.md]; single-session/time-box/inactivity limits are **Pro-plan** features, are only enforced at refresh, and effective lifetime is “timeout plus JWT expiration” [https://supabase.com/docs/guides/auth/sessions.md]. Don't shorten JWTs below 5 minutes — Supabase warns about refresh load and clock skew on user devices [https://supabase.com/docs/guides/auth/sessions.md]. OWASP likewise warns a JWT deny-list means sessions are no longer stateless [https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet.html].
**Mobile/false positives:** shared family phones, a student with phone + laptop + library PC, iOS clearing cookies — treat device count as a risk signal for manual review, never a hard lockout. Storing IP/device identifiers: hash them, set a short retention, disclose in the privacy notice.

### 4. Supabase signed URLs for the library bucket — reject for stamped documents

**How:** storage offers “time-limited signed URLs” to share files from private buckets without making them public [https://supabase.com/docs/guides/storage].
**Why worse here:** the URL is a bearer credential — anyone holding it has the file until expiry, it cannot carry a per-user stamp (same bytes for everyone), and revoking one leak means rotating URLs for all. That defeats your core attribution design. Fine for public marketing assets; wrong for paid exams. (The specific signed-URLs guide page returned 404 when fetched; this rests on the storage guide above.)

### 5. Streaming encrypted chunks / per-page encrypted renditions — real effort, defer

**How (pattern, unverified for specific vendors):** server splits the document into encrypted page renditions; a license check issues a short-lived decryption key per session; the client fetches/decrypts one page at a time and renders to canvas, never holding the whole plaintext file. *No fetched source verifying Adobe/VitalSource internals was obtained in this round — search returned no results (unverified); treat this as an architecture pattern, not a vendor claim.*
**Stops:** bulk URL forwarding and trivial “save the PDF” — there is no single file to save.
**Bypass:** determined attacker decrypts each page as the client does and saves page images, or screenshots. Raises effort from minutes to an evening; does not create prevention.
**Mobile/cost:** many requests on weak connections, per-page crypto CPU/battery, range/resume complexity, and a custom protocol replacing one `pdf-lib` stamp + one fetch. Highest cost in the list for a marginal gain over stamping. Revisit only if measured leaks come from bulk scraping, not screenshots.

### 6. Caching: network cache safety yes, browser Cache API for PDFs no

**Network:** Cloudflare “does not cache” a response whose `Cache-Control` is `private, no-store, no-cache, or max-age=0`, or that sets a cookie [https://developers.cloudflare.com/cache/concepts/default-cache-behavior/] — your current headers are safe, keep them on *every* path including errors. Note PDFs are a default-cached extension and 200s get a 120-minute edge TTL when no directive is present [https://developers.cloudflare.com/cache/concepts/default-cache-behavior/], so one dropped header = cross-user cache poisoning. In Workers, the Cache API is keyed by request and per-datacentre [https://developers.cloudflare.com/workers/runtime-apis/cache/]; never `cache.put` a stamped response under a document-only key.
**Browser Cache API:** entries “do not expire unless deleted” and the API “doesn't honor HTTP caching headers” [https://developer.mozilla.org/en-US/docs/Web/API/Cache], and any script on the origin can read `CacheStorage` [https://developer.mozilla.org/en-US/docs/Web/API/CacheStorage]. On a shared phone, the next student (or anyone with DevTools) can extract the previous student's stamped PDF. **Decision: never store stamped PDFs in CacheStorage; keep them in memory only.** If offline re-view is ever required, encrypt at rest with a per-user key and wipe on logout/user-switch — acknowledging it remains extractable by the device owner.

## 3. Recommendation for this stack

Keep the current pipeline; add grants + sensitive-action session check; add no signed URLs and no PDF caching.

- **New table `delivery_grants`:** `id uuid PK`, `token_hash bytea UNIQUE` (SHA-256 of opaque token), `user_id`, `doc_id`, `session_id` (from JWT claim), `device_hash`, `expires_at` (now+5min), `consumed_at`, `view_id`. Index on `token_hash`; nightly delete expired rows.
- **New endpoint `POST /functions/v1/mint-delivery` {docId}:** authenticated; checks entitlement/ban; inserts grant; returns `{token, expiresAt}` once. Never return `storage_path`.
- **Modify `supabase/functions/get-document/index.ts`:** require grant; atomic `UPDATE delivery_grants SET consumed_at=now() WHERE token_hash=$1 AND consumed_at IS NULL AND expires_at>now() AND user_id=$jwtSub AND session_id=$jwtSession RETURNING doc_id` (allow same-session retry within 60s grace for mobile reloads); verify `session_id` row exists in `auth.sessions`; then existing stamp flow, `Cache-Control: no-store`, `Vary: Origin, Authorization`, record `document_views` with `session_id`+device hash.
- **Client:** `WatermarkedPdf` keeps receiving in-memory `ArrayBuffer` only; service worker excludes `/functions/v1/get-document` and `/mint-delivery` from caching and deletes any legacy view caches on logout or account switch; keep overlay + deterrents as casual-user friction only.
- **Concurrency:** nightly/diurnal flag job over `document_views`: distinct `session_id`/device per user per 24h > 3 → abuse flag for review; do not enable hard single-session (Pro-only per Supabase docs above [https://supabase.com/docs/guides/auth/sessions.md]).

## 4. Risks, false positives, measurements

**False positives that hurt honest students:** shared devices and family phones (previous student's cache/session residue); iOS Safari cookie clearing masquerading as a “new device”; carrier CGNAT making many students share one IP — never flag on IP alone; clock skew expiring grants/JWTs mid-load (why Supabase warns against <5-minute tokens [https://supabase.com/docs/guides/auth/sessions.md]); refresh-token reuse grace (10s default [https://supabase.com/docs/guides/auth/sessions.md]) interacting with page reloads. Every automated flag needs a human-review path and a fast unbanning route before exams.
**Measure:** mint→consume failure/expiry rate by network/device; reloads per view; distinct devices/sessions per user distribution (flag the tail, not the median); views/user/hour vs the 120 quota; confirmed leaked copies and whether the stamp identified the source; support tickets citing lockouts, overturn rate on abuse flags; Edge Function CPU/time per stamp at peak. If median honest use shows 2 devices, a limit of 2 is a support disaster, not security.
**Legal/privacy:** device/IP/session identifiers are personal data — hash at rest, short retention, no raw tokens logged; the stamped name+email must be disclosed to students at purchase.

## 5. Sources

- https://supabase.com/docs/guides/auth/sessions.md — default unlimited/indefinite sessions; 5min–1h access tokens; Pro-only session limits enforced at refresh; session_id revocation check for sensitive actions; reuse-detection limits.
- https://supabase.com/docs/guides/storage — signed URLs are time-limited sharing from private buckets (bearer-link weakness for stamped content).
- https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html — token entropy and storing hashed verifiers instead of reusable tokens.
- https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet.html — revocation deny-lists undermine stateless JWT sessions.
- https://developers.cloudflare.com/cache/concepts/default-cache-behavior/ — no-store/private/Set-Cookie are not cached; PDFs default-cached with 120m TTL absent directives.
- https://developers.cloudflare.com/workers/runtime-apis/cache/ — Workers Cache API keyed by request, per-datacentre, Set-Cookie responses never cached.
- https://developer.mozilla.org/en-US/docs/Web/API/Cache — Cache entries do not expire unless deleted; HTTP cache headers are not honored. https://developer.mozilla.org/en-US/docs/Web/API/CacheStorage — origin scripts can open/read/delete named caches (shared-device extraction risk).
- https://mozilla.github.io/pdf.js/getting_started/ — pdf.js display layer renders binary PDFs in-browser (bytes necessarily reach the client).
- Not fetched (404 / no search results): Supabase signed-URLs guide page; any Adobe/VitalSource delivery documentation — vendor DRM claims above are marked unverified.

Researched: 2026-12-08
