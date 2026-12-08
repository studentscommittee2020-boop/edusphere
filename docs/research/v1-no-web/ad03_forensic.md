# AD03 — Forensic and invisible watermarking

## 1. Summary and verdict
Anyone receiving PDF bytes can extract, photograph, OCR, or retype them; no watermark stops a determined attacker.
Watermarking here is deterrence plus attribution, not copy protection.
Best value: a per-copy visible short code on the existing stamp, backed by the same ID in metadata and invisible text.
Pixel steganography and kerning watermarks are poor value for scanned, phone-heavy PDFs in a lightweight edge function.
Never accuse from one mark alone: require two independent channels plus view/device history, because accounts and devices are shared.

## 2. Techniques ranked by value-for-effort

### 1. Per-copy visible short code and seeded layout jitter
**How:** Extend the existing server stamp in `stamp.ts`: keep tiled `name · email` and footer, add an 8-character unambiguous short code to every footer, and derive tile offset/angle jitter deterministically from the copy ID. **Stops:** casual screenshot, photo, print, and forwarding leaks — the image itself names the copy. **Bypassed by:** cropping between tiles, blurring/inpainting, photographing one clean region, OCR-and-retype, or borrowing someone's account. **Mobile:** no client cost; footer code must stay legible at phone size without covering questions. **Cost:** near-zero marginal CPU in the existing per-request stamp. **Privacy/legal:** email is already exposed visibly; the short code is a more private identifier, and Arabic-only names become `???` under Helvetica/WinAnsi, so the code matters. **Verdict: deters casual users and traces screenshots — highest value.**

### 2. Per-user PDF metadata token
**How:** Put a random `copy_id` UUID in Keywords (and the short code in Subject, alongside existing Producer) via pdf-lib's `setKeywords`/`setSubject`; readable with any document-properties tool. **Stops:** casual forwarding of the intact file — the normal WhatsApp/USB leak. **Bypassed by:** one-click metadata stripping, re-saving in most editors, print, or screenshot. **Mobile/cost:** zero rendering and near-zero compute; storage is one DB row. **Privacy/legal:** a pseudonymous UUID is preferable to embedding more email copies; the mapping to a student is personal data and needs access control and a retention limit. **Verdict: cheapest trace for intact files, trivially stripped by anyone motivated.**

### 3. Invisible extracted-text token
**How:** `drawText` the copy ID at ~3pt with opacity 0 in a page margin on every page; text extractors read it regardless of rendering. This is the practical substitute for zero-width Unicode: standard Helvetica/WinAnsi cannot encode U+200B and the current sanitizer turns it into `?`, and extractors normalize zero-width characters away anyway. **Stops:** intact-file forwarding and copy-paste extraction, including scanned-source PDFs because the overlay text is added by us. **Bypassed by:** stripping transparent text, rasterize-and-OCR, or retyping. **Mobile/cost:** negligible bytes, no rendering cost. **Privacy/legal:** pseudonymous if the token is the UUID, not the email; disclose fingerprinting in student terms. **Verdict: cheap independent second channel — verify extractor behaviour before shipping, as some tools may skip fully transparent text.**

### 4. Text-position / kerning watermark
**How:** Encode bits in sub-point glyph or word-spacing offsets in the content stream; decode positions from the file. **Stops:** intact forwarding only; invisible when reading. **Bypassed by:** rasterize-and-OCR, coordinate rounding, reflow, or any re-save. **Mobile:** none if it worked. **Cost/effort:** high — pdf-lib's high-level API cannot rewrite existing glyph placement, so this means fragile low-level content-stream parsing across subset fonts and encodings, and scanned exam PDFs have no glyphs to modulate. **Verdict: defer; only revisit if most PDFs prove born-digital.**

### 5. Pixel-domain steganography
**How:** LSB or spread-spectrum/DCT marks in embedded images or rendered canvas pixels. **Stops:** LSB at best survives a lossless digital screenshot; robust DCT theoretically survives recompression. **Bypassed by:** JPEG/WhatsApp recompression, screenshot scaling, and especially photos (moiré, perspective, glare) — the exact leak this audience produces. **Mobile/cost:** worst option: pdf-lib does not rasterize pages, so the edge function would need an image pipeline over up-to-50 MiB/multi-hundred-page files (check current CPU/memory limits and pricing before considering it), and client-side pixel reads collide with the viewer's already-capped bitmap budgets on low-end phones. **Verdict: theatre for photos, expensive research project overall. Do not implement.**

