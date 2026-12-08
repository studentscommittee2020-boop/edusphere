# Research Note AD05: Bot, Scraper, Automation and DevTools Defence

## 1. Summary and verdict
1. No client-side check stops a determined attacker with a valid student session — the PDF bytes must reach the browser to be viewed.
2. The real defence is at `get-document`: make bulk theft slow, attributable and revocable per account server-side, plus friction at login.
3. Cloudflare controls on the Pages hostname protect the shell/login only; they do not see `supabase.co` API traffic unless that traffic is proxied through your zone (check current topology and pricing).
4. Behavioural quotas beat headless/DevTools heuristics: they use evidence already logged and are expensive to fake at scale.
5. Every signal is a risk score for throttling or review, never a single-signal auto-ban — shared phones and IPs will punish honest students.

## 2. Techniques ranked by value-for-effort

### 1. Server-side per-user quotas (extend the existing 120 views/hour)
**How:** Rolling 24h total-view, distinct-document and bytes-served caps, plus concurrent-session/device counts, computed in `get-document` from `document_views`/activity before downloading or stamping. Soft-limit first (delay/Turnstile), hard 429 only at extremes. **Stops:** one-account bulk scraping (500 PDFs in minutes) — the only technique here that truly stops that, by slowing it to a crawl. **Bypass:** patient drip under quota, and many accounts created under the shared access code; per-page watermark attribution still applies per account. **Mobile:** none if failed fetches/retries don't count and thresholds allow pre-exam cramming. **Cost:** free; two indexed queries. **Privacy:** builds detailed reading history — council-only access, short retention.

### 2. Cloudflare Turnstile, server-verified
**How:** Managed/invisible widget on student login; on `get-document` only when risk rises (new device, velocity spike). The Edge Function verifies the one-time token server-side (secret in Supabase secrets; site key is public). **Stops:** curl/headless credential and access-code brute force — deters casual automation, does not stop a browser-driving attacker. **Bypass:** solve in real Chrome, human click, or skip entirely with a stolen valid JWT if the token is login-only. **Mobile:** extra JS/data and failed challenges on weak connections and in-app WebViews hurt; never challenge every page view. **Cost:** check current pricing — free allowance unverified here. **Privacy:** shares IP/UA with Cloudflare; disclose.

### 3. Behavioural telemetry (dwell, page progression, sequence)
**How:** Reuse `trackDocOpen`/`trackDocClose` and DocumentViewer's highest-page polling; add batched (15–30s, `sendBeacon`) events: dwell per page, pages rendered/minute, zoom/backtrack, open-to-first-render time, document sequence. Server scores velocity + monotonic library-order enumeration + opens with no rendering. **Stops:** scripts fetching PDFs without reading — a human pauses, zooms, revisits; faking that fast is expensive, faking it slowly hits quotas (technique 1). Strongest signal available. **Bypass:** real browser with randomised delays becomes a human-speed scrape. **Mobile:** negligible if batched; never network the current 500ms local poll. **Cost:** free. **Privacy:** most invasive here — reading-pattern profiling; aggregate, short retention.

### 4. Session/device binding and concurrency limits
**How:** Bind the session to the existing device-id cookie plus coarse UA/IP-ASN/country from `deviceFromRequest`; flag or step-up when >2–3 distinct devices/sessions are active simultaneously or the device changes mid-session. **Stops:** shared-code resale and parallel scrapers on one account; stolen-JWT replay from another device if enforced. **Bypass:** copy cookie/UA, or run the scraper on the bound phone/browser profile. **Mobile:** highest false-positive risk — shared family phones, cleared cookies, mobile IP churn, phone replacement. Flag/step-up, never lock out on this alone. **Cost:** free. **Privacy:** persistent device fingerprinting; needs a lawful basis and retention limit (check Lebanese requirements with counsel — unverified).

### 5. Cloudflare WAF / Bot Management on the Pages zone
**How:** Zone rate-limit rules, managed rules, Bot Fight Mode/Bot Management if on the current plan (free-tier scope unverified — check current pricing). **Stops:** internet scanners and shell/login-page abuse. **Critical limitation:** `get-document` lives on `supabase.co`, not proxied through your zone, so the WAF sees no PDF fetches — direct-API attackers bypass it entirely. **Bypass:** call the Supabase API directly; residential proxies and real browsers defeat ML scoring. **Mobile:** JS challenges can loop on old Android WebViews. **Cost:** basic rules free; advanced Bot Management — check current pricing. **Privacy:** Cloudflare logs IP/behavioural data.

