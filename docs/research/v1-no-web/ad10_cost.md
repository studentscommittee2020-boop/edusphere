# Cheap Scalable Protection Architecture: Cloudflare + Supabase

*No web access used. All limits and prices below are planning assumptions to verify in current pricing / dashboards on deploy day — check current pricing before budgeting.*

## 1. Summary and verdict

- Verdict: nothing here stops a determined legitimate student; the real goal is attribution, friction, and making casual redistribution traceable.
- Dominant cost at scale is egress and repeat stamping, not raw PDF storage.
- Keep canonical PDFs private; serve only through an authenticated server function that stamps per user.
- First move at growth is storage to R2 and upload-time optimisation, not exotic DRM.
- Move stamping to Cloudflare Workers only when Supabase Edge CPU/egress or request limits measurably hurt; measure first.

Planning formula (replace with measured values): `views/mo = students × views/student/mo`; `egress GB = views × avg stamped MB / 1024`; `stamp CPU-s = views × measured stamp seconds`. Example only: 15 views/student/mo, 3 MB average optimised PDF → 1,000 students ≈ 15k views, 45 GB egress, 5 GB stored; 10,000 ≈ 150k views, 450 GB, 50 GB; 50,000 ≈ 750k views, 2.25 TB, 500 GB. At 10 MB average, egress roughly triples. Check Supabase included egress/storage/MAU, Edge invocation/CPU/memory/time limits, and Cloudflare Workers/R2/Pages/Images pricing models — do not budget from memory.

## 2. Techniques ranked by value-for-effort

### 1. Private canonical storage in R2, mediated fetch — highest value

Works: PDFs live in a private R2 bucket; only a Worker/Supabase function with server credentials reads them. Staged later from Supabase Storage `library` bucket.
Stops: anonymous direct download, guessing object URLs, hot-linking, search indexing. This is a real stop for outsiders.
Bypass: any enrolled student can save the bytes their browser receives or photograph pages. Deterrence only against insiders.
Mobile: neutral; CDN-adjacent fetch can be faster than cross-region Supabase storage.
Cost: R2 model is storage GB-month plus operations, with zero/low egress in its pricing model (check current pricing). Eliminates Supabase storage/egress pool pressure for canonical fetches.
Privacy/legal: server credentials only; audit `storage_path`/R2 key access; no public bucket ever.

### 2. Upload-time optimisation and optional pre-rasterisation

Works: on council upload, compress/linearise PDFs, strip dead objects/fonts where safe, cap dimensions, generate page count/size metadata. Optional variant: render pages once to WebP images at upload, serve images instead of PDF text.
Stops (PDF variant): large scanned files repeatedly eating egress — the main cost lever. Raster variant stops easy text copy/select-all.
Bypass: OCR on raster is trivial; screenshot/camera always works. Raster is friction, not protection.
Mobile: optimised PDF is best on weak connections. Raster variants risk being larger, blurrier at zoom, and hostile to pinch reading unless multiple resolutions are stored.
Cost: one-time upload CPU instead of per-view CPU. Storage rises if keeping both PDF and images; egress falls only if images are smaller than optimised PDFs — measure per document class.
Privacy/legal: derivatives inherit same private access rules; OCR/raster must not expose text layer/metadata.

### 3. Per-request server stamping, as now — keep, but do not over-engineer caching

Works: current `get-document` downloads canonical PDF, stamps name/email/date via `_shared/stamp.ts`, returns `no-store` bytes, logs view. Fresh stamp ties leaked copy to a student.
Stops: clean redistribution; a leaked file identifies the account. Does not stop saving, printing to PDF via tooling, screenshots, or retyping.
Bypass: strip/replace stamp layer with PDF tools (visible watermark remains), crop footer, use camera. Determined attacker is slowed minutes, not stopped.
Mobile: one whole-file download before pdf.js renders; large files hurt weak connections regardless of stamping.
Cost: per-view download + stamp CPU + egress. Caching stamped output per `hash(user_id + doc_version + identity)` in private R2/Cache API for minutes can save CPU, but creates stored stamped copies and catastrophic leak risk if cache keying is wrong. Cached shared-by-document output would stamp everyone with the first student's identity — never do this. Usually cache only the canonical fetch internally; stamp fresh unless CPU is proven dominant.
Privacy/legal: stamped copies are personal-data-bearing; short retention, encryption at rest by platform default, never public cache.

### 4. Move execution from Supabase Edge to Cloudflare Worker when thresholds hit

