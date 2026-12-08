# C4 — Cloudflare protections and alerts: pages.dev vs custom domain

## 1) Verdict in 5 lines
On true Free plan you cannot be wallet-attacked through Workers/D1 — you get quota exhaustion and errors instead [https://developers.cloudflare.com/d1/platform/pricing/].
On `*.pages.dev` you get almost none of the zone protections; WAF, rate limiting, Bot Fight Mode, Cache Rules and Under Attack are zone features [https://developers.cloudflare.com/pages/configuration/custom-domains/].
A free custom domain proxied through a Cloudflare zone unlocks all of them, so that is the single highest-value change [https://developers.cloudflare.com/pages/configuration/custom-domains/].
Turnstile is the exception: it embeds on any site, even `pages.dev`, with unlimited free challenges [https://developers.cloudflare.com/turnstile/plans/].
There is no hard spend cap for R2/D1 in evidence fetched; budget alerts are email-only and do not stop usage [https://developers.cloudflare.com/billing/manage/budget-alerts/].

## 2) Limits and prices that matter

| Item | Free tier | When exceeded / price |
|---|---|---|
| Pages Functions = Workers requests | 100,000/day, resets midnight UTC, Error 1027 [https://developers.cloudflare.com/workers/platform/limits/] | Blocked, no bill. Paid: 10M included/mo, then $0.30/million requests [https://developers.cloudflare.com/workers/platform/pricing/] |
| Workers CPU | 10 ms/invocation [https://developers.cloudflare.com/workers/platform/limits/] | Error 1102 "Worker exceeded resource limits" [https://developers.cloudflare.com/workers/platform/limits/]. Paid: 30M CPU-ms included, then $0.02/million CPU-ms [https://developers.cloudflare.com/workers/platform/pricing/] |
| D1 | 5M rows read/day, 100k rows written/day, 5 GB [https://developers.cloudflare.com/d1/platform/pricing/] | "You will not be able to run queries… D1 API will return errors" [https://developers.cloudflare.com/d1/platform/pricing/]. Paid: $1.00/million rows written beyond 50M/mo [https://developers.cloudflare.com/d1/platform/pricing/] |
| R2 | 10 GB-month, 1M Class A, 10M Class B/mo [https://developers.cloudflare.com/r2/pricing/] | Priced as billable overage, not stated to fail: Class A $4.50/M, Class B $0.36/M, storage $0.015/GB-month, egress free [https://developers.cloudflare.com/r2/pricing/]. Assume billed once pay-as-you-go is enabled (unverified hard-stop in fetched pricing page) |
| WAF custom rules (zone) | 5 rules, no regex [https://developers.cloudflare.com/waf/custom-rules/] | Unavailable without a zone/custom domain |
| Rate limiting rules (zone) | 1 rule, IP counting only, 10 s counting period, 10 s mitigation [https://developers.cloudflare.com/waf/rate-limiting-rules/] | Unavailable without a zone/custom domain |
| Managed rules (zone) | Free Managed Ruleset only; full Managed/OWASP are paid [https://developers.cloudflare.com/waf/managed-rules/] | Body inspected up to 1 MB on Free [https://developers.cloudflare.com/waf/managed-rules/] |
| Bot Fight Mode (zone) | Free [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/] | Whole-domain, cannot be skipped by WAF rules; may challenge API/mobile traffic [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/] |
| DDoS mitigation | Standard unmetered L3–7 HTTP DDoS protection on all plans [https://developers.cloudflare.com/ddos-protection/] | Automatic; still does not save your Workers/D1 quotas from requests that reach Functions |
| Under Attack mode (zone) | Interstitial challenge, on/off per zone or per URI path via configuration rule [https://developers.cloudflare.com/fundamentals/reference/under-attack-mode/] | Last-resort only; pauses normal access and impacts analytics [https://developers.cloudflare.com/fundamentals/reference/under-attack-mode/] |
| Cache Rules (zone) | 10 rules on Free; requires DNS proxied through Cloudflare [https://developers.cloudflare.com/cache/how-to/cache-rules/] | Unavailable on `pages.dev` as a zone rule |
| Turnstile | Free, up to 20 widgets, unlimited challenges/verifications, 10 hostnames/widget [https://developers.cloudflare.com/turnstile/plans/] | Works embedded "without sending traffic through Cloudflare" — hence works on `pages.dev` [https://developers.cloudflare.com/turnstile/] |
| Workers spending limit | Can "block new invocations at a spending threshold"; counts request+CPU charges after included usage, excludes subscription, can interrupt every Worker [https://developers.cloudflare.com/workers/platform/pricing/] | Relevant only once Paid; a Free account errors at quota before billing |
| Budget alerts | Account-wide dollar threshold email [https://developers.cloudflare.com/billing/manage/budget-alerts/] | "Informational only. They do not pause or limit usage" [https://developers.cloudflare.com/billing/manage/budget-alerts/] |

Key structural fact: "When a proxied CNAME record points your custom domain to Pages, requests pass through your zone before reaching your Pages project. Your configured [WAF]… Cache Rules, and Bot Management settings apply" [https://developers.cloudflare.com/pages/configuration/custom-domains/]. With DNS-only/external DNS, "requests do not pass through your zone's HTTP settings" [https://developers.cloudflare.com/pages/configuration/custom-domains/]. Pages itself allows 100 custom domains per project on Free [https://developers.cloudflare.com/pages/platform/limits/]. **Therefore: Pages Functions on `*.pages.dev` cannot be protected by your WAF rules at all** — there is no customer zone for that hostname. A proxied custom domain is what makes WAF/rate-limiting/Bot Fight/Cache/Under Attack reachable on the same Functions routes.

## 3) Attack scenarios against this architecture

**A. Anonymous quota exhaustion via `/api/track` (highest risk).** Every anonymous event is a D1 write with no account needed. ~100,000 POSTs in a day exhausts the 100k/day D1 write cap [https://developers.cloudflare.com/d1/platform/pricing/] and the 100k/day Workers request cap [https://developers.cloudflare.com/workers/platform/limits/] at roughly the same moment — about 1.2 req/s sustained, or minutes in a burst. Result on Free: site-wide outage until 00:00 UTC (Error 1027 / D1 errors), $0 bill. Note an indexed column adds a second written row per insert [https://developers.cloudflare.com/d1/platform/pricing/], so the real threshold may be ~50k requests.

**B. Anonymous sign-in hammering.** `POST /api/auth/signin` writes `login_attempts` before checking anything useful (per your design), so the same 100k-write/100k-request budget burns while also doing crypto work. Turnstile is built but off, so this is fully scriptable today. Students use HMAC lookup (cheap); staff PBKDF2 at ~18 ms reportedly exceeds the 10 ms Free CPU/invocation cap [https://developers.cloudflare.com/workers/platform/limits/] — verify: staff sign-in may already return Error 1102 on Free regardless of any attacker.

**C. Authenticated student looping document opens.** Each open = grant + open invocation, R2 GET (Class B), pdf-lib CPU, D1 writes. Your code limits (120 opens/h, 15 distinct/10 min) cap one account at ~86k opens/month — trivial cost. The bypass is account multiplication (shared/stolen codes) or the same document repeatedly if the distinct-document check is the only effective one. On Free the binding constraint is again 100k Workers requests/day and 10 ms CPU: pdf-lib stamping a large PDF plausibly hits Error 1102 by itself. On Paid, 10M opens/month costs roughly: 20M invocations → (20M−10M)×$0.30/M = $3 requests, plus CPU at, say, 10 ms each → (200M−30M) ms × $0.02/M-ms = $3.40, plus 10M Class B R2 GETs exactly at the free tier, plus D1 writes — painful availability-wise, small money-wise. Denial-of-wallet via R2 Class B is cheap for the attacker to impose but cheap per unit ($0.36/M) [https://developers.cloudflare.com/r2/pricing/]; the real damage is quota/CPU exhaustion.

**D. Compromised staff upload.** 50 MB multipart straight to R2: filling storage costs $0.015/GB-month and each put is Class A at $4.50/M [https://developers.cloudflare.com/r2/pricing/] — wallet impact is small even at 1 TB (~$15/mo storage). The real risks are content poisoning, storage-quota pressure on D1 (5 GB total) [https://developers.cloudflare.com/d1/platform/pricing/], and using staff endpoints to enumerate codes.

**E. Straight DDoS against `pages.dev`.** Unmetered L3–7 mitigation applies on all plans [https://developers.cloudflare.com/ddos-protection/], so volumetric floods should be absorbed at the edge — but "valid-looking" GETs to `/api/me`, `/api/track` etc. pass straight to Functions and burn the 100k/day budget. DDoS protection protects Cloudflare's network, not your quota.

## 4) Defences, ranked by value-for-effort

### (a) Cloudflare dashboard — needs a custom domain unless noted
1. **Add a cheap/free custom domain as a proxied zone** and attach it to the Pages project. This alone unlocks items 2–7 [https://developers.cloudflare.com/pages/configuration/custom-domains/]. Then redirect/disable the `pages.dev` URL so attackers cannot simply bypass the zone via the Pages hostname (Bulk Redirect is suggested for this in the same doc) [https://developers.cloudflare.com/pages/configuration/custom-domains/].
2. **Turnstile on sign-in (and track) — works today on `pages.dev`.** Free plan: unlimited verifications [https://developers.cloudflare.com/turnstile/plans/]. Highest value-per-minute change available right now.
3. **One Free rate-limiting rule, spent wisely:** 1 rule, IP-only, 10 s period/10 s mitigation [https://developers.cloudflare.com/waf/rate-limiting-rules/]. Aim it at `POST /api/track` (anonymous, unbounded) rather than sign-in, which already has code limits — a block at the edge saves both the Workers invocation and the D1 write.
4. **Free Managed Ruleset** once zoned [https://developers.cloudflare.com/waf/managed-rules/], plus the 5 custom rules for e.g. blocking datacenter ASNs/countries you do not serve [https://developers.cloudflare.com/waf/custom-rules/].
5. **Budget alerts** at $1/$5/$10 under Billing → Billable Usage [https://developers.cloudflare.com/billing/manage/budget-alerts/] — a tripwire, not a cap. If you ever move to Workers Paid, also set the **Workers spending limit**, the only fetched control that actually blocks invocations at a threshold [https://developers.cloudflare.com/workers/platform/pricing/].
6. **Bot Fight Mode** (free, zone-wide) [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/] — test carefully: it "may challenge API or mobile app traffic" and cannot be carved out with Skip rules [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/].
7. **Cache Rules:** ensure `/api/*` is never cache-eligible (10 free rules available once proxied) [https://developers.cloudflare.com/cache/how-to/cache-rules/]; keep Under Attack mode in reserve for `/api/*` during an incident [https://developers.cloudflare.com/fundamentals/reference/under-attack-mode/].

### (b) Code changes
1. **`/api/track`: stop writing to D1 per anonymous event.** Sample (e.g. 1%), drop anonymous `client_error`, require a valid session/Turnstile token before any insert, or aggregate in memory. This removes scenario A at the root.
2. **`/api/auth/signin`: verify Turnstile before the `login_attempts` insert**, and check existing rate-limit counters before writing new ones. Also resolve the PBKDF2-vs-10 ms CPU question (scenario B) — if confirmed, staff auth needs a cheaper KDF or paid CPU headroom.
3. **Grant/open endpoints: enforce limits before the R2 GET and pdf-lib work**, and cache the stamped PDF per student+document (or fuse grant+open into one invocation) to halve Workers requests per open.
4. **Staff upload endpoint:** enforce per-staff size/count budgets in code before `R2.put`, since no dashboard control fetched here caps R2 writes per user.
5. Add an env-flag kill switch to disable `/api/track` without a redeploy.

## 5) Monitor and alert on
- **Workers & Pages → Metrics:** invocations vs 100k/day (alert at 50% by midday UTC), Error 1027 and exceeded-CPU (1102) rates [https://developers.cloudflare.com/workers/platform/limits/].
- **D1 → Metrics → Row Metrics:** rows written vs 100k/day, rows read vs 5M/day [https://developers.cloudflare.com/d1/platform/pricing/]; alert at 50k writes/day — that pace signals scenario A/B in progress.
- **R2 dashboard:** Class B operations vs 10M/month free tier and storage GB-month [https://developers.cloudflare.com/r2/pricing/]; alert on pace to exceed.
- **Billing → Billable Usage:** budget alerts at $1/$5/$10 [https://developers.cloudflare.com/billing/manage/budget-alerts/].
- **Security → Analytics → Events:** WAF/Bot Fight Mode actions by service [https://developers.cloudflare.com/bots/get-started/bot-fight-mode/]; Turnstile analytics for challenge solve-rate collapse [https://developers.cloudflare.com/turnstile/].
- **Your own D1 counters:** `login_attempts` and track-event volume per hour — a spike with no matching sign-in success is the earliest signal.

## 6) Sources
- https://developers.cloudflare.com/pages/configuration/custom-domains/ — proxied custom domain passes through zone WAF/Cache/Bot rules; `pages.dev` redirect guidance.
- https://developers.cloudflare.com/waf/custom-rules/ — Free: 5 custom rules, no regex.
- https://developers.cloudflare.com/waf/rate-limiting-rules/ — Free: 1 rule, IP counting, 10 s periods.
- https://developers.cloudflare.com/waf/managed-rules/ — Free Managed Ruleset only; 1 MB body inspection on Free.
- https://developers.cloudflare.com/bots/get-started/bot-fight-mode/ — free whole-domain bot challenges; cannot be skipped via WAF; may hit API/mobile traffic.
- https://developers.cloudflare.com/ddos-protection/ — unmetered standard L3–7 DDoS protection on all plans.
- https://developers.cloudflare.com/fundamentals/reference/under-attack-mode/ — zone/per-path interstitial mode, last resort.
- https://developers.cloudflare.com/cache/how-to/cache-rules/ — 10 free Cache Rules; requires proxied DNS.
- https://developers.cloudflare.com/turnstile/plans/ — Free: 20 widgets, unlimited challenges/verifications.
- https://developers.cloudflare.com/turnstile/ — embeddable without routing traffic through Cloudflare (works on pages.dev).
- https://developers.cloudflare.com/workers/platform/pricing/ — 100k req/day free; paid $0.30/M requests, $0.02/M CPU-ms; Workers spending limit blocks invocations.
- https://developers.cloudflare.com/workers/platform/limits/ — 10 ms CPU free, Error 1102/1027 behaviour.
- https://developers.cloudflare.com/d1/platform/pricing/ — 5M reads/100k writes per day free; errors (not bills) when exceeded; index writes double-count.
- https://developers.cloudflare.com/r2/pricing/ — 10 GB-mo / 1M Class A / 10M Class B free; $4.50/M, $0.36/M, $0.015/GB-mo beyond; egress free.
- https://developers.cloudflare.com/billing/manage/budget-alerts/ — dollar-threshold email alerts; informational only, do not limit usage.
- https://developers.cloudflare.com/pages/platform/limits/ — Pages Functions count toward Workers quotas; 100 custom domains/project on Free.

Researched: 2026-12-08