### 6. Headless-browser and user-agent heuristics
**How:** Score inconsistencies: UA vs Client Hints/platform/screen/touch, `navigator.webdriver`, languages/plugins/WebGL renderer, header order/TLS fingerprint where visible server-side. Client reports via tracker; decision stays server-side. **Stops:** default Puppeteer/Playwright/curl mismatches — casual automation only. Near-theatre as a gate: every signal is client-reported and spoofable in minutes. **Bypass:** patched real browser or consistent spoofed profile. **Mobile:** many honest anomalies — in-app browsers (WhatsApp/Instagram), desktop-UA toggle, Samsung Internet, privacy browsers, low-end GPUs with no WebGL. **Cost:** free as a score input. **Privacy:** fingerprinting raises identifiability; collect minimal fields.

### 7. DevTools detection (and existing deterrents)
**How:** Console bait, debugger-timing delays, outer/inner window delta, plus current context-menu/print/copy deterrents. **Stops:** only a curious novice — theatre against anyone motivated. **Bypass:** delete the hook, or ignore the browser and replay `get-document` with the JWT. **Mobile:** irrelevant on phones (no DevTools); timing heuristics false-positive on slow devices, and desktop docking/zoom/second monitors also trip them. **Cost:** near-zero code, high support cost if used to block. **Privacy:** negligible. Keep the deterrents; never gate access on detection.

## 3. Concrete recommendation for this stack

1. **`supabase/functions/get-document/index.ts`** — keep auth/stamp/fail-closed flow; add quotas *before* `storage.download`: views/24h, distinct docs/24h, new devices/24h, and a cross-account signal (same device/IP creating or using many student accounts under one code). Add `documents.file_size_bytes` at upload if absent (column unverified) for a bytes-served cap. Decision: allow / require Turnstile / 429, with `risk_score` + reasons written via existing `logActivity`/abuse flags for council review.
2. **Migration 102** — indexes on `document_views(user_id, viewed_at)` and `(user_id, document_id, viewed_at)`; no new event table unless activity flags can't carry reasons.
3. **`src/lib/tracker.ts` + `src/pages/DocumentViewer.tsx` + optional `onProgress` prop in `WatermarkedPdf.tsx`** — extend open/close payloads with dwell, highest page (already polled), pages rendered, zoom/backtrack counts; batched heartbeat every ~30s via `sendBeacon`. No new endpoint needed if piggybacking existing tracking calls.
4. **`src/services/portalApi.ts` + login page** — `getDocumentAccess` accepts an optional Turnstile token, sent only on login or escalation (surfaced as a retry challenge on a 428-style response). Verify in a new `_shared/turnstile.ts` helper; secret via `supabase secrets set`.
5. **Cloudflare dashboard** — WAF rate-limit the Pages origin's login/static paths as hygiene; do not rely on it for PDF protection.
6. **Rollout** — `BOT_RISK_MODE=off|shadow|enforce` secret: 2 weeks shadow (flag only, calibrate thresholds from your real p95/p99 views-per-student), then soft limits, then hard 429s. Manual council review before any ban/revoke.

## 4. Risks, false positives and what to measure

**False positives that will hurt honest students:** CGNAT/university Wi-Fi puts a whole class behind one IP; shared family phones and siblings sharing one device; pre-exam cramming that legitimately opens many past exams fast; weak-connection retry loops inflating velocity (count only successful stamps); in-app WebViews and privacy browsers tripping UA/Turnstile checks; low-end Android missing WebGL/APIs. Never ban on IP, UA or a single heuristic — and keep a human appeal/restore path that works mid-exam-season.

**Measure:** baseline distribution of views and distinct docs per student per day (set quotas above p99, not guesses); 429 and Turnstile pass/fail rates by OS/browser; flagged accounts manually sampled as confirmed scrape vs honest (overturn rate is your kill criterion); estimated time-to-scrape-500 under quotas; egress bytes saved; support tickets/appeals per 1,000 students. If honest-user failures rise, flip `BOT_RISK_MODE` back to shadow before students are locked out of revision.