Works: Worker validates the Supabase JWT, checks student/role/view logging via Supabase REST/service secret server-side, fetches from R2, stamps with the same pdf-lib logic, returns bytes.
Stops: nothing extra cryptographically; changes cost/latency scaling.
Bypass: same as (3).
Mobile: Worker near students can cut latency; no client change except endpoint URL.
Cost: Workers pricing is request + CPU-time based (check current pricing, CPU/memory/duration limits). Supabase Edge limits/CPU overages are the alternative (check current pricing). Workers are not automatically cheaper: pdf-lib needs the whole document in memory, so 50 MB worst-case files may hit memory/CPU ceilings on either runtime — benchmark the largest real PDFs before migrating.
Privacy/legal: service-role/secret stays in Worker secrets only; JWT verification must fail closed.

### 5. Client canvas + CSS overlays and viewer deterrents — near-zero marginal cost

Works: existing `WatermarkedPdf.tsx` canvas watermark, CSS overlay, context-menu/key/print guards in `DocumentViewer.tsx`.
Stops: casual right-click save, casual screenshots without identity (overlay is in shot), casual print.
Bypass: disable JS, use DevTools/network capture, second device camera. Pure theatre against a determined user; useful only as visible deterrent and screenshot attribution.
Mobile: CSS overlay is cheap; canvas watermark already paid during render. Guards must not block pinch/zoom/accessibility.
Cost: ~zero server cost; main cost is false confidence if treated as security.
Privacy/legal: name/email overlays disclose identity to anyone shoulder-surfing a shared device — acceptable per product notice, keep minimal.

### 6. Quotas, rate limits, Turnstile — cheap abuse dampers, not DRM

Works: keep per-user view rate limit (currently 120/hour in `get-document`), add Turnstile only on login/anonymous endpoints if bot traffic appears, alert on bulk-view patterns.
Stops: scripted harvesting by one compromised account, credential stuffing at login.
Bypass: slow-drip downloads below thresholds; shared-code abuse from many accounts.
Mobile: Turnstile can add friction/failure on old Android WebViews and weak networks; do not put it on every document open.
Cost: Workers/KV or Supabase counters are cheap at this scale (check current pricing); KV is wrong for PDF bytes (size/latency/consistency) and acceptable only for coarse counters; Durable Objects give accurate counters (check pricing).
Privacy/legal: IP/device/activity logging already exists — minimise retention, tell students documents are logged per page stamp notice.

## 3. Concrete recommendation for this stack

Stage 0 — 1,000 students / ~5 GB (now): stay on Supabase. Add upload optimisation and metrics (below). Accept a paid Supabase tier if free-tier pause/MAU/egress limits threaten exam-season access (check current pricing); do not migrate storage yet.

Stage 1 — trigger: egress approaching included pool, storage >~50% of plan, or Edge errors on large PDFs: move canonical files to private R2 only. Change `supabase/functions/get-document/index.ts` storage download to server-side R2 read (S3-compatible fetch from Deno), keep auth/role/rate-limit/view/activity logic identical. Add to `documents`: `storage_provider`, `r2_key`, `size_bytes`, `page_count`, `doc_version`, `optimised_bytes`. No client changes.

Stage 2 — trigger: stamp CPU/Edge invocations or latency dominate, or Supabase egress makes R2 pointless: add Cloudflare Worker `get-document` (`wrangler.toml`, Worker secrets only). SPA calls Worker `/api/document` with existing Supabase JWT; Worker verifies JWT, reads/writes Supabase via REST with server secret, fetches R2, reuses stamp logic, returns `no-store` PDF. Keep Supabase function as rollback. Pages stays static SPA only.

Stage 3 — only if measured: pre-rasterised page images in R2/Woker cache for the worst scanned PDFs, with per-user canvas/CSS overlay retained. Do not roll out universally.

Never: public R2, signed URLs handed to browser for stamped files, shared CDN cache of stamped PDFs, client-only watermark as the sole control.

## 4. Risks, false positives, and what to measure

False positives hurting honest students: rate limits hit by retry storms on weak connections or shared school NAT/IP; one shared device/phone changing student identity mid-session; name/email corrections making stamps wrong; cache keyed by device instead of user leaking another student's stamp — treat as incident. Print/key guards confusing legitimate accessibility tools.

Measure weekly: views/student, distinct documents/user/day, stamped MB per view, egress GB, stamp p50/p95 ms and failures by PDF size/page count, Edge/Worker invocations and CPU, 429/500 rates, cache hit rate if any, R2 storage/ops, login failures. Alert on bulk harvesting patterns, not single heavy honest cramming sessions.

Bottom line: spend first on private R2 storage, smaller PDFs, and attribution stamping; spend on Workers migration only when dashboards prove Supabase is the bottleneck.
