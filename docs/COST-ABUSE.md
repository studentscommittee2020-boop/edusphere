# What makes Cloudflare charge us, and how to stop abuse

Sources: `docs/research/cost/c1_r2.md`, `c2_workers.md`, `c3_d1.md`, `c4_protect.md` (researched 2026-12-08 with live web access, every number cites an official Cloudflare page; the fifth note, the attack playbook, failed to fetch sources, so the scenarios below are written from the four sourced notes and our own code).

## The short answer
- **On the free plan nothing but R2 can ever produce a bill.** Workers/Pages Functions and D1 have hard daily limits: when an attacker burns them, API calls fail until 00:00 UTC. That is an **outage**, not a charge.
- **R2 has no hard spend cap.** It only bills above the free tier. Our bucket is private, so an anonymous attacker cannot reach it; the only ways to run R2 up are a leaked R2 API token, a compromised staff account uploading, or a student account looping document opens.
- Cloudflare's "spending limit" feature covers Workers only, not R2 or D1. Budget alerts are email only, they do not stop usage.

## Limits that matter (free plan)
| What | Free allowance | When exceeded |
|---|---|---|
| Functions requests (all `/api/*`), shared | 100,000 per day | every API call fails (error 1027) until 00:00 UTC. Static pages keep loading |
| Function CPU | 10 ms per request | request killed (error 1102). Staff sign-in measured at 18 ms but passed live; watch it |
| D1 rows written | 100,000 per day | writes and queries fail until reset |
| D1 rows read | 5,000,000 per day | same |
| D1 size | 500 MB per database | inserts fail |
| R2 storage | 10 GB-month | $0.015 per GB-month |
| R2 Class A (writes, lists) | 1 million per month | $4.50 per million |
| R2 Class B (reads) | 10 million per month | $0.36 per million |
| R2 egress | free | free |

## How an attacker could hurt us, and what we did about it
| Attack | Who | Effect | Defence |
|---|---|---|---|
| Flood `POST /api/track` | anyone, no account | burns the 100k requests and 100k D1 writes | anonymous tracking now writes nothing; per-user caps are in memory (no D1 write); page-view events removed; kill switch `TRACK_ENABLED=0` |
| Flood `POST /api/auth/signin` | anyone | each attempt wrote ledger and activity rows | rate-limited requests write nothing; ledger keys reduced from 3 to 2; failed-login rows capped per ip and email; Turnstile ready (needs a key) |
| Loop document opens | a student account | R2 reads (free up to 10M), CPU, D1 writes | per-account caps already in place: 120 opens per hour, 15 distinct documents per 10 minutes. One account can do at most about 2,900 reads a day, so R2 reads stay free |
| Upload many or huge files | a stolen staff account | R2 storage and Class A writes | per-account daily budget (council 400 files and 3 GiB, owner 1,200 and 9 GiB), early 413 on declared size, single-part uploads only |
| Public bucket or leaked R2 token | us or an attacker | unmetered reads or writes | bucket is private (`r2.dev` disabled, no custom domain, verified 2026-12-08). Never create an R2 API token unless needed; scope it to this bucket |
| Many sign-ins from many IPs | botnet | burns D1 writes | Turnstile on sign-in; a custom domain adds Cloudflare's free rate-limiting rule |

## Things only you can do in the Cloudflare dashboard
1. **Billing alerts**: Billing, Billable usage, Notifications: email alerts at $1, $5 and $10. They warn, they do not block.
2. **Turnstile** (free, works on `pages.dev`): create a widget for `edusphere-student-portal.pages.dev`; I wire the keys in. This is the best protection for the sign-in form.
3. **A custom domain** (a domain costs money, so your decision). On `pages.dev` Cloudflare's firewall, rate limiting and Bot Fight Mode do not apply. With a custom domain on a Cloudflare zone you get, free: 1 rate-limit rule (aim it at `/api/track`), 5 custom firewall rules, managed rules, Bot Fight Mode, Under Attack mode. Then redirect the `pages.dev` address to it.
4. **Check usage weekly**: Workers and Pages metrics (requests per day against 100,000), D1 Row Metrics (writes per day against 100,000), R2 operations. Act when a metric passes 50 percent.

## When to upgrade to the $5 Workers plan
Legitimate traffic from about 2,000 active students could itself approach 100,000 API requests a day. If requests reach about 60,000 a day, upgrade and set a Workers spending limit and the alerts above. Paid removes the daily request cap but bills per request and CPU, so the alerts and the spending limit matter.

## Pay guard (automatic circuit breaker)
`functions/_lib/payGuard.ts` keeps the portal inside the free tiers. On the free plan only R2 can ever bill, so the guard refuses the two actions that touch R2 once a conservative ceiling is reached (answer: 503, nothing is charged):

| Action | Default ceiling | Free tier it protects |
|---|---|---|
| Open a document (one R2 read) | 60,000 a day | 10 M reads a month |
| Upload a document (one R2 write) | 300 files and 3 GiB a day | 1 M writes a month |
| Total library storage | 8 GiB | 10 GB |

Usage comes from rows the portal already stores (`document_views`, `documents`), read in one D1 batch and cached 30 seconds per isolate: no extra writes. Each ceiling can be changed with a Pages variable (`PAY_GUARD_MAX_OPENS_PER_DAY`, `PAY_GUARD_MAX_UPLOADS_PER_DAY`, `PAY_GUARD_MAX_UPLOAD_GB_PER_DAY`, `PAY_GUARD_MAX_STORAGE_GB`). Set `PAY_GUARD_LOCK=1` to freeze opens and uploads at once. Staff can read the live figures at `GET /api/staff/pay-guard` (state ok / warning at 80 % / locked at 100 %). Requests per day on Pages Functions are not counted by the guard: that limit only stops the site until 00:00 UTC, it never bills.
