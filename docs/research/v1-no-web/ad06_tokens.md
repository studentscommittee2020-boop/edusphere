# AD06 — Session, Token and Delivery Design

## 1. Summary and verdict

1. **Keep per-request streamed stamped bytes; never issue Supabase signed URLs for library PDFs.** This is the only design that gives per-student attribution, audit, rate-limiting and instant revocation on every open.
2. **No token scheme stops the logged-in saver.** Anything pdf.js receives can be saved from DevTools, a modified client, or photographed; tokens only stop *other people* reusing access.
3. Highest value per effort: one-time short-lived delivery tokens bound to user + document + device, consumed atomically, with the existing server-side student-status check at mint time.
4. Device-binding and concurrent-session limits deter casual credential sharing; they are copyable by a determined attacker and will false-positive on shared phones, cleared cookies and second-hand devices.
5. Reject for now: shared-cache storage of stamped PDFs, client-side per-page encryption, and static request-signing secrets in JS — high cost/complexity, theatre against a determined attacker.

## 2. Techniques ranked by value-for-effort

### 1. Streamed stamped bytes from `get-document` (already built) — keep, do not regress to signed URLs
- **How:** Edge Function checks JWT, ban, role and `students.status`, downloads the private object with the service role, stamps name/email/date into the PDF, returns bytes with `Cache-Control: no-store`. No storage URL ever reaches the browser.
- **Stops:** Unauthenticated access; sharing a clean, unstamped file; revoking a student stops the *next* open immediately. A leaked copy names its owner.
- **Bypass:** The authorised student saves the stamped bytes (DevTools network response, modified `portalApi`, scripted fetch). Attribution after the fact is the defence, not prevention.
- **Why signed URLs are weaker:** a signed URL is a bearer capability — anyone, anywhere, until expiry, gets the *unstamped* original; it bypasses audit, rate limits and revocation, leaks via history/logs/`Referer`, and may be CDN-cacheable. Short expiry breaks slow stamping/downloads and range retries; long expiry widens the leak window.
- **Mobile/cost:** One POST and one stamped download per open; stamping CPU and storage→function egress per view are the real costs at scale (check current Supabase pricing/limits). No extra round-trips.
- **Privacy/legal:** Stamped copies contain the student's own name/email — appropriate for licensing, but say so in the privacy notice; do not put stamped bytes in shared caches (see §6).

### 2. One-time, short-lived delivery token (jti) — best incremental win
- **How:** After all authorisation checks, mint a random token (store only its hash) bound to user, document, device-binding hash and session, TTL ~90–120 seconds. The stream request presents it once; the server atomically marks it consumed (`UPDATE … WHERE consumed_at IS NULL`) and streams. A second use, or use after expiry, fails.
- **Stops:** Replay/share of a captured request (DevTools “copy as cURL”, HAR files, proxy logs become useless within minutes and after first use); token forwarding to friends; hung-over access after revocation beyond the TTL.
- **Bypass:** The legitimate holder uses it once and saves that response. It raises automation cost only if combined with per-page/per-chunk tokens (see §5), which weak-connection retries make painful.
- **Mobile/cost:** One extra small request per document open — acceptable. Do **not** make TTL cover completion of a large download on a weak connection; consume-at-stream-start, then let that response finish. Allow a fresh mint for a dropped connection without counting it as a new “view” (see §4).
- **Privacy/legal:** Store hashes, not raw tokens; retain consumed-token rows only as long as audit needs (e.g. weeks, your policy choice).

### 3. Device-bound session + soft concurrent-device limit — deters sharing, don't hard-ban
- **How:** Client already sends a device id. Upgrade it: a random per-install device secret (JS-set cookie and/or localStorage on the portal origin — note a cookie set by the Supabase origin is cross-site from Pages and may be blocked/partitioned on mobile Safari; verify transport before coding). Server stores `hash(device_secret)` per user; delivery tokens (§2) are bound to it. Login with a third distinct device in a window flags the account for council review rather than refusing sign-in.
- **Stops:** Casual “here's my login, use it on your phone” and copied-JWT-only use on another machine; gives council a real signal (distinct devices/week) instead of raw IPs.
- **Bypass:** Copy the device secret along with the JWT, or just run the real client. A software key in a browser the attacker controls is extractable; WebCrypto non-extractable keys raise the bar but the attacker can still ask the page to sign/use it (signing oracle) while logged in.
- **Mobile/cost:** Free computationally. iOS/private-mode cookie eviction, cache clearing and app updates mint “new devices” — hence soft limits only.
- **Privacy/legal:** A persistent device identifier is personal data. Disclose it, hash at rest, set a retention/deletion rule, wipe it on logout on shared devices. Do not add fingerprinting beyond this without a legal basis.

