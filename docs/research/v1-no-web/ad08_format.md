# Research Note: Content-Format Protections

## 1. Summary and verdict

- No format can stop a determined viewer: the browser must receive, decrypt, and render the pixels; the analogue hole (screenshot/photo of screen) always wins.
- Today's per-request stamped PDF (see `get-document`) hands a fully redistributable, text-searchable PDF to DevTools in seconds.
- Best value: strip hidden content/metadata (cheap hygiene), then rasterize canonical files once at ingest to optimized image-only PDFs — this kills text extraction and forces screenshot+OCR for casual redistribution.
- PDF owner passwords and WASM obfuscation are theatre; a custom encrypted container is real engineering for only marginal delay over rasterization.
- Recommendation: keep the current API and viewer contract, sanitize+rasterize at ingest, stamp per request as today; build encryption only if bulk scraping is measured.

## 2. Techniques ranked by value-for-effort

Verdicts: **deters casual** / **theatre** / **stops determined** (nothing below stops determined).

### 1. Strip metadata, embedded files, active content — do now. Deters casual + prevents over-leakage.
**How:** On save, remove EmbeddedFiles/attachments, AcroForm/JavaScript/actions, XMP and DocInfo author/creator fields, unused fonts/objects, hidden layers. **Stops:** leaking more than the visible pages — embedded originals, answer files, uploader PII, annotations. **Bypass:** visible content is untouched; this protects hidden content only. **Mobile:** shrinks files, zero render cost; may break form-fill (unused here). **Cost/privacy:** dev/test time only; removes uploader PII (good data minimisation — check institutional obligations). **Unverified:** how fully `pdf-lib`'s low-level context APIs can delete catalog entries/XMP — spike-test before promising.

### 2. Rasterize to image-only PDF at ingest — best real friction. Deters casual.
**How:** Render each canonical page once to a compressed image (JPEG/WebP-in-PDF, no text/font objects); per-request `stamp.ts` then draws the name/email watermark over the raster as today. **Stops:** `pdftotext`, copy-paste, text search/indexing, font extraction, and the 10-second "save the stamped PDF and share it" path; also destroys any hidden text layer under scans. **Bypass:** canvas capture/screenshot + OCR — good on printed French/Latin, weaker on Arabic, maths, handwriting, but still usable; photographing the screen always works. **Mobile:** the main cost. Image pages are typically far larger than text pages — exact ratio varies hugely by content/dpi (unverified; measure), and on weak connections this directly hurts loading. Must use adaptive grayscale/low-dpi for text pages and validate zoom legibility against the existing 4096px canvas cap in `WatermarkedPdf.tsx`; decode memory/heat on low-end Android is a real risk. **Cost/privacy:** one-time ingest CPU, but repeated storage/egress to thousands of students — check current pricing. Accessibility loss is permanent (see §4).

### 3. Flatten text to outlines — dominated by #2. Deters casual only.
**How:** Convert glyphs to vector paths; drop fonts and ToUnicode maps. **Stops:** naive text extractors, while keeping crisp vector zoom. **Bypass:** render + OCR identical to #2; paths can be reconstructed with effort. **Mobile:** path data bloats files and pdf.js must path-render on weak CPUs. **Cost/privacy:** conversion tooling and QA per document; high risk of broken glyphs for Arabic ligatures, accents, and maths (unverified per-tool). Same accessibility loss as raster, more fragility. Only consider if raster zoom pixelation proves unacceptable.

### 4. Custom encrypted page container + WebCrypto Worker + per-session keys — real delay, poor ROI. Deters casual/bulk scripts.
**How:** Store per-page ciphertext (AES-GCM); `get-document` issues a short-lived key after auth/rate-limit; a Worker decrypts to canvas, never assembling a plaintext PDF. **Stops:** saving the network blob and opening it elsewhere; automated harvesting of usable PDFs without running the decryption path; reuse after session expiry. **Bypass:** the attacker owns the browser — breakpoint `crypto.subtle.decrypt`/Worker messages, extract key or plaintext, or screenshot. This is a decryption oracle by design. **Mobile:** GCM byte overhead is negligible, but new Worker pipeline, extra memory copies, and older Android WebView/WebCrypto quirks (unverified) add failure modes on exactly the target devices. **Cost/privacy:** highest build/support cost (key expiry, clock skew, retry/rate-limit interplay). Per-session keys add traceability already provided by the watermark; never log keys.

