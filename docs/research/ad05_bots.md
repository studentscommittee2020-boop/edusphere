# AD05 — Bot, Scraper, Automation and DevTools Defence

**Stack:** React + Supabase Edge Functions + Cloudflare Pages. This note assumes your existing per-request server-stamped PDF, pdf.js viewer, device-id cookie, activity log and 120 views/hour quota.

## 1) Verdict in 5 lines

1. **No client-side check stops a determined authenticated scraper;** a real/headed browser or direct API calls with a valid session bypass headless/devtools tests.
2. Your enforceable boundary is `get-document`: identity, distinct-document velocity, watermark attribution and graduated throttling.
3. Free Cloudflare gives you useful entry friction, mainly Turnstile with unlimited challenges on Free [https://developers.cloudflare.com/turnstile/plans/], but Bot Fight Mode/WAF are domain/coarse-IP tools, not per-student intelligence.
4. Headless detection is mostly **theatre against stealth tooling**: `puppeteer-extra-plugin-stealth` states it “passes all public bot tests” [https://github.com/berstend/puppeteer-extra/tree/master/packages/puppeteer-extra-plugin-stealth].
5. Optimise for **bounding bulk theft and identifying leakers**, not proving humanity on a phone.

## 2) Techniques ranked by value-for-effort

### 1. Server-side per-user quotas: total views *and* distinct documents — **bounds damage, does not stop a patient attacker**
- **How:** Before stamping, count `document_views` for the authenticated user over 1h/24h and, critically, distinct `document_id`s. Your current 120 views/hour stops a fast loop but a scraper needs only one view per exam to copy the library.
- **Stops:** Rapid enumeration and accidental runaway scripts. Creates evidence for watermark attribution.
- **Bypass:** Slow drip under quota, multiple paid/shared accounts, or one stolen session used patiently. This is inherent: any authorised view must deliver PDF bytes to the browser.
- **Mobile:** None in the success path.
- **Cost:** Reuses existing logs; SQL counts in the edge function.
- **Privacy/legal:** Log user/document/time, hash IPs (see §4), short retention. Automated bans need an appeal path.

### 2. Cloudflare Turnstile at login/access-code redemption — **stops unauthenticated automation, deters casual abuse**
- **How:** Managed/non-interactive widget runs “small non-interactive JavaScript challenges” including proof-of-work and browser/human signals [https://developers.cloudflare.com/turnstile/]. Validate server-side: tokens are forgeable if unchecked, expire after 300 seconds and are intended single-use [https://developers.cloudflare.com/turnstile/get-started/server-side-validation/].
- **Stops:** Credential/code stuffing and curl bots that never run a browser challenge.
- **Bypass:** A determined attacker solves once in a real browser, then reuses the authenticated session/API calls. Turnstile gates entry, not each PDF.
- **Mobile:** Best option here. Managed mode often shows no puzzle [https://developers.cloudflare.com/turnstile/], and Free includes pre-clearance support [https://developers.cloudflare.com/turnstile/plans/]. Still adds JS/CPU on weak phones.
- **Cost:** Free plan: up to 20 widgets and unlimited challenges [https://developers.cloudflare.com/turnstile/plans/].
- **Privacy:** Cloudflare says it processes only data strictly necessary for the security function [https://developers.cloudflare.com/turnstile/]; disclose it in your privacy notice.

### 3. Behavioural scoring from server logs — **best signal for bulk theft vs cramming**
- **How:** Score distinct docs/hour, sequential catalogue traversal, new-documents per minute, revisit ratio, beacon/dwell absence, account/IP/device fan-out and 03:00 bursts. Human cramming revisits a few subjects repeatedly; a catalogue ripper touches many distinct documents once, in order, fast.
- **Stops:** Fast bulk download early, before the whole library is gone.
- **Bypass:** Mimic human dwell/scroll and pace requests. That raises attacker time/cost — a worthwhile outcome, not immunity.
- **Mobile:** Server-side scoring is free. Any client beacon must be batched and non-blocking for weak connections.
- **Cost:** SQL/views over `document_views` plus a richer `activity_log`.
- **Privacy:** Behavioural profiling of students is sensitive. Use coarse counters, purpose-limit them to abuse prevention, and avoid fingerprinting libraries.

### 4. Cloudflare Bot Fight Mode (Free) — **useful edge hygiene, blunt instrument**
- **How:** “Simple, free product” identifying known-bot patterns and issuing computationally expensive challenges [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]. JavaScript Detections is automatically enabled and cannot be disabled for Bot Fight Mode [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/].
- **Stops:** Naive scrapers, known bot user-agents/IP reputation at the Pages edge.
- **Bypass/limits:** It protects entire domains “without endpoint restrictions” and cannot be bypassed/customised via WAF rules [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]; Cloudflare warns it “may challenge API or mobile app traffic” [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]. A stealth browser on a residential/mobile IP looks ordinary.
- **Mobile:** Risk of false challenges is the main cost.
- **Cost:** Free. **Super Bot Fight Mode is not free** — it is included in Pro/Business/Enterprise [https://developers.cloudflare.com/bots/get-started/super-bot-fight-mode/], so do not plan on its finer controls.
- **Privacy:** Edge-level, no extra student data collection by you.

### 5. Cloudflare WAF custom rules + rate limiting (Free) — **coarse flood control only**
- **How:** Free custom rules: 5 rules, no regex [https://developers.cloudflare.com/waf/custom-rules/]. Free rate limiting: 1 rule, IP counting only, 10s counting and 10s mitigation periods [https://developers.cloudflare.com/waf/rate-limiting-rules/].
- **Stops:** Single-IP floods/scans against your Pages zone.
- **Bypass/limits:** Counters can lag “up to a few seconds” and are per-data-center, so bursts slip through [https://developers.cloudflare.com/waf/rate-limiting-rules/]. Distributed IPs and slow drips evade IP rules. Crucially, WAF on your Pages zone does **not** see direct calls to `*.supabase.co` unless that hostname is proxied through the same zone — verify `CF-Connecting-IP` is actually present before trusting a rule.
- **Mobile:** Invisible until a shared/NAT IP trips it — then it punishes a whole classroom/carrier segment.
- **Cost:** Free within those limits.
- **Privacy:** IP-based blocking is disproportionate for shared Lebanese mobile/university NAT; prefer challenge/delay over block.

### 6. Headless-browser detection — **deters vanilla Puppeteer, theatre against stealth**
- **How:** Checks such as `navigator.webdriver`, missing `window.chrome`, permissions, plugin length, languages, WebGL vendor/renderer and canvas behaviour — the same signal families enumerated by public test pages [https://bot.sannysoft.com/] and [https://intoli.com/blog/not-possible-to-block-chrome-headless/chrome-headless-test.html].
- **Stops:** Default/unmodified Puppeteer and trivial headless scripts.
- **Bypass:** `puppeteer-extra-plugin-stealth` bundles evasions for these checks and reports passing public bot tests and improved reCAPTCHA v3 scores [https://github.com/berstend/puppeteer-extra/tree/master/packages/puppeteer-extra-plugin-stealth]. Its author concedes “probably impossible to prevent all ways to detect headless chromium” but aims to make it “cost-prohibitive” [https://github.com/berstend/puppeteer-extra/tree/master/packages/puppeteer-extra-plugin-stealth] — that is raising cost, not stopping.
- **Mobile:** iOS/Android browser variance creates false positives; a direct authenticated API scraper never presents a browser at all.
- **Cost:** A few lines of JS, endless maintenance. **Value: low. Log a signal if you must; never hard-block on it.**

### 7. DevTools detection — **theatre for this threat model**
- **How:** Client-side window-size/debugger-timing/console checks.
- **Stops:** Only honest students poking around, or the most naive copy script.
- **Bypass:** The attacker uses a separate desktop machine, disables/removes the check (it runs in their browser), or simply calls `get-document` directly. Your students are mostly on phones where desktop DevTools is largely irrelevant.
- **Mobile/cost:** Pure downside — maintenance, false alarms, support burden. **Recommendation: do not implement as a blocker; at most log.**

**How bulk theft actually happens here:** the scraper does not need the viewer. With any valid paid session it loops document IDs against `get-document` (e.g. via headed stealth browser or plain fetch with the JWT), saves each stamped PDF response, and shares them. The watermark identifies the source account — that trace, plus quotas, is your real defence.

## 3) Concrete recommendation for this stack

**Keep:** fail-closed server stamping in `supabase/functions/get-document/index.ts` + `_shared/stamp.ts`, `no-store`, no signed URLs.

**Add, in order:**

1. **Turnstile at the gate only.** New `src/pages/Login.tsx` (or access-code page) widget with `action="login"`; new/extended `supabase/functions/redeem-access/index.ts` calls Siteverify (`secret`, `response`, `remoteip` from `CF-Connecting-IP`) per Cloudflare’s server-side validation contract [https://developers.cloudflare.com/turnstile/get-started/server-side-validation/] before issuing/refreshing the session. Store `TURNSTILE_SECRET_KEY` as a Supabase secret. Supabase documents Turnstile and Upstash-Redis rate-limiting examples for Edge Functions [https://supabase.com/docs/guides/functions] — prefer Postgres counters you already have before adding a vendor.
2. **Two-dimensional quota in `get-document`.** Before stamping: views/hour (keep 120 as hard backstop), **distinct documents/hour and /24h** (soft-alert first, e.g. flag at a percentile-based threshold you tune from §4 data — do not hard-code guesses blind), and new-device/new-IP fan-out per user. Return `429` with `Retry-After`, never a partial PDF.
3. **Richer activity log.** Extend `_shared/device.ts:logActivity` and `activity_log`/`document_views` with: `user_id, document_id, distinct_docs_1h, ip_hash (HMAC), ua_class (mobile/desktop), device_id_hash, turnstile_action, outcome`. Hashed IP + device-id enables fan-out detection without storing raw IPs indefinitely.
4. **Optional batched beacon.** In `src/components/WatermarkedPdf.tsx`, a `useViewBeacon` hook sends `{document_id, pages_rendered, dwell_ms}` via `fetch(..., {keepalive:true})` on page change/unload, batched ≥30s. Server uses **absence in a burst** only as a score input — a lost beacon on a weak connection must never deny the PDF.
5. **Graduated response table `abuse_flags`:** `reason_code` (`distinct_velocity`, `ip_fanout`, `beacon_absent_burst`), `score`, `action` (`log → turnstile_rechallenge → quota_reduced → admin_review`), `expires_at`. Permanent bans only after human review of watermark evidence.
6. **Cloudflare dashboard (Pages zone):** enable Bot Fight Mode; if CSP is set, allow `/cdn-cgi/challenge-platform/` for JavaScript Detections [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]. Use your 5 free custom rules for scanner paths/known-bad UAs on login only. Deploy the single free rate-limit rule on the document path **only if** functions traffic traverses this zone; otherwise implement limits in the edge function (item 2) and skip the illusion.

## 4) Risks, false positives, and what to measure

**False positives that will hurt honest students:** CGNAT/school Wi-Fi shared IPs; shared library devices retaining your device-id cookie across students; legitimate night-before-exam cramming across many past papers; retry storms on weak connections inflating view counts; iOS tab reloads losing beacons; VPN/proxy users failing Turnstile/Bot Fight. Never hard-block on IP, device-id, headless or DevTools signals alone.

**Measure weekly:** distinct-docs/user/hour (p50/p95/p99) to set thresholds; revisit ratio per user; `get-document` 429s by reason; Turnstile fail rate by browser/mobile; Bot Fight challenges in Security Analytics (events are labelled “Bot Fight Mode” [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]); beacon loss rate on iOS/Android; abuse flags overturned on appeal; and a red-team test with your own account time-to-detect a scripted bulk download.

**Residual risk, stated plainly:** a patient student with a valid account can still copy everything they are shown, slowly. You can bound speed, make sharing attributable, and revoke accounts — you cannot make browser-delivered content uncopyable.

## 5) Sources

- Cloudflare Turnstile overview — non-interactive challenges, proof-of-work/human signals, privacy: [https://developers.cloudflare.com/turnstile/]
- Turnstile plans — Free: 20 widgets, unlimited challenges, pre-clearance: [https://developers.cloudflare.com/turnstile/plans/]
- Turnstile server-side validation — Siteverify mandatory, 300s single-use tokens: [https://developers.cloudflare.com/turnstile/get-started/server-side-validation/]
- Bot Fight Mode — free, domain-wide, JS Detections forced, may challenge mobile/API: [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]
- Super Bot Fight Mode — Pro/Business/Enterprise only: [https://developers.cloudflare.com/bots/get-started/super-bot-fight-mode/]
- Rate limiting rules — Free: 1 rule, IP-only, 10s periods, counter delay: [https://developers.cloudflare.com/waf/rate-limiting-rules/]
- WAF custom rules — Free: 5 rules, no regex: [https://developers.cloudflare.com/waf/custom-rules/]
- puppeteer-extra-plugin-stealth — evasions, passes public bot tests, detection arms race: [https://github.com/berstend/puppeteer-extra/tree/master/packages/puppeteer-extra-plugin-stealth]
- Headless test signal lists (sannysoft / intoli): [https://bot.sannysoft.com/] · [https://intoli.com/blog/not-possible-to-block-chrome-headless/chrome-headless-test.html]
- Supabase Edge Functions — JWT/rate-limit at gateway, Turnstile/Redis examples: [https://supabase.com/docs/guides/functions]

Not fetched (404/blocked, not relied upon): the original Intoli blog post, a Capsolver Turnstile page, and an Erik.io DevTools-detection article.

Researched: 2026-12-08