### 4. JWT lifetime and revocation propagation — short-ish access token, DB check at mint
- **How:** Supabase access JWTs are stateless: expiry is the *only* revocation for endpoints that trust the JWT alone. Current expiry/refresh settings are dashboard-configured — **check current settings; do not assume a value.** Recommendation: shortest practical access lifetime the dashboard allows (target 15–30 min if refresh is reliable), refresh-token rotation on, and — decisively — keep the per-open DB re-check (`students.status`, `banned_until`) in `get-document`, as today. Revocation then propagates at the next document open (seconds), not at JWT expiry.
- **Stops:** Long-lived stolen JWTs; revoked students re-opening documents; access-code rotation actually biting (rotation also needs the status check, since disabling a code does not kill existing sessions by itself).
- **Bypass:** Within token+TTL window, a revoked user whose target endpoint does *not* re-check status (library listing, any student-callable function trusting JWT only) keeps access until expiry. Audit those paths.
- **Mobile/cost:** Shorter JWTs mean more refresh calls and more mid-study 401s on flaky networks; silent-refresh failure must produce one clean retry/re-login, not a dead viewer. Per-open DB check is one indexed query — cheap versus stamping.
- **Privacy/legal:** Minimal. Keep `document_views`/activity retention bounded and stated.

### 5. Range / chunked streaming of the stamped PDF — a reliability feature, not a security one
- **How:** Stream endpoint honours `Range` (206) or plain chunked transfer; client fetches sequentially into memory (current `WatermarkedPdf` takes a full `ArrayBuffer` and copies it for pdf.js — no blob URL, good).
- **Stops:** Wasted re-downloads after drops on weak Lebanese mobile connections; enables progress UI. Security-wise: **deters only** — an attacker ranges the whole file just as easily.
- **Bypass:** Trivial; loop ranges. Per-page/per-chunk tokens plus sequential-progress checks raise scripting cost but punish honest retries and fast scrollers, and per-page *encrypted* delivery (AES-GCM keys shipped to the browser per page) is theatre: the key and plaintext live in the attacker's browser, hookable via `crypto.subtle`/canvas capture. It only defeats naive “curl the PDF URL” and passive cache readers.
- **Mobile/cost:** Many small requests = latency and radio wake-ups on 3G/4G; CPU cost of decrypting every page on low-end phones. Defer per-page encryption entirely; add Range/resume only to fix measured restart pain.
- **Privacy/legal:** Range responses must still be `no-store/private`; never let a range be served from shared cache keyed by document alone.

### 6. Cloudflare Cache API for stamped PDFs — reject
- **How it would work:** A Worker/Pages Function caches the stamped response under a key containing a hash of user+document+token-window, so users never collide.
- **Why reject:** Personalised bytes have near-zero cross-user hit rate; you'd pay storage/retention of identifiable PDFs on third-party edge disks, expand breach/sub-processor surface, and any key-construction bug leaks one student's stamped file to another — catastrophic and silent. Cache only static assets (already `immutable`).
- **Safe variant:** cache the *unstamped source* inside the function/trusted storage tier keyed by document id + version, stamp per request after auth. That saves storage→function egress/CPU re-download without ever exposing clean bytes. Measure stamp CPU first; only optimise if it is the measured bottleneck.
- **Mobile/cost:** A CF proxy adds a hop and per-request Worker costs (check current Cloudflare pricing). `Cache-Control: no-store` + sampling `cf-cache-status` on PDF responses is the cheap correctness check.

### 7. Static client request-signing / IP / User-Agent binding — theatre, reject
- **How proposed:** HMAC each request with a secret shipped in JS; or bind token to IP/UA seen at login.
- **Verdict:** Any secret in the bundle is extractable in minutes; IP binding breaks on carrier NAT, Wi-Fi↔mobile switching and shared networks (Lebanon CGNAT reality), UA is spoofable and changes on browser update. These stop nobody determined and lock out honest students. The only meaningful signing is §2's server-minted token, and optionally §3's per-device key — and even that is deterrence, not prevention.

