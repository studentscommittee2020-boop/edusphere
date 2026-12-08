# Forensic and Invisible Watermarking — Research Note AD03

## 1. Verdict in 5 lines

1. Nothing in your stack can stop a determined attacker who can screenshot, photograph, OCR, or retype a page; watermarks only deter casual sharing and help attribute a preserved leak.
2. Your existing visible server stamp + canvas watermark + CSS overlay is the best value-for-effort layer and should stay primary, hardened with a per-view token.
3. Cheapest useful addition: embed a per-view ID in footer, PDF metadata, and seeded watermark variations, stored server-side for leak lookup.
4. Pixel steganography and zero-width text marks are weak for white-background exam pages and phone workflows; neural and commercial systems claim photo robustness but bring cost, training, and integration weight incompatible with near-free Supabase/Cloudflare at scale.
5. Never auto-accuse or auto-ban from an invisible decode alone; the main open-source library itself warns it “cannot guarantee to decode the original watermarks 100% accurately even though we don’t apply any attack” [https://github.com/ShieldMnt/invisible-watermark].

## 2. Techniques ranked by value-for-effort

Ratings mean: **Stops determined** = prevents a motivated attacker; **Deters casual** = discourages ordinary forwarding and identifies preserved copies; **Theatre** = looks forensic but disappears in the leak channels that matter.

### 1. Visible tiled watermark — server PDF + canvas + CSS overlay
- **How it works:** Your server stamps diagonal name/email on every PDF page, pdf.js draws it into canvas, and CSS repeats it over screenshots. Tiling covers most crops.
- **What it stops / deters:** Deters casual sharing because the leaker’s identity is visibly on the artefact. It survives ordinary screenshots, saved stamped PDFs, and casual phone photos of the screen.
- **Bypass:** A determined attacker can still capture an area, photograph one question, OCR/retype content, or redistribute a transformed copy where text remains readable but attribution becomes inconvenient. No fetched source shows a visible tile preventing manual transcription; by construction, content made readable to honest students is capturable.
- **Mobile impact:** Already paid for. Keep opacity/density low enough for low-end Android legibility and weak-network page weight; a heavier overlay adds no bandwidth if done in canvas/CSS.
- **Cost/privacy/legal:** Near-zero marginal cost in your current edge stamp. Privacy cost is real: name+email on every page is personal data exposed in every leak; tell students in terms, minimise to name + short code where possible, and get local legal advice — no Lebanese-law source was fetched or verified here.

### 2. Per-view forensic visible/micro variations + metadata token
- **How it works:** Derive a short view token and seed from `view_id` (not raw email): vary tile offset/angle slightly, put token + date in footer, and store token hash, seed, document, user, device, and timestamp in `document_views`. Set PDF Subject/Keywords/Producer to include the token hash. Your current `stamp.ts` already sets Subject, Keywords, and Producer with pdf-lib.
- **What it stops / deters:** Deters casual leaks and, crucially, attributes a preserved PDF or readable screenshot/footer even if the name tile is cropped. Partial crops still contain footer/token in many cases.
- **Bypass:** Metadata dies if the leak is a screenshot/photo/OCR text; visible token dies if footer is cropped out. Treat metadata as evidence for “original bytes leaked”, not phone-photo evidence.
- **Mobile impact:** Negligible if token is short and hashing is server-side in the existing `get-document` call. Avoid per-page network calls.
- **Cost/privacy/legal:** Near-zero. Prefer HMAC/token lookup over embedding raw email in metadata. Retain view logs only as long as needed for abuse handling; state retention in student terms.

### 3. Invisible text-layer marks — zero-width, kerning/word-spacing, white text, PDF metadata only
- **How it works:** Encode bits between characters/words, vary spacing, or hide text in the PDF text/content layer or metadata.
- **What it stops / deters:** Only helps if the leaked artefact is the original PDF bytes or extracted text. It is theatre for screenshots, photographs, print-and-scan, OCR, and copy shown in WhatsApp images, because those channels carry rendered pixels, not your text layer.
- **Bypass:** Re-saving, printing to PDF, OCR, screenshot, or photo discards the channel. This is a channel-selection fact, not a claim that a specific remover was tested; no Adobe/manual source was successfully fetched (Adobe page returned 403).
- **Mobile impact:** Server cost tiny, but extraction on Arabic/RTL exam text is risky: your current Helvetica stamping already replaces non-WinAnsi characters with `?`, and invisible characters can break search, copy for accessibility, and screen readers.
- **Cost/privacy/legal:** Cheap to add, expensive in false confidence. Hidden tracking marks need clear disclosure; do not use them as sole proof against a student.

### 4. Classical pixel steganography — open-source DWT/DCT, e.g. `invisible-watermark`
- **How it works:** `ShieldMnt/invisible-watermark` embeds bits in frequency coefficients (dwtDct, dwtDctSvd) or a RivaGAN model, blind-decodable without the original [https://github.com/ShieldMnt/invisible-watermark].
- **What it stops / deters:** At best, attributes a preserved digital image. The README says methods are “not robust to resize or aspect ratio changed crop but robust to noise, color filter, brightness and jpg compress”, and its table shows Fail for crop 7×5 (frequency method), Resize 50%, and Rotate 30° [https://github.com/ShieldMnt/invisible-watermark]. It also lists as a known defect: algorithms “do not perform well for web page screenshots or posters with homogenous background color” [https://github.com/ShieldMnt/invisible-watermark] — close to white exam pages.
- **Bypass:** Exactly your leak path: screenshot at phone scale, resize/recompress by chat apps, crop to one question, rotate/photograph at an angle. The README explicitly cautions the library is experimental and “doesn’t support GPU acceleration” for production [https://github.com/ShieldMnt/invisible-watermark].
- **Mobile impact:** Embedding server-side per page adds CPU/latency before the existing stamp; embedding client-side fights pdf.js rendering and low-end phones. It reports CPU encode times per image, but exam PDFs are multi-page documents, not single 1080p photos [https://github.com/ShieldMnt/invisible-watermark].
- **Cost/privacy/legal:** Licence is MIT on the GitHub page [https://github.com/ShieldMnt/invisible-watermark], but engineering + false-positive handling is the real cost. Do not accuse from a low-confidence decode.

### 5. Neural robust steganography — StegaStamp / RivaGAN class
- **How it works:** A learned encoder/decoder is trained against simulated distortions. StegaStamp claims decoding from photos with “variation in lighting, shadows, perspective, occlusion and viewing distance” and retrieving “56 bit hyperlinks after error correction” [https://arxiv.org/abs/1904.05343]. RivaGAN likewise targets recovery after redistribution/modification with minimal distortion [https://arxiv.org/abs/1909.01285].
- **What it stops / deters:** This is the only academic class whose stated target includes phone photographs of displayed content. That makes it *relevant*, not proven for dense Arabic/Latin exam pages, low-end phone screens, moiré, or WhatsApp recompression from your actual users.
- **Bypass:** Determined attackers can still retype/OCR, crop to un-coded regions if tiling is sparse, or degrade the image below decode threshold while keeping it human-readable. No fetched benchmark tested your PDFs, phones, or Arabic text.
- **Mobile impact:** High. Training/hosting a model, serving decodes, and keeping edge functions light on Supabase/Cloudflare are mismatched to a near-free budget and weak connections; decode would be an internal/admin service, never a student-phone requirement.
- **Cost/privacy/legal:** Research-stage for this use. 56-bit capacity after correction [https://arxiv.org/abs/1904.05343] is enough for an ID only if error handling and false-match rates are measured on controls. Budget for GPU experiments before any procurement claim.

### 6. Commercial forensic watermarking — Digimarc, Verance/Cinavia, Nagravision-style vendors
- **How it works:** Vendors embed hidden signals and provide detection/licensing ecosystems. Digimarc’s homepage claims it “embeds immutable and robust hidden signals into video, audio, images, and screens to trace leaks” [https://www.digimarc.com/]. Verance says Cinavia is part of Blu-ray and an industry requirement for UHD/4K content [https://verance.com/] — that fetched claim is about movies/TV, not your PDF exam portal.
- **What it stops / deters:** Plausible deterrence/attribution in enterprise media workflows, but the fetched homepages provide no independent benchmark on phone photos of exam PDFs, no per-student price, and no Supabase/Cloudflare integration terms. Digimarc’s homepage offers “Request a Demo” [https://www.digimarc.com/], consistent with enterprise sales; treat price as unverified until quoted.
- **Bypass:** Same fundamental limit: making content viewable allows capture and manual transformation. Vendor “immutable/robust” wording is marketing on the fetched page, not a tested result for your threat model [https://www.digimarc.com/].
- **Mobile impact:** SDK/player integration risk is outside your current pdf.js-canvas design; a server-side-only document product (not a generic media player) must be quoted explicitly.
- **Cost/privacy/legal:** Likely the highest cost and contract lock-in. Nagravision’s specific NexGuard pages returned 404 in this research, so no NexGuard claim is relied on here [https://www.nagra.com/]. Require a paid pilot with *your* artefacts and false-positive tests before any contract.

## 3. Concrete recommendation for this stack

**Keep visible primary, add cheap per-view forensics, defer pixel/neural stego until a measured pilot passes.**

Implementation sketch:

1. **`supabase/functions/_shared/stamp.ts`**: extend `StampPdfOptions` with `viewId`, `viewTokenHash`, and `seed`. Keep name/email tile; add footer `· view <shortToken> · YYYY-MM-DD`; set Subject to token hash (not only email), Keywords to `["portal-stamp", tokenHash]`, Producer unchanged. Derive tile offset/angle jitter from a server seed stored with the view.
2. **`supabase/functions/get-document/index.ts`**: after auth/quota checks and before stamping, mint `viewId` + token, `HMAC(token)` with a server secret, insert into `document_views` (`id, user_id, document_id, token_hash, seed, device_id, created_at`) only on successful stamp (preserve current fail-closed behaviour). Return token only inside stamped bytes/headers already exposed to the viewer; never expose a storage path or signed URL.
3. **`src/components/WatermarkedPdf.tsx`**: keep canvas + CSS tiles; optionally read `viewId` from response headers and render the same short token in overlay footer area. Do not add client-side steganography.
4. **New admin-only `supabase/functions/check-leak/index.ts`** (service-role/admin claim): accept uploaded leaked PDF/image, extract (a) metadata/token, (b) visible footer/token via OCR/manual review queue, (c) later, experimental pixel decode offline. Return candidate matches with confidence and the underlying view rows; never auto-ban.
5. **Offline pilot script `tools/watermark-pilot/`** (not shipped to students): render test pages, then screenshot on low-end Android, photograph screen at angles, WhatsApp-compress, crop/resize/rotate. Measure decode rate *and* false matches on unwatermarked controls. Gate: invisible layer may be used as corroboration only if control false-match rate is near zero and student-page decode survives those channels.

Data/endpoint rule: access code ≠ identity proof for punishment. Link token → registered name/email + device + timestamp, then require human review and corroboration (visible tile, view log, account sharing evidence) before sanction.

## 4. Risks, false positives, and what to measure

- **False accusation:** Shared devices and shared access codes are normal in your audience; a watermark proves a *view session/account*, not which human held the phone. The open-source README’s “cannot guarantee 100%” warning [https://github.com/ShieldMnt/invisible-watermark] is a floor, not a ceiling, for caution.
- **Partial/bit-error matches:** Resize/crop/rotate failures in the classical library [https://github.com/ShieldMnt/invisible-watermark] can produce wrong or missing bits; require exact token/hash matches for metadata and high-threshold, repeated-frame matches for any image decode.
- **Honest-student harm:** Dense/rotated tiles can hurt low-vision and Arabic readability; hidden text marks can break copy/accessibility. Measure readability complaints, page-render errors on low-end Android/iOS, stamp latency p95, and quota false-positives before adding layers.
- **Measure monthly:** leaks found by channel (PDF bytes vs screenshot vs photo), % attributed by visible tile vs metadata vs footer, time-to-attribution, appeals/overturns, control false-match rate in pilot, and whether sanctions reduced repeat leaks or merely pushed leakers to retyping.
- **Privacy/legal:** Publish that pages are watermarked with name/email/view token, why, retention period, and appeal route. Get qualified Lebanese legal advice on personal-data, evidence, and student-discipline use; this note fetched no legal source and makes no legal claim.

## 5. Sources

- https://github.com/ShieldMnt/invisible-watermark — classical DWT/DCT/RivaGAN library; warns experimental, screenshot/homogeneous-background weakness, resize/crop/rotate failures, and no 100% decode guarantee.
- https://arxiv.org/abs/1904.05343 — StegaStamp abstract; claims photo decoding under lighting/perspective/occlusion/distance with 56-bit links after correction.
- https://arxiv.org/abs/1909.01285 — RivaGAN abstract; learned robust video watermarking targeting recovery after redistribution/modification.
- https://github.com/DAI-Lab/RivaGAN — RivaGAN code/docs; training/data workflow confirms this is a model-training project, not a drop-in PDF edge function.
- https://www.digimarc.com/ — vendor homepage claiming hidden signals in screens to trace leaks and demo-led sales; no exam-PDF benchmark or price fetched (specific product URL returned 404).
- https://verance.com/ — vendor homepage; Cinavia/Blu-ray/UHD claims are entertainment-media context, not evidence for this portal.
- https://www.nagra.com/ — generic Kudelski/NAGRA homepage only; NexGuard-specific URLs returned 404, so no NexGuard performance or price claim is used.
- Unfetched/failed in this run: Adobe watermark help (403), Wikipedia Digital watermarking (429) — not cited.

Researched: 2026-12-08