### 6. Canary documents / per-user content variants
**How:** Vary question order, numbers, or whitespace per copy so the leaked content itself identifies the source. **Stops:** even screenshot leaks, if the variant text is readable. **Bypassed by:** two students diffing copies and picking the common version, or colluding to vote out differences. **Mobile/cost:** per-copy generation and storage; scanned sources cannot be varied without regenerating exams. **Privacy/legal/fairness:** different questions per student breaks shared answer keys, discussion, and support, and invites fairness complaints. **Verdict: powerful for generated exams, disproportionate here — use watermark-code variants as the canary instead.**

## 3. Concrete recommendation for this stack

**Data (next migration after 101):** add to `document_views` — one row already exists per served copy — `copy_id uuid unique`, `short_code text unique`, `device_id`, `ip`, and `stamp_version int`. Keep service-role writes; verify staff-read RLS matches the tracing need. This avoids a new table and reuses the existing insert-before-response, fail-closed flow.

**`supabase/functions/_shared/stamp.ts`:** extend `StampPdfOptions` with `copyId` and `shortCode`. (a) Footer becomes `Licensed to … · <shortCode> · <date> · not for distribution`. (b) Seed tile positions from `copyId` bytes (±12pt jitter) passed into `watermarkPositions`. (c) `setKeywords(["portal-stamp", copyId])`; Subject gains the short code. (d) Per page, `drawText("EDU " + copyId, {x:24, y:6, size:3, opacity:0})`. Gate rollout on a corpus test across born-digital and scanned PDFs confirming extraction by common tools and no visible specks.

**`supabase/functions/get-document/index.ts`:** after eligibility and identity checks, generate `copyId` (WebCrypto UUID) and an 8-char short code from an unambiguous alphabet (no `0/O/1/I/L`). Pass both to `stampPdf`, then insert them with the existing `document_views` insert; on insert failure return 500 and never return the bytes, exactly as today. Add the code to the `X-Watermark` header in `buildStampedPdfHeaders`.

**Client (`types/portal.ts`, `portalApi`, `WatermarkedPdf`):** add optional `copy_code` to the watermark value and append it to the canvas/CSS overlay text, so a screenshot cropped above the server footer still carries the code. Keep it optional for backward compatibility.

**Tracing, no new endpoint:** owner/council playbook — read the visible code from a screenshot/photo, or extract metadata plus text from an intact file; look up `short_code`/`copy_id`; require the code lookup plus at least one invisible/metadata match, then corroborate with view time and device/activity logs. A staff-only lookup endpoint can come later; a public one only adds attack surface.

**Deferred:** kerning and pixel marks only if real leak samples show recompressed images dominate *and* a prototype on the actual corpus out-decodes the visible code.

## 4. Risks, false positives, and what to measure

**False accusation is the main harm.** Attribution identifies an account, not a person: shared access codes/accounts, family or borrowed phones, an unlocked session, device cookies persisting on shared browsers, and common or transliterated names all break the chain. A token can also be transplanted by anyone holding the victim's copy to frame them; an HMAC over the token authenticates its syntax, not who leaked it. Mixed pages from two copies (conflicting codes) indicate collusion, not a single culprit. Policy: one channel = lead, two channels plus history = grounds to investigate, never automatic revocation.

**Student-facing risks:** Arabic-script names render as `???` in tiles (measure prevalence; the code/email carry the trace); jitter and added footer text must not obscure questions on small, low-brightness screens; invisible text pollutes copy-paste from downloaded files, which some students will legitimately do for quotes. Privacy: the copy map links purchases to IP/device — restrict to owner/council, audit lookups, set a retention/deletion schedule, tell students copies are fingerprinted, and get advice on current Lebanese personal-data obligations (unverified here).

**Measure:** (1) corpus baseline — % scanned vs born-digital, pages/MB distribution; (2) lab recovery rate per channel after intact forward, PNG screenshot, JPEG recompress, print-scan, and phone photo, with pass thresholds set before rollout; (3) production stamp latency/error regression and added bytes; (4) per incident — channel decoded, channels agreeing, time to trace, appeals and outcomes; (5) readability/support complaints. If visible-code recovery from real screenshots is high, the expensive techniques are unjustified regardless of lab elegance.