## 3. Concrete recommendation for this stack

**Phase 1 (do now, small): keep the flow, add one-time delivery tokens and device binding.**
- New migration `102_delivery_tokens.sql`: `delivery_tokens(token_hash text pk, user_id uuid, document_id uuid, device_hash text, session_id text, expires_at timestamptz, consumed_at timestamptz, created_at timestamptz)` with index on `(user_id, expires_at)`; plus `student_devices(user_id uuid, device_hash text, first_seen_at, last_seen_at, seen_count int, primary key(user_id, device_hash))`. Enable RLS, service-role only.
- `supabase/functions/get-document/index.ts`: split into two modes on the same function (avoids config churn): `POST {document_id, purpose:"mint"}` runs today's checks (JWT, ban, role, student status, rate limit) → inserts token row (TTL 120s), returns `{jti, expires_at}` with `no-store`, inserts `document_views` **here** (once per mint that isn't a same-doc/device retry within 5 min). `{document_id, purpose:"stream"}` + `X-Delivery-Token` header: verify JWT still valid, atomically consume token, re-check student status/ban (cheap, closes the mint→stream revocation gap), stamp, stream as today. Fail closed on any mismatch — never fall back to unstamped bytes.
- `src/services/portalApi.ts` (`getDocumentAccess`): mint → stream; on 401 from stream, re-mint once and retry (covers slow-network expiry); surface a single “session expired, sign in again” only after that.
- `supabase/functions/_shared/device.ts`: add `deviceHashFromRequest()` — hash the existing client device secret with SHA-256; never log the raw secret. `student-login/index.ts`: upsert `student_devices`, set a soft flag (`activity`/abuse flag) when distinct devices in 7 days ≥ 3; no hard refusal this phase.
- `WatermarkedPdf.tsx` / `DocumentViewer.tsx`: no change except passing through the retry-aware loader; keep `data.slice(0)` and no-DOM-URL invariant.
- Audit other student-callable functions (`staff-admin` staff paths already role-check; any student path trusting JWT only) — add the same status re-check or document why JWT expiry alone is acceptable there.
- Settings to verify in dashboards on deploy day (**unverified here**): Supabase JWT expiry range and refresh-rotation behaviour; function invocation/egress pricing; then set access JWT to the shortest reliable value.

**Phase 2 (only if measured abuse justifies it):** Range support on the stream mode for resume after drops; hard concurrent-device limit (evict oldest device, never all sessions — Supabase `signOut(userId)` is all-or-nothing); pilot WebCrypto device-key signing behind a flag on Android/Chrome first, after confirming iOS Safari behaviour on real devices.

## 4. Risks, false positives, and what to measure

- **False positives that hurt honest students:** shared family/lab devices (device ≠ person — several students may legitimately share one phone sequentially, and one student may legitimately have phone + tablet + lab PC); cookie/localStorage eviction creating “new devices”; token expiry while a 50 MB PDF stamps on a slow connection; revoked-then-restored students mid-session; access-code rotation day support spikes. Every hard limit needs a council-visible reason and a one-click unblock.
- **Security risks:** token table becomes a target (hash at rest mitigates); mint endpoint becomes the new rate-limit surface (keep 120/hour-class limits, count retries separately); a bug consuming tokens before streaming completes punishes retries — consume at stream start, allow free re-mint for same doc+device within minutes.
- **Measure (existing `document_views`, `login_events`, activity logs + token rows):** mints vs consumed vs expired (expiry rate = networks/token TTL misfit); reuse attempts on consumed tokens (real sharing signal); distinct devices per student per 7 days (distribution before setting any hard cap); views/hour outliers and pages/minute velocity (scraping signal); stamp duration and egress per view (cost driver — optimise source caching before touching delivery security); refresh-failure/401 rate after shortening JWT; `cf-cache-status` sampling to prove PDFs are never edge-cached; support tickets tagged “logged out / new device”.
- **Decision rule:** tighten limits only when a metric shows abuse above a pre-agreed threshold; until then §2–§3 are detection and friction against casual sharing — which, honestly stated to council, is the achievable goal. Determined redistribution by a paying student can be *attributed* (stamp + audit) and *revoked*, not prevented in a browser.
