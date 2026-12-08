# AD02 — Server-side rasterization and page-image delivery

## 1) Verdict in 5 lines
1. Rasterization stops text extraction and separates pages; it does **not** stop a determined attacker, who receives clean page images ready to save, OCR, and re-bind into a PDF.
2. Its real value here is mobile performance and control: lazy per-page loading, no PDF.js worker/memory blow-up, and a watermark burned into pixels.
3. Its real cost trap is per-user uniqueness: every user × page × size burned watermark is a new transformation, eroding “near-free.”
4. On-demand MuPDF/PDFium in Workers or Supabase Edge is the worst value-for-effort: tight CPU/memory limits, single-thread cost, and no extra security over pre-rendered images.
5. Pre-rasterize at upload, serve authenticated per-page WebP/AVIF from R2, burn the student identity only into pages actually viewed, and keep the CSS overlay as a second trace: deterrence and attribution, not prevention.

## 2) Techniques ranked by value-for-effort

### 1. Upload-time rasterization to private R2 + authenticated per-page delivery, with optional burned watermark — best value
**How.** At upload, convert each PDF once (MuPDF `mutool draw` is listed among MuPDF tools [https://mupdf.readthedocs.io/en/latest/]) to per-page images, e.g. 900px and 1800px WebP. Store originals privately; serve only `GET /page?n=` through a Worker that checks the Supabase session/entitlement, then optionally applies Cloudflare Images `.text()`/`.draw()` overlays — the binding accepts image bytes from R2, chaining resize and watermark draw in one operation [https://developers.cloudflare.com/images/transform-images/bindings/], with tiling via `repeat` and `opacity` [https://developers.cloudflare.com/images/transform-images/draw-overlays/].
**Stops.** Casual copy/text-select, PDF metadata/editing attacks, removing/selecting a PDF watermark layer, and whole-file download in one request. Per-page lazy loading also suits scrolling a long exam on a weak connection.
**Bypass.** Trivial for a motivated student: save each `<img>` (easier than extracting current canvases), OCR them — Tesseract accepts PNG/JPEG/TIFF and can output PDF [https://github.com/tesseract-ocr/tesseract] — then re-bind losslessly: img2pdf “directly embeds” JPEG/PNG image data into a PDF without re-encoding [https://github.com/josch/img2pdf]. A script can fetch only pages the account is entitled to, sequentially; rate limits slow, not stop, this.
**Mobile.** Best option: fetch visible ±2 pages, start at ~900px, request 1800px only on pinch-zoom. Risks loss of selectable text/search/accessibility and pixelated zoom if too aggressive.
**Cost.** R2 is $0.015/GB-month, egress free, with 10 GB-month and 10M Class B reads free monthly [https://developers.cloudflare.com/r2/pricing/] — cheap for hundreds of GB. The trap is Images: free includes only 5,000 unique transformations/month; paid adds $0.50 per 1,000 unique transformations [https://developers.cloudflare.com/images/pricing/]. Uniqueness is per source+parameters [https://developers.cloudflare.com/images/pricing/], so 20,000 students × 10 viewed pages = 200,000 transformations ≈ $97.50/month before sizes multiply. Mitigate: burn only viewed pages, one mobile size by default, `private, no-store` only for the burned response, and set a spending alert.
**Privacy/legal.** Burned name+email is personal data in every leaked image and log; use a short student code plus name, not full email where possible. Arabic needs a licensed TTF/OTF/WOFF font — Images text accepts custom fonts up to 20 MB [https://developers.cloudflare.com/images/transform-images/bindings/]. MuPDF is AGPL-3.0 or commercial [https://github.com/ArtifexSoftware/mupdf]; PDFium is BSD-3-Clause [https://github.com/pdfium/pdfium], safer for a closed commercial service.

### 2. Pre-rendered page images + client CSS overlay only (no burned watermark) — cheapest incremental step
**How.** Serve the same base WebP via `<img>` and keep the existing viewer overlay. No Images transformation per user.
**Stops.** Text copying and casual redistribution friction; leaked saved images are clean, so attribution depends on someone photographing/screenshots the overlay.
**Bypass.** Save/open image directly; MDN documents extracting a canvas image as a Blob/file with `toBlob()` [https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob], and `<img>` saving is even simpler. Determined attacker unaffected.
**Mobile/cost.** Cheapest and fastest; R2-only cost as above [https://developers.cloudflare.com/r2/pricing/]. Good Phase A to validate bytes/time-to-first-page before paying for burned watermarks.
**Privacy/legal.** Same image-bypass and licensing notes; less personal data persisted in CDN caches, but a clean leak loses traceability — the product’s core promise.

### 3. On-demand MuPDF/PDFium WASM/native in Cloudflare Workers — high effort, low gain
**How.** Worker loads the PDF, renders requested page to pixmap/image, watermarks, returns WebP. Workers support Wasm via `WebAssembly.instantiate()`, but threading is not possible and Workers run single-threaded [https://developers.cloudflare.com/workers/runtime-apis/webassembly/]. Limits are 128 MB memory per isolate including Wasm allocations, 10 ms CPU free / 30 s default paid up to 5 min, and 64 MiB worker size [https://developers.cloudflare.com/workers/platform/limits/]. Paid Workers include 10M requests and 30M CPU-ms monthly, then $0.30/M requests and $0.02/M CPU-ms [https://developers.cloudflare.com/workers/platform/pricing/].
**Stops.** Same as (1) for that page; nothing more.
**Bypass.** Identical: delivered pixels can be saved/OCRed/re-bound [https://github.com/tesseract-ocr/tesseract] [https://github.com/josch/img2pdf].
**Mobile/cost/ops.** Every cold/complex page pays render latency and CPU; a 50 MiB PDF plus renderer likely pressures 128 MB. MuPDF WASM documentation URL fetched returned 404 (unverified). Choose only if upload-time batch conversion is impossible; prefer a Cloudflare Container for native MuPDF — containers run on Workers Paid, with instance types from 256 MiB “lite” upward [https://developers.cloudflare.com/containers/pricing/] — but that adds egress pricing ($0.04/GB “Everywhere Else,” 500 GB included) [https://developers.cloudflare.com/containers/pricing/] and cold starts.

### 4. On-demand rasterization in Supabase Edge Functions — not recommended
**How.** Deno function renders page images next to current pdf-lib stamping.
**Stops/bypass.** Same image bypass as above.
**Why poor fit.** Supabase Edge limits are 256 MB memory and **2 s CPU time per worker**, with 150 s wall-clock free / 400 s Pro [https://supabase.com/docs/guides/functions/limits]; multithreading libraries are explicitly unsupported, examples given are libvips and sharp [https://supabase.com/docs/guides/functions/limits]. Invocations cost $2 per million beyond quota [https://supabase.com/docs/guides/functions/pricing]. Complex scanned/vector pages will hit CPU/memory first; you gain nothing over Workers.

### 5. Client-only canvas/image deterrents — theatre as a security boundary
Current pdf.js canvas already exposes pixels; `toBlob()` can export the canvas image [https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob], and screenshots remain. Keep context-menu deterrents only as friction; do not count them as protection. Raster delivery mainly removes the multi-megabyte PDF from the browser and the text layer.

## 3) Concrete recommendation for this stack
**Phase A (ship first).** Keep originals in the private Supabase bucket. Add an upload-time batch job — a local/GitHub-Action script using PDFium (BSD-3 [https://github.com/pdfium/pdfium]) or licensed MuPDF — that writes immutable base pages to private R2: `pages/{docId}/{page:03d}-900.webp` and `-1800.webp`. Add tables `doc_pages(doc_id,page_no,r2_key,w,h,bytes)` and reuse `document_views` for opens; log page fetches only as counters/flags, not one DB row per scroll.
**Serving.** New Cloudflare Worker/Pages Function `GET /api/docs/:id/pages/:n?size=mobile|zoom`: verify Supabase JWT + entitlement, enforce a **page-fetch** quota separate from doc opens (e.g. mobile fetches/hour with retry tolerance), fetch R2 object, return `Cache-Control: private, no-store` for entitled responses. Initially apply no Images transform; keep existing CSS overlay in a new `PageImagePdf.tsx` (IntersectionObserver, pinch via CSS transform, `srcset` 900/1800). Retain `stamp.ts`/`WatermarkedPdf.tsx` behind a flag for admin/fallback documents that fail rasterization.
**Phase B (burned trace, cost-capped).** For viewed pages only, chain Images binding: base R2 bytes → `.draw(.text("{name} · {code}",{font Arabic TTF,color,opacity}),{repeat:true})` → footer text → WebP q70. The binding supports text overlays up to 1,000 characters and 4096×4096 [https://developers.cloudflare.com/images/transform-images/bindings/]. Daily-report unique transformations; if projected cost exceeds budget, burn only a footer strip + sparse diagonal, or every page but at mobile size only.
**Explicitly do not** build per-request WASM rasterization in Workers/Supabase for v1.

## 4) Risks, false positives, what to measure
- **Shared devices:** a previous student’s cached `<img>`/screenshot may be mistaken for the current viewer; `no-store` helps network cache, not OS thumbnails/share sheets. Never auto-ban on one device-id mismatch.
- **Weak connections:** retries and zoom upgrades can exhaust a 120/hour quota and lock out honest students; count doc opens for quota, page fetches only for anomaly scoring, and exempt_failed/retried requests.
- **Carrier NAT / shared Wi-Fi:** IP-based flags will false-positive; favour account + sequential-full-document fetch pattern over IP.
- **Readability/accessibility:** baked text hurts Arabic joining, search, screen readers; test 900px exam pages on low-end Android and provide zoom size.
- **Measure:** time-to-first-page and bytes/exam at 3G, p95 page latency, Images unique transformations/day and forecast $, % documents fetched end-to-end sequentially, red-team minutes to OCR-rebuild a leaked exam, and whether burned identity survives WhatsApp recompression/cropping. Kill/adjust Phase B if attribution survives poorly or cost scales linearly with DAU.

## 5) Sources
- Cloudflare Workers limits — 128 MB, CPU/memory/size limits: https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare Workers Wasm — single-thread, no threading: https://developers.cloudflare.com/workers/runtime-apis/webassembly/
- Cloudflare Workers pricing — $5 Paid floor context, included requests/CPU-ms and overage: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare Images pricing — 5,000 free transformations, $0.50/1,000 paid, uniqueness rule: https://developers.cloudflare.com/images/pricing/
- Cloudflare Images binding — R2 bytes, text/draw chaining, font and size limits: https://developers.cloudflare.com/images/transform-images/bindings/
- Cloudflare Images draw overlays — repeat/opacity watermarking: https://developers.cloudflare.com/images/transform-images/draw-overlays/
- Cloudflare R2 pricing — $0.015/GB-month, free egress/tier: https://developers.cloudflare.com/r2/pricing/
- Cloudflare Containers pricing — instance types and egress: https://developers.cloudflare.com/containers/pricing/
- Supabase Edge limits — 256 MB, 2 s CPU, no libvips/sharp: https://supabase.com/docs/guides/functions/limits
- Supabase Edge pricing — $2/M invocations over quota: https://supabase.com/docs/guides/functions/pricing
- MuPDF — AGPL/commercial, `mutool draw`: https://github.com/ArtifexSoftware/mupdf ; https://mupdf.readthedocs.io/en/latest/
- PDFium — BSD-3-Clause alternative renderer: https://github.com/pdfium/pdfium
- Tesseract — OCR PNG/JPEG/TIFF to PDF/text: https://github.com/tesseract-ocr/tesseract
- img2pdf — lossless image-to-PDF re-binding: https://github.com/josch/img2pdf
- MDN canvas `toBlob()` — client canvas extraction: https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob
- pdf.js — current client viewer baseline: https://github.com/mozilla/pdf.js
- MuPDF WASM docs URL attempted (`https://mupdf.com/docs/wasm.html`) returned 404 — unverified.

Researched: 2026-12-08
