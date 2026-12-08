# AD01 — Browser rendering strategies

## 1. Summary and verdict

1. Current design is strong casual deterrence plus traceability, not prevention: the device owner can always extract the bytes or the pixels.
2. Canvas, WebGL, shadow DOM, tiling and anti-copy handlers change extraction effort, never its possibility, because the browser must receive renderable data.
3. Keep and cheaply harden the existing memory-only pdf.js canvas viewer; do not fund WebGL or shadow DOM.
4. Server-side per-page raster delivery is the only option that materially raises bulk-theft cost, at high build, bandwidth and mobile-UX cost.
5. Real protection is per-request authorisation, stamped watermark, logging and revocation — not rendering obscurity.

## 2. Techniques ranked by value-for-effort

Tags: **DETER** = raises effort / stops casual users. Nothing below **stops** a determined attacker.

### 1. Memory-only stamped bytes, no signed URL, blob/object URL or download button — DETER, best value (already built)
- **How:** `get-document` returns per-request stamped bytes with `no-store`; `WatermarkedPdf` calls `getDocument({data: data.slice(0)})`. No `URL.createObjectURL`, `<embed>`, download anchor or print button; toolbar is zoom-only.
- **Stops:** Save-As, open-in-new-tab, browser cache/history reuse, sharing a leaked URL.
- **Bypass:** Network-tab “copy response”, replaying the fetch with your own JWT via script/curl, or reading the buffer in DevTools console. Extracted PDF is still stamped, so it is attributable unless re-stamped/cropped.
- **Mobile:** No cache growth, but full file + `slice()` copy + worker copy can OOM low-RAM phones on large PDFs; no first page until the whole file arrives.
- **Cost:** No new infrastructure; existing function invocations/egress only — check current pricing.
- **Privacy:** `no-store` is valuable on shared devices; bytes still sit in the JS heap while open.

### 2. Canvas-only rendering, text layer never mounted — DETER (already built)
- **How:** Custom loop renders each page `page.render({canvasContext, viewport})`, then draws watermark into the canvas. pdf.js's default viewer and `TextLayer` are never used.
- **Stops:** Select/copy (Ctrl+A, long-press), text scraping, clean re-distribution as selectable text from the viewer.
- **Bypass:** Steal the underlying `ArrayBuffer` (the text is in the PDF), `canvas.toDataURL()/toBlob()` per page, screenshot, OCR, or photograph the screen.
- **Mobile:** Avoids expensive text-DOM layout, but removes search, selection, translation and meaningful screen-reader text — canvas is only labelled “Page N of M”.
- **Cost:** None additional.
- **Privacy/legal:** Watermark burned into pixels makes screenshots attributable. Accessibility risk for visually impaired students — check current local requirements; do not describe canvas as DRM.

### 3. Visible-page rendering with bitmap eviction — DETER / performance (already built)
- **How:** `IntersectionObserver` renders only nearby pages, caps bitmap scale/dimension, and zeroes off-screen canvases (`canvas.width = 0`).
- **Stops:** Harvesting every page bitmap at once from the DOM; prevents the tab retaining a whole long document at 3× zoom.
- **Bypass:** Scroll-and-capture page by page, or skip rendering entirely and take the bytes.
- **Mobile:** Essential here — avoids crashes and heat on cheap Android/iOS, at the cost of re-render CPU/battery when returning to a page.
- **Cost:** None. **Privacy:** Evicted bitmaps reduce what lingers if a shared device is taken after viewing.

### 4. Hardened pdf.js loading: data not URL, no range/stream/auto-fetch, same-origin worker — DETER, cheap
- **How:** Keep `data:` loading; add `disableRange`, `disableStream`, `disableAutoFetch` and (tested) `isEvalSupported: false`; keep the worker as a same-origin build asset (`?url`), never a CDN. **Unsure:** exact option names/support vary by pdf.js version — verify against the installed `pdfjs-dist` types and test corpus before shipping.
- **Stops:** Blob-URL guessing/reconstruction, third-party worker substitution, some eval-based attacks.
- **Bypass:** None of this hides bytes from the worker heap or DevTools breakpoints.
- **Mobile:** Neutral for `ArrayBuffer` loading (already a full download); would actively hurt weak connections if ever switched to progressive URL loading — do not switch.
- **Cost:** None. **Privacy:** Same-origin worker avoids sending document data to third-party CDN logs.

### 5. Server-side per-page raster / true tiling — DETER (strongest vs bulk theft, worst ROI; not built)
- **How:** Server renders each page (or zoom tiles) to a stamped image; client fetches only the current page via an authenticated endpoint and never receives a PDF.
- **Stops:** One-fetch whole-document theft, text extraction from stolen bytes, offline redistribution of the original.
- **Bypass:** Scripted page-by-page fetching (rate limits slow it, not stop it), screenshot/OCR per page, photograph the screen.
- **Mobile:** Small first-page payload possible with low-res pages, but many requests, re-render latency and zoom blur on weak connections; loses crisp pinch zoom.
- **Cost:** Highest — server CPU/memory per view, storage and egress at scale. Supabase Edge limits for PDF rasterisation are **unsured — check current pricing/limits**.
- **Privacy:** Per-page stamped images plus per-page server logs give the best audit trail.

