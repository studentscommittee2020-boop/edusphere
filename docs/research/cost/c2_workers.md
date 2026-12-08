# C2 — Workers and Pages Functions: free limits, paid billing, denial-of-wallet

## 1) Verdict

On Free, an anonymous attacker cannot make you pay for Workers, but can exhaust the shared 100,000 requests/day quota and take every Function down until midnight UTC [https://developers.cloudflare.com/workers/platform/limits/].
The tighter limit for you may be CPU: Free allows 10 ms per invocation [https://developers.cloudflare.com/workers/platform/pricing/], while your staff PBKDF2 at ~18 ms and pdf-lib stamping must be profiled against Error 1102 [https://developers.cloudflare.com/workers/platform/limits/].
Static site assets are free and unlimited on both plans when they do not invoke Functions [https://developers.cloudflare.com/pages/functions/pricing/], so the shell can survive while `/api/*` fails.
Workers Paid removes the daily quota and raises CPU limits, but replaces outage risk with usage billing: $5/month minimum plus per-request and CPU-ms charges [https://developers.cloudflare.com/workers/platform/pricing/].
Do not move to Paid without a spending limit, a low per-Worker CPU cap, dashboard rate controls, and alerts, because the fetched pricing page describes spending limits as opt-in controls that block new invocations at a threshold [https://developers.cloudflare.com/workers/platform/pricing/].

## 2) Limits and prices that matter

| Item | Workers Free | Workers Paid | What happens when exceeded / billing |
|---|---:|---:|---|
| Requests | 100,000/day, shared by Workers and Pages Functions; example given is 50,000 Functions + 50,000 Workers = full quota [https://developers.cloudflare.com/pages/functions/pricing/] | No daily limit in the limits table [https://developers.cloudflare.com/workers/platform/limits/]; 10 million requests/month included, then +$0.30 per additional million [https://developers.cloudflare.com/workers/platform/pricing/] | Free: resets at midnight UTC and Cloudflare returns Error 1027 when the daily limit is exceeded [https://developers.cloudflare.com/workers/platform/limits/]. Paid: billed, not blocked by the request quota itself [https://developers.cloudflare.com/workers/platform/pricing/]. |
| CPU time | 10 ms per invocation [https://developers.cloudflare.com/workers/platform/pricing/] | 30 million CPU ms/month included, then +$0.02 per additional million CPU ms; default 30 seconds per invocation, maximum 5 minutes [https://developers.cloudflare.com/workers/platform/pricing/] | Free/Paid: execution is terminated and the client gets Error 1102, “Worker exceeded resource limits” [https://developers.cloudflare.com/workers/platform/limits/]. Paid CPU is billed only when the Worker runs [https://developers.cloudflare.com/workers/platform/pricing/]. |
| Pages Functions billing | Count toward the same Workers Free daily quota [https://developers.cloudflare.com/pages/functions/pricing/] | “All Pages Functions are billed as Workers” and count toward Paid request quota and CPU limits [https://developers.cloudflare.com/workers/platform/pricing/] | Subrequests from a Function to bindings such as KV or Durable Objects do not count as additional Workers requests, but the bound service has its own quotas/pricing [https://developers.cloudflare.com/pages/functions/pricing/]. |
| Static assets | Free and unlimited [https://developers.cloudflare.com/pages/functions/pricing/] | Free and unlimited [https://developers.cloudflare.com/pages/functions/pricing/] | A request is static only when it does not invoke Functions [https://developers.cloudflare.com/pages/functions/pricing/]. A catch-all Function route can accidentally make assets billable/countable. |
| Subrequests | 50/request [https://developers.cloudflare.com/workers/platform/limits/] | 10,000/request in the account-limit table [https://developers.cloudflare.com/workers/platform/limits/] | Counts include Fetch/R2/KV/D1-type subrequests and redirect-chain requests [https://developers.cloudflare.com/workers/platform/limits/]. This is an availability limit for grant/open fan-out, not a separate Workers request charge. |
| Memory | 128 MB per isolate [https://developers.cloudflare.com/workers/platform/limits/] | 128 MB per isolate [https://developers.cloudflare.com/workers/platform/limits/] | Exceeding memory returns Error 1102; the runtime may create a new isolate and, under extreme load, cancel some incoming requests [https://developers.cloudflare.com/workers/platform/limits/]. |
| Request body | For a Worker “on your domain,” the limit depends on the domain plan, not the Workers plan; Free/Pro domain = 100 MB, and oversized requests return 413 [https://developers.cloudflare.com/workers/platform/limits/] | Same domain-plan dependency described [https://developers.cloudflare.com/workers/platform/limits/] | Applicability to a `*.pages.dev` host with no custom domain was not verified in the fetched pages, so do not rely on 100 MB as your effective `pages.dev` cap without testing. |
| Paid minimum and egress | — | Minimum $5/month; “no additional charges for data transfer (egress) or throughput (bandwidth)” [https://developers.cloudflare.com/workers/platform/pricing/] | Bandwidth from PDF delivery is not the Workers bill; requests and CPU are. |
| Spend control | No bill to cap for Workers usage on Free, but quota exhaustion is the risk [https://developers.cloudflare.com/workers/platform/limits/] | A Workers spending limit “can reject new invocations once its threshold is reached,” counts request/CPU charges after included usage, excludes the subscription fee, and can interrupt every Worker on the account [https://developers.cloudflare.com/workers/platform/limits/] | This is the closest fetched evidence to a hard cap, but it is configured, account-wide in effect, and excludes the $5 subscription [https://developers.cloudflare.com/workers/platform/pricing/]. The pricing page also mentions email alerts as a non-blocking alternative [https://developers.cloudflare.com/workers/platform/pricing/]. |

Important ambiguity: Cloudflare’s DDoS page says it provides “unmetered and unlimited” DDoS protection at layers 3, 4 and 7 to all customers on all plans [https://developers.cloudflare.com/ddos-protection/about/]. However, the fetched Workers pricing page defines billable requests as inbound requests to the Worker and only states that subrequests and static-asset requests are not billed [https://developers.cloudflare.com/workers/platform/pricing/]. I found **no fetched statement that Layer-7 HTTP requests reaching a Paid Worker during an attack are unbilled**. Treat “DDoS mitigation is unmetered” and “Paid Worker invocations are unbilled during an attack” as different claims; the second is unverified from these sources.

## 3) Concrete attack scenarios against this architecture

### A. Anonymous quota exhaustion on Free — no account, no bill, full API outage

**Who:** anyone who can reach `*.pages.dev`. **How much:** 100,000 Function requests in a UTC day, i.e. only about 1.16 requests/second sustained across the day, or a burst of 100,000 `POST /api/track`, `POST /api/auth/signin`, or `GET /api/me` calls [https://developers.cloudflare.com/workers/platform/limits/]. Because Functions and Workers share the Free daily quota [https://developers.cloudflare.com/pages/functions/pricing/], one endpoint can starve all others.

**Result:** after the quota is crossed, further Worker invocations return Error 1027 until the midnight-UTC reset [https://developers.cloudflare.com/workers/platform/limits/]. On Free this is an outage, not a Workers bill. Static files that do not invoke Functions are free and unlimited [https://developers.cloudflare.com/pages/functions/pricing/], so students may still load the app shell and then fail on sign-in, lists, tracking, or document open.

### B. Anonymous CPU burn through expensive endpoints — Free gives 1102s; Paid gives a bill

**Who:** anonymous for `/api/track` and sign-in attempts; student for grant/open. **How much:** Cloudflare says heavier workloads such as authentication can use 10–20 ms, against a Free limit of 10 ms [https://developers.cloudflare.com/workers/platform/limits/]. Your staff PBKDF2 is stated at about 18 ms, so profile it: if the whole invocation plus routing/serialisation exceeds 10 ms, legitimate staff sign-in can hit Error 1102 before any attacker is involved [https://developers.cloudflare.com/workers/platform/limits/].

**Result on Free:** repeated 1102 failures, not spend. **Result on Paid:** CPU time is billed when the Worker runs [https://developers.cloudflare.com/workers/platform/pricing/]. Illustrative arithmetic only: 30 million requests/month at 50 ms CPU each would be 1.5 billion CPU-ms; after 30 million included CPU-ms, the formula in the pricing page implies about $29.40 in CPU charges plus request charges above 10 million [https://developers.cloudflare.com/workers/platform/pricing/]. The exact ms for pdf-lib stamping in your open endpoint must be measured; do not budget from this illustration.

### C. Student-account document-open abuse

**Who:** a legitimate student account, a shared/leaked access code, or several colluding student accounts. **How much:** you already describe two Function requests per document open plus R2 GET, pdf-lib stamping, and D1 writes. At your existing application limit of 120 opens/hour per student, one account is not the main Workers-quota threat; the threat is many accounts or one account repeatedly hitting the most CPU-expensive legitimate endpoint during exam peak. With under 2,000 students, 100,000 requests/day is only 50 requests per student per day if evenly spread, so a normal busy day plus tracking/sign-in traffic needs measuring against the same shared pool [https://developers.cloudflare.com/pages/functions/pricing/].

**Result:** on Free, quota exhaustion (1027) or CPU termination (1102) [https://developers.cloudflare.com/workers/platform/limits/]. On Paid, request plus CPU charges [https://developers.cloudflare.com/workers/platform/pricing/]. Your D1 rate limits help application abuse, but they only reduce Workers cost if the check happens before expensive work and before unnecessary D1 writes.

### D. Large-body / memory pressure against upload and anonymous endpoints

**Who:** anonymous against sign-in/track, or compromised staff against upload. **How much:** staff upload is described as multipart up to 50 MB straight into R2. The fetched Workers limits state 128 MB memory per isolate and recommend streaming rather than buffering entire bodies [https://developers.cloudflare.com/workers/platform/limits/]. The fetched body-size table says domain-plan limits apply to Workers on a domain and oversized requests return 413 [https://developers.cloudflare.com/workers/platform/limits/], but its `pages.dev` applicability is unverified above.

**Result:** at best 413/1102 failures; at worst, expensive buffering before rejection. Mitigate in code by checking `Content-Length`/streaming early and never buffering a 50 MB upload in memory. Treat the exact `pages.dev` body limit as an open verification item.

### E. Paid-plan “denial of wallet” after upgrading to fix CPU

**Who:** anonymous botnet or a script. **How much:** Paid has no general requests-per-second limit described in the limits page; Workers scale automatically and Free has the 100,000/day cap [https://developers.cloudflare.com/workers/platform/limits/]. On Paid, 10 million requests/month are included and extra requests are +$0.30/million [https://developers.cloudflare.com/workers/platform/pricing/]. That means roughly 333,000 requests/day is the included-request average, before CPU charges matter.

**Result:** without a spending limit, the bill grows with requests × CPU-ms [https://developers.cloudflare.com/workers/platform/pricing/]. Cloudflare explicitly recommends configuring a maximum CPU time per invocation “to prevent accidental runaway bills or denial-of-wallet attacks” [https://developers.cloudflare.com/workers/platform/pricing/]. That sentence is the key reason not to raise CPU limits casually.

## 4) Defences ranked by value-for-effort

### (a) Cloudflare dashboard / platform configuration

1. **Add a custom domain before relying on zone controls.** Pages projects on Free are limited to 100 custom domains per project [https://developers.cloudflare.com/pages/platform/limits/], so domain count is not the blocker. Whether each WAF/rate-limit/bot control works on `*.pages.dev` without a custom domain was **not verified** in the fetched pages; test it, and prefer a custom domain on the Free zone plan for zone-level controls.
2. **Rate-limit anonymous endpoints at the edge once on a custom domain:** strict rules for `POST /api/auth/signin` and especially `POST /api/track`; looser, account-aware rules for authenticated document endpoints. Endpoint-specific HTTP method/path rules are a configuration recommendation, not a fetched pricing claim.
3. **Before any Paid upgrade, set a Workers spending limit and email alert.** The spending limit can reject new invocations at a threshold after included usage and excludes the subscription fee [https://developers.cloudflare.com/workers/platform/limits/]; set it low enough to hurt like an outage but not like a surprise bill, remembering it can interrupt every Worker on the account [https://developers.cloudflare.com/workers/platform/limits/].
4. **Cap CPU per Worker.** Cloudflare says maximum CPU per invocation can be defined in Wrangler or the dashboard under Workers & Pages → Worker → Settings → CPU Limits [https://developers.cloudflare.com/workers/platform/pricing/]. On Free you cannot exceed 10 ms by configuration; on Paid, raise only the specific Worker/Function that needs it.
5. **Keep static routes static.** Verify Pages Functions invocation routes so assets do not invoke Functions; static requests are free/unlimited only when they do not invoke Functions [https://developers.cloudflare.com/pages/functions/pricing/].
6. **Be careful with Workers Caching on Paid.** Requests served from a Worker’s cache are billed at the same per-request rate when Workers Caching is enabled, although CPU is only billed on cache miss/bypass [https://developers.cloudflare.com/workers/platform/pricing/]. Caching can save CPU, not request count.

### (b) Code changes, by endpoint/file

1. **`POST /api/track` — make anonymous tracking cheap or remove it.** Require Turnstile or drop anonymous client-error writes; reject by method/content-length before parsing; sample or disable on error spikes. Every accepted call is still a Function request counting toward the shared quota [https://developers.cloudflare.com/pages/functions/pricing/].
2. **Grant/open endpoints — move pdf-lib stamping out of the request path.** Pre-stamp at staff upload time or generate stamped variants asynchronously, then make open a cheap authorised R2 pass-through. This attacks both Error 1102 on Free [https://developers.cloudflare.com/workers/platform/limits/] and CPU billing on Paid [https://developers.cloudflare.com/workers/platform/pricing/].
3. **`POST /api/auth/signin` — fail cheap.** Check rate-limit/Turnstile/body size before password hashing, session creation, and activity writes. Profile PBKDF2 invocation CPU end-to-end; the 10 ms Free ceiling is below the stated ~18 ms hashing cost [https://developers.cloudflare.com/workers/platform/limits/].
4. **Upload endpoint — stream to R2 and enforce size early.** Do not buffer multipart bodies in isolate memory; the limits page explicitly recommends streaming and avoiding large in-memory objects [https://developers.cloudflare.com/workers/platform/limits/].
5. **List/courses endpoints — reduce Function invocations per page view.** Combine data the client legitimately needs, use HTTP caching where safe, and avoid a Function call per tiny widget. Remember Workers Caching does not reduce Paid request billing [https://developers.cloudflare.com/workers/platform/pricing/].

## 5) What to monitor and alert on

- **Daily Function requests vs 100,000 Free quota**, with alerts at 50%, 80%, and 95%, and a separate view by endpoint for `/api/track`, sign-in, grant, and open. The quota resets at midnight UTC [https://developers.cloudflare.com/workers/platform/limits/].
- **Error 1027 count** (daily limit exceeded) as a pageable event [https://developers.cloudflare.com/workers/platform/limits/].
- **Error 1102 / exceeded CPU and exceeded Memory invocation statuses**, especially on sign-in and document open [https://developers.cloudflare.com/workers/platform/limits/].
- **CPU ms per invocation by endpoint** from Workers Logs/tail data; Cloudflare says CPU and wall time appear in invocation logs [https://developers.cloudflare.com/workers/platform/limits/].
- **413 responses and oversized-body attempts**, plus upload sizes [https://developers.cloudflare.com/workers/platform/limits/].
- **If Paid:** estimated daily spend using the official formula inputs — requests above 10 million/month at $0.30/million and CPU-ms above 30 million/month at $0.02/million [https://developers.cloudflare.com/workers/platform/pricing/]; alert well before the spending-limit threshold, because the limit excluding the $5 subscription can block all Workers [https://developers.cloudflare.com/workers/platform/limits/].
- **Static-vs-Function request ratio.** A sudden fall in static share suggests a routing change is forcing assets through Functions, losing the free/unlimited static treatment [https://developers.cloudflare.com/pages/functions/pricing/].

Open verification items: exact measured CPU-ms for sign-in and pdf-lib open; whether zone WAF/rate-limit rules apply on `*.pages.dev` without a custom domain; effective request-body limit on `pages.dev`; and whether Paid Worker invocations during mitigated Layer-7 DDoS are exempt from request/CPU billing. The last three were not established by the fetched pages.

## 6) Sources

- Workers pricing — Free 100,000 requests/day, 10 ms CPU, Paid $5 minimum, 10M requests and 30M CPU-ms included, static assets free, spending-limit summary: https://developers.cloudflare.com/workers/platform/pricing/
- Workers limits — account limits, Error 1027 daily-limit behaviour and midnight-UTC reset, Error 1102 CPU/memory, subrequests, memory/streaming guidance, body-size-by-domain-plan table, spending-limit behaviour: https://developers.cloudflare.com/workers/platform/limits/
- Pages Functions pricing — Functions billed as Workers, static assets free/unlimited when Functions are not invoked, shared 100,000/day example: https://developers.cloudflare.com/pages/functions/pricing/
- Pages limits — Functions count toward Workers quota/CPU; Free projects allow 100 custom domains: https://developers.cloudflare.com/pages/platform/limits/
- Cloudflare DDoS Protection about — unmetered/unlimited L3/4/7 DDoS protection on all plans; no Paid Worker billing exemption stated there: https://developers.cloudflare.com/ddos-protection/about/

Researched: 2026-12-08
