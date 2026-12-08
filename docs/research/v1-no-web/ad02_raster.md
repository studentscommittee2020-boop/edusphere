# AD02 — Server-side rasterization instead of served PDFs
**Stack assumed:** current `get-document` (Supabase Edge, pdf-lib stamp per request, `no-store`) + `WatermarkedPdf.tsx` (pdf.js canvas, canvas+CSS watermarks). No web check was possible: all pricing/limits below are **unverified — check current pricing/limits** before budgeting.

## 1. Summary and verdict
1. Rasterizing per page raises the bar from "save the clean PDF" to "script-fetch your own watermarked pages or photograph the screen" — it deters casual copying, it does not stop a determined student.
2. The real gain over today is attribution: pixels burned with name+email cannot be stripped by harvesting the ArrayBuffer before canvas drawing, unlike the present CSS/canvas overlay.
3. The real costs are loss of text layer (find, selection, screen readers), larger bytes for text-heavy pages, and — if watermark is burned per user — zero shared caching.
4. Generating pages on-demand inside edge/WASM limits (PDFium/muPDF) is the riskiest unknown and must be spiked, not assumed; upload-time pre-rendering amortizes CPU to once per document.
5. Recommendation: pre-render at upload, burn per-user at serve time, keep the stamped PDF as fallback, skip tile-splitting in phase 1.

## 2. Techniques ranked by value-for-effort

### 1. Pre-rasterize once at upload; burn watermark per request (best value)
**How:** At upload, render every page once (see §3 for where) to WebP/JPEG at ~1400px wide (roughly 170dpi A4; use max-width, not dpi, since page sizes vary), store privately. On view, fetch one page, composite the diagonal name·email + footer into the pixels (same identity as `_shared/stamp.ts`), encode, return `no-store`, lazy-loaded per page.
**Stops:** Casual Save-As/print-to-PDF, text extraction/copy, and clean-copy redistribution — anything a leaker forwards carries their identity, including screenshots of the image itself. This closes today's weakest point: the stamped PDF ArrayBuffer is in the browser, so a moderately technical student can save the *stamped* file and strip or ignore the canvas overlay, but at least the server stamp in that file is real; rasterization additionally removes all underlying text/vector objects.
**Bypassed by:** A script iterating the page endpoint with their own session and stitching pages; photographing the phone screen (analog hole, watermarked but the exam content is fully usable); OCR on saved images in seconds. Determined attacker: **not stopped, only traced**.
**Mobile:** Good. Only viewed pages transfer (today the whole PDF downloads before first paint), WebP decode is cheaper than pdf.js vector rendering, less heat. Weak spot: zooming 2–3× on a 1400px page is blurry for graphs/small formulas.
**Cost:** One-time rasterization; storage duplicates content (source PDF retained + ~100–250KB/page at this width, unverified per document mix). Per-view cost is image decode + text draw + encode on every page view, with **no shared cache possible** (unique per user), so egress equals today's stamped-PDF egress per view. Check Cloudflare Workers/Images and Supabase Edge per-request/CPU pricing — unverified.
**Privacy/legal:** Burned name+email is PII persisted in any saved/transmitted copy — desirable for tracing, but must never enter logs/caches; the existing viewer notice ("Your name and email are printed on every page") already covers this framing.

### 2. Pre-rasterize clean; serve cacheable images + client watermark (cheapest, weakest)
**How:** As above, but serve the clean pre-rendered page (short-lived signed/token URL per page) and rely on the existing canvas/CSS overlay in `WatermarkedPdf.tsx`; Cloudflare CDN caches the clean image across all students.
**Stops:** Only casual right-click/save and text copying.
**Bypassed by:** Everyone else, trivially: save the image from DevTools/network, or fetch the token URL directly. The forwarded copy is **clean and unattributed — worse attribution than today's server-stamped PDF**. This trades away the portal's main deterrent for cost.
**Mobile:** Best possible: cache hits, instant repeat views, minimal origin load.
**Cost:** Lowest: one render per document, then near-free serving (egress pricing unverified — check).
**Privacy/legal:** Token URLs leak into logs, browser history and shared-device caches, giving the next student on a shared phone a clean copy. Only acceptable if cost becomes existential, and even then the per-user burn in technique 1 should be preferred for exam papers specifically.

### 3. On-demand WASM rasterization per request (PDFium/muPDF in Worker/Edge)
**How:** Worker or Deno Edge function loads a WASM PDF renderer, renders the requested page, draws the watermark into the pixmap, encodes WebP. No duplicate storage; always renders the current source.
**Stops:** Same as technique 1.
**Bypassed by:** Same scraping/screenshot/OCR as technique 1.
**Mobile:** Phone side is light, but first-byte latency and timeout variance land on students with weak connections; complex pages (scanned images, transparency, many fonts) are the failure mode.
**Cost/uncertainty — the crux:** I cannot verify from knowledge whether PDFium-WASM or muPDF-WASM fits current Cloudflare Workers CPU/memory limits or Supabase Edge (Deno) limits for a heavy 50MB/100-page exam, nor its cold-start cost of shipping multi-MB WASM per isolate. Treat performance figures as unknown: a spike (§3) must measure seconds/page, peak memory and max pages on 10 real council PDFs before committing. If it passes, you save storage and upload complexity; if it fails, it fails at exam time in front of thousands of students.
**Privacy/legal:** Same as technique 1.