### 6. Print/save/copy deterrents and `@media print { body { display:none } }` — THEATRE (keep as friction only)
- **How:** Already present: context-menu/drag prevention, Ctrl+P/S capture, `select-none`, print CSS in both viewer files.
- **Stops:** Accidental printing and naïve right-click/long-press save by honest or confused users.
- **Bypass:** Disable JS/guards, print emulation in DevTools, another browser, OS screenshot, or a camera. The analog hole cannot be closed in a browser; phones have no Ctrl+P anyway.
- **Mobile:** Near-irrelevant; OS screenshot is the main casual path and is unblockable from web content.
- **Cost:** None. **Privacy/false positives:** Never treat a triggered guard as abuse evidence.

### 7. Shadow DOM around canvas/watermark — THEATRE, negative ROI
- **How:** Render viewer inside a shadow root so casual DOM queries/extensions cannot easily find canvas or watermark nodes.
- **Stops:** Cookie-cutter scraping snippets.
- **Bypass:** DevTools flattened tree, screenshot, `canvas.toBlob()`, or simply stealing the network bytes. Shadow DOM is encapsulation, not encryption.
- **Mobile:** CSS, print, pinch and focus bugs across mobile browsers for near-zero gain.
- **Cost:** Refactor and device testing only. **Privacy:** May hide watermark/text from assistive tools.

### 8. WebGL rendering — THEATRE, do not do
- **How:** Draw the pdf.js canvas into a WebGL texture instead of displaying the canvas.
- **Stops:** Only the laziest `toDataURL` on the canvas element.
- **Bypass:** Screenshot, framebuffer readback, hooking the render, or taking the source bytes earlier — typically easier than using canvas.
- **Mobile:** Worst option: GPU memory/battery, WebGL context loss on cheap Androids, driver bugs, blurrier text.
- **Cost:** Build plus ongoing device support. **Privacy:** None.

## 3. Concrete recommendation for this stack

**Keep the architecture. Spend effort on forensic traceability, not rendering tricks.**

1. **`supabase/functions/get-document/index.ts` + `_shared/stamp.ts` (highest value, small):** currently the footer carries name, email and day-resolution date. Insert the `document_views` row first, return its id, and stamp a short view code (e.g. first 8 chars) into the footer and PDF metadata, and into the CSS/canvas overlay text. A leaked copy then maps to one exact view record, not just “sometime that day”. Keep fail-closed stamping, `no-store`, no signed URL.
2. **`src/components/WatermarkedPdf.tsx` (small hardening):** keep the custom canvas renderer and never mount a text layer; add the §4 pdf.js options only after checking installed types and testing a corpus (scanned, vector, large, Arabic/RTL if used); keep same-origin worker; keep eviction and bitmap caps. Wire the new view code through `DocumentAccess`/the `X-Watermark` header in `portalApi` if the overlay should show it.
3. **`src/pages/DocumentViewer.tsx`:** no change to the fetch model; verify `portalApi` never persists PDF bytes to cache/storage/service-worker (memory only), and that logout/unmount drops `access.data`. Optional, only if OOM is measured: drop the parent's copy after pdf.js loads and re-fetch on retry — note the worker still retains its own copy, so this is a memory saving, not a security boundary.
4. **`public/_headers`:** keep `frame-ancestors 'none'`; try tightening `worker-src` to `'self'` (dropping `blob:`) only after a live smoke test proves the worker still loads — if pdf.js needs the blob fallback in your version, keep it.
5. **Phase 2, gated on measured leakage:** new authenticated `get-document-page` endpoint returning one stamped raster page per request, replacing pdf.js in the client. Build it only if traced leaks actually occur; it is a large mobile-UX and cost commitment.
6. **Messaging:** keep the existing viewer notice that every page is named. Deterrence via credible attribution and revocation is doing more work than any canvas trick.

## 4. Risks, false positives, and what to measure

- **False positives that hurt honest students:** blocking print/copy and removing the text layer harms accessibility, translation and legitimate study; shared dorm NAT IPs and weak-connection retries look like harvesting; fast scrolling looks like page scraping (the viewer's highest-page tracker is a signal, not proof). Never auto-ban on client-side signals — manual review against `document_views`/activity logs first.
- **Shared devices:** the repeating email watermark is visible to anyone looking over a shoulder, and a previous student's session is the bigger leak risk than canvas extraction. Ensure logout fully clears viewer state.
- **Attribution limits:** a determined leaker can crop the footer, inpaint/re-stamp, or the naive diagonal stamp can be highlighted by comparing two students' copies. Treat watermark matches as strong investigative leads, not courtroom-proof identification.
- **Performance risks:** 50 MB documents on low-RAM devices (double buffering, iOS tab reloads) and full-download-before-first-page on weak links. These are already partly mitigated by scale caps and eviction; test on a low-end Android and 360 px viewport per release.
- **Measure:** traced-leak reports and watermark match rate; views/user/hour and same-document bursts, concurrent devices/IPs per student; `get-document` 429/5xx rates; render failures and tab reloads by device/browser; time-to-first-page by document size; support tickets about accessibility/print/copy blocks. Set thresholds *before* automating any enforcement.
- **Unsure / verify before acting:** pdf.js option names and CSP `blob:` loosening for your installed version; Supabase Edge CPU/memory limits and current pricing for any rasterisation plan.
