# AD10 — Cheap Scalable Architecture on Cloudflare + Supabase

**Date:** 2026-12-08 | **Stack:** React + Supabase + Cloudflare Pages, per-request stamped PDFs today

## 1) Verdict

1. Supabase Pro is cheap to ~10k students; uncached stamped-PDF **egress at $0.09/GB**, not storage, is the first bill that bites [https://supabase.com/pricing].
2. Neither edge runtime can reliably stamp or rasterize large PDFs per-view: Supabase Edge allows 256 MB / 2 s CPU [https://supabase.com/docs/guides/functions/limits]; Workers allow only 128 MB [https://developers.cloudflare.com/workers/platform/limits/].
3. Move originals to R2 once egress exceeds the included 250 GB/mo or storage approaches 100 GB: R2 storage is $0.015/GB-mo with **free egress** [https://developers.cloudflare.com/r2/pricing/].
4. Rasterize **once at ingest**, serve cacheable page images from R2, keep client overlay; reserve per-user server stamping for small files / audit copies. This is the mobile- and cost-scaling path.
5. At 50k students (base assumptions below) the recommended design costs ~$34–41/mo vs ~$178–187/mo Supabase-only — roughly 5× cheaper, and the gap widens with PDF size.

## 2) Techniques ranked by value-for-effort

### 1. R2 for originals + authenticated Worker serving — highest value
**How:** Originals live in a private R2 bucket; a Cloudflare Worker verifies the Supabase JWT, checks quota/access in Postgres, reads R2 via binding, returns stamped bytes `no-store` (current `get-document` semantics preserved). **Stops:** direct bucket-link sharing, hotlinking, Supabase egress bills. **Bypass (honest):** any authorised viewer still receives content in-browser — your current viewer takes an `ArrayBuffer`, so save/DevTools extraction by a determined user is trivial; stamping only makes a leaked copy attributable, it does not prevent capture or screenshots. **Mobile:** identifying the file is unchanged, but R2/Cloudflare egress is free so no quota trade-off. **Cost:** R2 $0.015/GB-mo, 10 GB-mo + 1M Class-A + 10M Class-B free monthly; Class B $0.36/M thereafter; egress free [https://developers.cloudflare.com/r2/pricing/]. Bucket/object limits are effectively unlimited (5 TiB/object) [https://developers.cloudflare.com/r2/platform/limits/]. **Privacy/legal:** keep bucket private, never `r2.dev` in production (rate-limited, testing-oriented) [https://developers.cloudflare.com/r2/platform/limits/]; server logs/logs contain student identifiers — minimise retention.

### 2. Ingest-time rasterization to page images in R2
**How:** At upload, render each page once to WebP at 1–2 widths, store in R2, serve pages progressively; existing CSS/canvas overlay in `WatermarkedPdf.tsx` covers screenshots. **Stops:** trivial PDF extraction, text scraping; per-page requests are cacheable and resumable on weak links. A leaked page image still shows the overlay name/email only if rendered in-browser — weaker forensic binding than a server-stamped copy. **Bypass:** screenshot/OCR and downloading each page image sequentially remain possible for a determined user; this is deterrence + attribution, not prevention. **Mobile:** best option — first page paints early, no whole-file download, no repeated 2–50 MB pulls per view. **Cost:** storage only at R2 rates above; pre-rendering avoids Cloudflare Images transformation fees (see §6). **Runs where:** *not* on either edge — Workers cap memory at 128 MB [https://developers.cloudflare.com/workers/platform/limits/] and Supabase Edge caps CPU at 2 s, memory 256 MB, and does not support multithreaded native libs such as sharp/libvips [https://supabase.com/docs/guides/functions/limits]. Run the rasterizer once per document on a normal Node/Python ingest job (operator machine/CI/small VM); cost is one-time per document, not per student-view.

### 3. Keep per-request pdf-lib stamping, but only for small PDFs
**How:** Reuse `_shared/stamp.ts` in Supabase Edge or a Worker. **Stops:** casual redistribution — every leaked copy names licensee/email/date. **Limits:** Supabase Edge: 256 MB memory, 2 s CPU per worker, 150 s idle timeout (Free) / 400 s duration (Pro+) [https://supabase.com/docs/guides/functions/limits]. Workers Paid: 128 MB memory, 30 s default CPU (max 5 min), 10 ms on Free — pdf-lib stamping is therefore a Paid-plan-only path [https://developers.cloudflare.com/workers/platform/pricing/]. A 50 MB upload (your current cap in code) plus pdf-lib's in-memory load/save will very likely exceed both memory ceilings; benchmark before trusting this for large scanned exams. **Mobile:** worst option — whole file must transfer and parse before page 1. **Cost:** see formulas in §3.

### 4. Aggressive caching of *unstamped* assets; never cache stamped bytes
**How:** Originals/rasters: long-lived CDN cache keyed by document+page+width (no identity). Stamped PDFs/image responses for a named user: `Cache-Control: no-store`, `Vary` on auth. **Stops:** origin/egress load for repeat views; prevents a stamped copy being served to another student from cache. **Bypass:** a cacheable unstamped page image fetched via a leaked signed URL is shareable until expiry — use short-lived signed URLs and expect leakage within the window. **Mobile:** cacheable pages are the single biggest weak-connection win.

### 5. Turnstile on auth / code-redemption / stamp endpoints only
**How:** Managed/non-interactive widget on login and offline-code redemption; verify token server-side before issuing a session or stamped file. Cloudflare describes Turnstile as a smart CAPTCHA alternative embeddable without proxying traffic, running non-interactive browser challenges [https://developers.cloudflare.com/turnstile/]. **Stops:** credential-stuffing and automated code-guessing at scale. **Does not stop:** a legitimately logged-in student screenshotting. **Mobile:** extra JS/challenge on old WebViews can fail honest students — apply at account gates, never per page-view. **Cost/privacy:** *unverified in this research* — the Turnstile pricing URLs attempted returned 404, so no price is asserted here; confirm current pricing before budgeting. Cloudflare states it processes only data strictly necessary for the security function [https://developers.cloudflare.com/turnstile/].

### 6. Cloudflare Images transformations — optional, usually unnecessary
Paid Images charges $0.50 per 1,000 *unique* transformations after the first 5,000/month (unique = source × parameters, repeated views free), stored images $5/100k/mo, delivered $1/100k/mo [https://developers.cloudflare.com/images/pricing/]. Because billing is per unique transformation, cost scales with catalogue size, not students — but pre-rendering two widths into R2 (e.g. 16 GB ≈ $0.09/mo billable beyond R2's free 10 GB [https://developers.cloudflare.com/r2/pricing/]) is cheaper than paying per unique transform for a fixed catalogue. Use Images only if you need many on-demand sizes.

Pages hosts only the SPA: max single asset 25 MiB, so PDFs must never be deployed as Pages assets [https://developers.cloudflare.com/pages/platform/limits/]; Pages Functions bill as Workers [https://developers.cloudflare.com/pages/platform/limits/].

## 3) Concrete recommendation for this stack

**Formulas (base case):** `S`=students/MAU, `V`=views/student/mo (assume 20), `A`=avg PDF MB (assume 2), `G`=stored GB, `E = S·V·A/1024` GB egress, `Views = S·V`.

*Supabase-only (Pro), stamped bytes uncached:*
`$25 + max(0,G−100)·0.0213 + max(0,E−250)·0.09 + max(0,Views−2M)/1M·$2 + max(0,S−100k)·0.00325`
Pro includes 100k MAU then $0.00325/MAU, 250 GB egress then $0.09/GB, 250 GB cached egress then $0.03/GB, 100 GB storage then $0.0213/GB, 2M Edge invocations then $2/M [https://supabase.com/pricing]; Edge pricing confirms $2/M over quota [https://supabase.com/docs/guides/functions/pricing]. The $25 includes a $10 compute credit covering one Micro instance [https://supabase.com/pricing]. *Verify in your dashboard whether Edge-function response bytes count as egress or cached egress — that classification was not stated on the fetched pages, and it changes the $0.09 vs $0.03 rate.*

*Recommended (Supabase Auth/DB + R2 originals + Worker stamp, CPU=200 ms/stamp assumed — benchmark yours):*
`$25 + max(0,G−10)·0.015 + $5 Workers Paid + max(0,Views·200−30M)/1M·$0.02 + R2 Class-B overage (reads−10M)/1M·$0.36`
Workers Paid: $5/mo minimum, 10M requests included then $0.30/M, 30M CPU-ms included then $0.02/M CPU-ms, no egress charge [https://developers.cloudflare.com/workers/platform/pricing/]. R2 reads (Class B) are free to 10M/mo [https://developers.cloudflare.com/r2/pricing/].

| Students | Views/mo | Egress | Supabase-only (G=5) | Supabase-only (G=500) | Recommended (G=5) | Recommended (G=500) |
|---|---|---|---|---|---|---|
| 1,000 | 20k | 39 GB | $25.00 | $33.52 | $30.00 | $37.35 |
| 10,000 | 200k | 391 GB | $37.65 | $46.17 | $30.20 | $37.55 |
| 50,000 | 1M | 1,953 GB | $178.30 | $186.82 | $33.40 | $40.75 |

Sensitivity: at `A=5 MB, V=50`, per-student egress is 250 MB — 10k students generate ~2.4 TB, making Supabase egress alone ~$197/mo overage, while R2/Worker egress stays free. Plug your measured `A` and `V` into the formulas; the crossover is egress-driven, not student-count-driven. MAU costs $0 until 100k on Pro [https://supabase.com/pricing], so MAU is not your constraint in these scenarios.

**Implementation sketch**
- DB: add `documents.storage_provider`, `r2_key`, `page_count`, `raster_status`; keep `document_views` quota check *before* stamping.
- `supabase/functions/get-document` — keep as small-file fallback and audit path; add a size/page guard routing large files to raster mode (threshold set by benchmark, given 256 MB/2 s limits [https://supabase.com/docs/guides/functions/limits]).
- New Cloudflare Worker `stamp-worker` (`wrangler.toml` with R2 binding, `limits.cpu_ms` raised from 30 s default toward 5 min max [https://developers.cloudflare.com/workers/platform/limits/]): verify Supabase JWT → check ban/quota → `R2.get` → reuse `stamp.ts` logic → `no-store` response. Workers subrequests to bound services are not billed as extra Worker requests [https://developers.cloudflare.com/workers/platform/pricing/].
- Ingest job `scripts/rasterize` (off-edge): on upload, render `pages/{docId}/{page}-{800,1600}.webp` to R2, write manifest; set `raster_status=ready`.
- Frontend: add a page-image viewer mode reusing the existing overlay; keep `WatermarkedPdf` for stamp-on-demand. Pages deployment unchanged.

**Staged migration:** (0) Now, small library: stay Supabase-only, but budget Pro $25 — Free includes only 5 GB egress, 1 GB storage, 500 MB DB and pauses after 1 week of inactivity [https://supabase.com/pricing], which a seasonal exam portal will hit. Note Pro's spend cap is on by default [https://supabase.com/pricing] — decide consciously whether overage should block or bill. (1) Trigger: egress >200 GB/mo **or** storage >80 GB → move originals to R2 (Super Slurper/Sippy migration is free to use; you pay only resulting R2 ops [https://developers.cloudflare.com/r2/pricing/]). (2) Trigger: views >2M/mo, stamped egress >$50/mo, or large-PDF stamp failures → raster images become default; stamping becomes on-demand. (3) At 50k: the table above.

## 4) Risks, false positives, what to measure

- **Shared devices / shared accounts:** device-id cookie flags and name+email stamps punish entire households/classrooms sharing one phone; a shared access code means one student's abuse can burn the group's 120 views/hour quota. Measure quota blocks per account/device/IP before auto-banning.
- **University NAT:** thousands of students behind one IP will look like a botnet to rate-limiters and Turnstile. Measure Turnstile fail/pass by device/network; exempt nothing blindly, but alert on spikes.
- **Seasonal pausing:** Free projects pause after 1 week of inactivity [https://supabase.com/pricing] — the portal may be idle between semesters and dead at exam time. Pro removes pausing [https://supabase.com/pricing].
- **Stamp failures on honest files:** fail-closed behaviour (correct for copyright) locks students out when a large scanned PDF exceeds edge CPU/memory. Measure stamp success rate and p95 CPU-ms/memory by file size and page count; route failures to raster mode, don't just error.
- **Privacy harm of the deterrent itself:** every leaked copy publicly exposes a student's name+email — that is the deterrent, but it also doxxes the victim and creates PII retention duties in `document_views`/activity logs. Get consent at signup, define log retention, and take proper advice on Lebanese obligations (not researched here).
- **Measure continuously:** egress GB and which Supabase bucket it lands in, views/student, average PDF MB, R2 Class-B reads, Worker CPU-ms per stamp, cache-hit ratio for page images, and false-positive rate of abuse flags. Re-run the §3 formulas monthly with measured, not assumed, `A` and `V`.

## 5) Sources

- https://supabase.com/pricing — Pro $25, MAU/egress/storage overage rates, Free limits and 1-week pausing, compute credits.
- https://supabase.com/docs/guides/functions/limits — Edge limits: 256 MB, 2 s CPU, durations, no sharp/libvips.
- https://supabase.com/docs/guides/functions/pricing — Edge invocations $2/M over quota.
- https://developers.cloudflare.com/r2/pricing/ — R2 $0.015/GB-mo, Class A/B prices, free tier, egress free, migration tools.
- https://developers.cloudflare.com/r2/platform/limits/ — R2 unlimited storage/objects, r2.dev not for production.
- https://developers.cloudflare.com/workers/platform/pricing/ — Workers Paid $5, request/CPU-ms inclusions and overage, no egress charge.
- https://developers.cloudflare.com/workers/platform/limits/ — 128 MB memory, CPU limits, 100 MB request-body (Free/Pro zones).
- https://developers.cloudflare.com/pages/platform/limits/ — 25 MiB asset max; Functions bill as Workers.
- https://developers.cloudflare.com/images/pricing/ — $0.50/1k unique transformations after 5k free.
- https://developers.cloudflare.com/turnstile/ — Turnstile overview and data-minimisation statement (pricing page attempts returned 404; price unverified).

Researched: 2026-12-08
