# Scaling and cost plan — Cloudflare-only stack

This supersedes the old Cloudflare+Supabase plan. The whole backend is now
**Cloudflare Pages + Pages Functions (`/api/*`) + D1 + R2**, one Workers
Paid plan (budget: about 5 USD per month). Sizing below is for the stated
peak of about **2,000 students**; prices and included quotas change — read
the current values from the Cloudflare dashboard on deploy day and treat
every number here that is not the 5 USD plan figure as a planning
assumption, not a quote.

## What a request actually is

- The SPA is static files from Pages (CDN-cached). Browsing the library
  shell costs no Function invocations.
- Every API read/write is a Pages Function invocation: sign-in/sign-out,
  `GET /api/me`, document lists, terms, and per document open **two**
  calls — grant (`POST /api/documents/grant`) then open
  (`POST /api/documents/open`, which reads the PDF from R2 and stamps it
  per request). Tracking events are batched client-side (flush every 5 s,
  max 25 events per `POST /api/track`), so one invocation can carry many
  events.
- D1 stores users, codes, documents metadata, grants, terms, sessions,
  and the activity feed. R2 stores only canonical PDF bytes. There is no
  database egress and no vendor egress fee for R2→Function→browser
  serving, which removes the cost driver that dominated the Supabase
  design.

## Cost drivers, in order

1. **Workers CPU per open.** Stamping is pdf-lib work proportional to
   pages and file size. This — not bandwidth — is the scarce resource.
   PBKDF2 password verification (210,000 iterations) is the other
   CPU-heavy path, but it runs once per staff sign-in, not per open.
2. **Function requests.** Sign-ins are trivial next to document traffic:
   plan with *opens* (below), not with students.
3. **D1 reads/writes + storage.** The activity feed dominates writes.
   Rows grow roughly as `students × events-per-student-per-day × 180 days`
   of retention. Example arithmetic (assumptions, not measurements):
   2,000 students × 20 events/day × 180 days ≈ 7.2M retained rows —
   check actual D1 storage/reads/writes in the dashboard and the count
   growth in the council Overview before tuning anything. Indexes on the
   hot filters (`(user_id, at)`, `(event, at)`, `(semester, track,
   course)`, grant/view lookups) are what keep reads cheap.
4. **R2 storage and operations.** Storage is the archive size (below);
   operations are one read per open plus uploads/deletes. Compressing
   PDFs before import cuts storage *and* stamp CPU at once.

## Sizing sketch for exam season (assumptions stated)

Let `O` = document opens in a month and `T` = tracking invocations per
open (small, because events batch).

```text
Function invocations ≈ O × (2 + T) + sign-ins + lists/terms/me
Stamp CPU            ≈ O × (pages × per-page stamp cost)
Retained activity    ≈ students × events/day × 180 (days)
Archive storage      ≈ sum of compressed PDF sizes
```

Worked illustration only: if 2,000 students open 12 documents each in
exam week, `O ≈ 24,000` opens/week ≈ 4–5k Function invocations/day for
grant+open alone before tracking — comfortably a Paid-plan workload, and
the reason the *burst pattern* (everyone in the hour before an exam)
matters more than the monthly average. Measure the real `O`, average PDF
size, and stamp latency from the dashboard/logs during the first term;
replace these assumptions with measurements in this file.

Memory rule of thumb: an open reads the whole PDF into memory (hard cap
50 MB) plus pdf-lib's working copy, so **50 MB is a safety limit, not a
normal file**. Target compressed files of a few MB (the existing archive
profile is ~0.5–5 MB); treat anything over ~15 MB as an import defect to
fix at the source, not as a file to push through.

## Stages

| Stage | Scale | Shape | Rough cost |
|---|---|---|---|
| 0 | local/dev, mocks | `wrangler pages dev` with local D1/R2 on 8788, or `VITE_PORTAL_MOCK=1` UI-only | 0 |
| 1 launch | up to ~2,000 peak students, archive ≲ a few GB compressed | Pages + Functions + D1 + R2 on one Workers Paid plan | about 5 USD/month for the plan; D1/R2 beyond included allowances only if the dashboard usage actually crosses them |
| 2 growth | beyond ~2,000 students or sustained CPU > plan allowance | Same architecture first: compress archive, batch/size tracking, retention, index and pagination tuning. Re-architect only on measured triggers below | 5 USD + metered overages per dashboard pricing |
| 3 re-evaluate | triggers firing after stage-2 tuning | Split design questions (for example cohort-sharded D1 or moving analytics), each with its own migration plan — not a reflex move | decision required, with owner sign-off |

There is no stage where a separate Worker, a queue, Redis, or a second
database is needed at this scale, and no stamped output is ever cached
across users: the canonical PDF in R2 is the only cached form, and
per-request stamping (with the per-view Ref code) is a product
requirement, not an inefficiency to optimise away.

## Why free tier is not a stage

Workers Paid is required for production (see `docs/DEPLOY-CLOUDFLARE.md`
step 1): pdf-lib stamping of real exam PDFs and PBKDF2 verification do
not fit the free tier's per-request CPU allowance, and exam-week request
bursts do not fit its daily request allotment. Free is acceptable only
for a short preview. Running term-time traffic on free fails as 5xx/
killed invocations under load — a capacity failure, not a code bug.

## Triggers to act (measure, then move one stage)

- Stamp latency p95 climbing above ~2 s on ordinary (≤5 MB) files, or
  CPU/memory invocation errors appearing in the dashboard.
- Monthly Function requests trending past ~80% of the plan's included
  allowance before month-end (extrapolate from the first weeks).
- D1 storage or writes approaching the plan limit shown in the dashboard,
  or activity list queries slowing despite the indexes above.
- R2 storage growing faster than the archive plan (uncompressed imports).
- Product abuse signals (Alerts tab) feeding the per-account caps —
  the 120 views/hour quota and velocity throttle are also cost caps.

First responses, in order: compress/replace oversized sources, confirm
indexes and `limit`/`offset` bounds on list endpoints, confirm tracking
batching is on, confirm the daily >180-day retention purge is running
(`meta` timestamp), then reconsider plan/architecture.

## Rules that keep it cheap

- Compress PDFs before import/upload (Ghostscript ebook-class preset);
  cap is 50 MB server-side, normal target is a few MB.
- Stamp per request from the canonical R2 object; never cache stamped
  bytes, never serve R2 URLs to browsers.
- Keep the per-account caps (120 views/hour, 15 distinct documents per
  10 minutes, device allowance) — abuse control and cost control are
  the same mechanism here.
- Bound every list (`limit`/`offset`, activity max 500) and every search
  with escaped `LIKE`; never unbounded scans of `activity_events`.
- Keep events 180 days; purge opportunistically on the daily cadence
  the code already implements.
- Record actual usage (requests, CPU errors, D1 storage, R2 size, opens)
  after the first exam week and rewrite the assumptions in this file
  from those measurements.