### 5. PDF owner password / permissions — theatre.
**How:** Set owner-password permissions (no copy/print) with empty user password. **Stops:** only compliant readers honouring the flags — a naive Acrobat user. **Bypass:** seconds; any tool (and our own pdf.js) ignores permissions, and with an empty user password the content key is derivable by anyone. A real user password would encrypt, but then the browser must be given that password automatically, collapsing to #4. **Mobile/cost:** free, but may prompt/block legitimate viewers and accessibility tools, and creates false confidence that starves better measures. Negative value here since delivery is already a custom canvas viewer.

### 6. WASM obfuscation — theatre, worst ROI.
**How:** Compile decrypt/render logic to obfuscated WASM. **Stops:** casual JS tweaking. **Bypass:** hook inputs/outputs (canvas, decrypted buffer) — no need to reverse the module. **Mobile/cost:** bundle size, compile time/memory on low-end phones, weakened CSP (`wasm-unsafe-eval`), maintenance burden. Do not do.

## 3. Concrete recommendation for this stack

**Phase A (do now, keep the contract):**
1. **New offline ingest step** (script run by council/owner, not in the Edge Function — edge CPU/memory limits unverified, check current docs): sanitize then rasterize each upload once to an optimized image-only PDF; upload only that canonical raster to the `library` bucket. Tune dpi/compression per kind (text-heavy vs diagrams) from measurements in §4 — do not guess.
2. **`supabase/functions/_shared/stamp.ts`:** extend to strip EmbeddedFiles/AcroForm/OpenAction/catalog XMP on every save (defence in depth), keeping today's watermark/footer/metadata behaviour and fail-closed semantics.
3. **`supabase/functions/get-document/index.ts`:** unchanged response contract (stamped bytes, `no-store`, `X-Watermark`); after migration, reject documents whose `format_version` is not the rasterized version.
4. **`src/components/WatermarkedPdf.tsx`:** no structural change — the key advantage of Phase A. Optionally cap zoom using native raster dpi surfaced via an existing-style header.
5. **Migration:** add `documents.format_version`, `raster_dpi`, `page_count`, `byte_size`, `source_sha256` (canonical clean file only).

**Phase B (only if bulk scraping is measured):** prototype per-page encrypted images reusing the Phase A rasters — new manifest/key response from a `get-document` variant, `src/lib/decrypt.worker.ts` (WebCrypto), and `WatermarkedPdf` accepting tiles/decrypted pages instead of one `ArrayBuffer`. Explicitly do **not** add owner passwords or WASM.

## 4. Risks, false positives, and what to measure

**Honest-student harm:** blurry small print, Arabic handwriting, and dense maths at low dpi; pixelated zoom for low-vision students; loss of search, selectable text, screen-reader and translation aids (today's canvas viewer already limits these — rasterizing makes it irrevocable, so check institutional accessibility obligations); larger files timing out on weak connections and shared devices; stripping breaking fonts/annotations; encryption/WASM failures on old Android WebViews punishing legitimate reloads. The stamped email is PII in any leak — that attribution is the point, but students need clear notice and an email-change support path.

**Measure before/after Phase A:** median/p95 bytes per page and per document; time-to-first-page and abandonment on throttled 3G/low-end Android; legibility spot-checks at 100% and max zoom (French, Arabic, maths, diagrams); OCR accuracy on samples (to know the real bar you set); render memory/heat and crash rate; Edge Function CPU/time and egress cost per 1,000 views (check current pricing); support tickets for "blurry/unreadable"; any evidence of bulk scraping (views/hour per student vs the existing 120/hour cap, multi-device anomalies) to justify or kill Phase B.

**Bottom line:** format protections raise casual redistribution from seconds to minutes and stop bulk text harvesting — worth doing cheaply via #1+#2. Against a determined student with a phone camera, the watermark's attribution and account revocation, not the file format, are your actual deterrents.