### 4. Tile-splitting with per-tile tokens (low value, defer)
**How:** Split each page into a grid (e.g. 2×2 or 3×3) at hi-res (~2600px wide), each tile behind a short-lived HMAC token binding user+doc+page+tile+expiry; client assembles a CSS grid/canvas. Sharp pinch-zoom without sending a huge full page.
**Stops:** Casual full-page download; slightly raises scraping effort.
**Bypassed by:** A ~30-line script fetching the tile grid within token validity and stitching — i.e., not a determined attacker. Theatre if sold as protection; legitimate only as a zoom-quality mechanism.
**Mobile:** Poor on weak connections: 4–9× requests per page, radio wakeups, token expiry mid-document on slow networks, stitching jank. Honest students pay for the attacker's inconvenience.
**Cost:** Request/CPU count multiplies; clean tiles are CDN-cacheable but then leak clean (see technique 2); burned tiles lose caching again.
**Privacy/legal:** Tile tokens proliferate in logs; expiry/clock issues create support load, not security.

## 3. Concrete recommendation for this stack

Adopt **technique 1, with rasterization done at upload time — not per request — in phase 1**, and keep today's stamped-PDF path as fallback for legacy/failed documents. Implementation sketch:

- **Migration:** add `documents.raster_status` (`pending|ready|failed`) and `document_pages(document_id, page_no, width_px, height_px, storage_path, format, bytes)`; also store per-page extracted text server-side (from pdf.js at render time) for future search/accessibility — not sent to students initially.
- **Upload-time renderer (no new native dependency):** reuse the pdf.js already bundled in `WatermarkedPdf.tsx` in the council upload flow: after the PDF is stored, render pages sequentially to canvas at bounded scale (reuse the existing `MAX_BITMAP_SCALE`/`MAX_CANVAS_DIMENSION` discipline), `canvas.toBlob('image/webp')` with JPEG fallback where WebP encode is unavailable, upload blobs via a new **staff-only** `upload-page-image` Supabase Edge function that validates caller role, page count against pdf-lib's page count, and size caps, writing to a private `library-pages/<docId>/pNNN.webp` prefix. Council uploads are rare and one-off, so browser CPU/battery cost is acceptable; a queue/Worker-muPDF variant can replace this later only if the spike in the next bullet passes.
- **Spike gate (before any per-request WASM commitment):** benchmark muPDF-WASM/PDFium-WASM in a Cloudflare Worker and in Supabase Deno on 10 representative council PDFs: cold start, seconds/page at 1400px and 2600px, peak memory, failure pages. Unverified today — do not build the serving path on it until measured against current limits (check current pricing/limits).
- **Serving:** extract the auth/ban/status/rate-limit block from `supabase/functions/get-document/index.ts` into `_shared/pageAccess.ts` (avoid drift). New `get-document-pages` returns the manifest (page count, sizes, raster status) after the same checks; new `get-page-image` fetches the base WebP, burns diagonal name·email + footer (same text as `stamp.ts`), returns WebP (JPEG fallback by `Accept`) with `Cache-Control: no-store`. Rate-limit pages/minute per user, not just document opens/hour, to slow sequential scraping.
- **Client:** add `RasterWatermarkedPdf.tsx` mirroring the current viewer's observer/pinch/zoom logic but rendering `<img loading="lazy">` pages inside the existing scroll container, keeping `PageWatermarkOverlay` as a second layer; `DocumentViewer.tsx` picks raster when `raster_status='ready'`, else the existing `WatermarkedPdf`. Optionally fetch a single 2600px-wide rendition on settled zoom >1.5× instead of tiles.
- **Fallback:** `get-document` and `stamp.ts` stay untouched; any raster failure (missing page, encode error) fails closed to the PDF path, never to a clean image.

## 4. Risks, false positives, and what to measure

- **Illegibility hurts honest students first:** small formulas, graphs and footnotes at 1400px blur at 2–3× pinch zoom; Arabic/French small text suffers most. Mitigation: the optional hi-res rendition, and test legibility on a 360px Android with weak eyesight before launch — not on a desktop.
- **Lost text layer:** no find-in-page, selection, copy-to-notes, screen-reader text, or translation. This is a real study regression and an accessibility problem; the server-side extracted text is the escape hatch if an accessible view is required, accepting that DOM text is copyable.
- **Shared devices:** `no-store` does not defeat the back/forward cache — the previous student's watermarked page can reappear for the next student, leaking both content and identity. Test BFCache behaviour explicitly.
- **False-positive abuse flags:** fast sequential page fetches are also how a student crams before an exam on a fast connection; flaky token/raster errors will look like scraping in logs. Tune thresholds on real distributions before punishing anyone.
- **Watermark vs. compression:** the burned stamp must survive WhatsApp/Telegram recompression in a forwarded screenshot and remain readable — test this literally; a stamp that compression erases is theatre.
- **Measure:** time-to-first-page and per-page latency (p50/p95) on Lebanese mobile networks; bytes and egress cost per 1,000 views vs. today's PDF path; raster failure rate per 1,000 pages; storage growth per document; legibility complaints; sequential-fetch patterns indicating scraping (full document fetched in minutes, repeatedly); and traced-leak incidents attributing a forwarded image to a student. If traced leaks don't occur but legibility complaints and costs rise, rasterization has bought theatre at real price — revert exam viewing to the stamped PDF and keep images only where they help.

**Uncertainties stated:** WASM renderer fit/performance inside current Cloudflare/Supabase edge limits, Cloudflare Images watermark/transform capabilities and pricing, Supabase Edge CPU/memory ceilings, and typical WebP page sizes for this corpus are all unverified from memory — check current pricing/limits and spike before committing.
