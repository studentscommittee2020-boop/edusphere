# AD08 — Content-format protections

## 1) Verdict in 5 lines
1. Keep the existing per-request stamped PDF for most content; it gives attribution for almost no extra cost.
2. A per-session encrypted page-image pilot is the only DIY format change worth building, and only for past exams.
3. Image-only PDFs, text-to-outlines, and owner passwords mainly stop copy-paste by casual users, not redistribution.
4. WASM/JS obfuscation and PDF JavaScript controls are theatre against anybody who can open developer tools.
5. Commercial DRM raises the bar but is quote-only enterprise software and still cannot stop screenshots, photos, or OCR.

## 2) Techniques ranked by value-for-effort

### 1. Sanitised derivative + server-stamped PDF — keep and harden
**How:** At ingest, create a clean derivative in private storage: remove JavaScript, attachments, embedded files, unnecessary metadata, and hidden layers. Per request, stamp it as the current `supabase/functions/get-document/index.ts` and `_shared/stamp.ts` already do, and fail closed if stamping fails.  
**What it stops:** Casual users sharing a clean master; unattributed leaks, because exported bytes carry name/email metadata and visible marks.  
**Bypass:** A user can save the response from the browser network tab; Locklizard’s own JavaScript analysis says users “can also recover the full unprotected PDF via the network tab” in browser-delivered controls [https://www.locklizard.com/document-security-blog/javascript-security-pdf/]. They can also try to edit out a watermark layer: that article says Acrobat restrictions “can be removed in seconds” with common tools [https://www.locklizard.com/document-security-blog/why-google-docs-watermarks-are-useless/]. Attribution, not prevention, is the real gain.  
**Mobile:** No change to the current pdf.js canvas viewer, which is a general-purpose renderer [https://github.com/mozilla/pdf.js]. Text remains sharp when zooming and bandwidth stays low on weak connections.  
**Cost/privacy:** Near-free on the current stack, but do stripping once at ingest rather than per view. Keep only the intentional licence stamp; do not leak original author metadata or reuse stamped bytes across students.

### 2. Custom encrypted page containers with per-session WebCrypto keys — best DIY upgrade, pilot only
**How:** Pre-render derivative page images, for example WebP at about 150–200 dpi. For each view session, the edge function generates a random AES-GCM key, checks quota/device/activity as today, encrypts only the requested pages, and returns ciphertext plus IVs. The browser imports the session key as a non-extractable `CryptoKey`, decrypts in memory, draws to canvas with the existing overlays, then discards blobs on navigation or expiry. MDN notes `SubtleCrypto` is available in secure contexts, has been widely available since September 2017, and that non-extractable keys can be stored without exposing key material to JavaScript [https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto].  
**What it stops:** Saving one complete, reusable PDF; sharing a file that opens later without the portal; simple “save page as” harvesting. A leaked ciphertext bundle without the live session is much less useful.  
**Bypass:** A determined user hooks `crypto.subtle.decrypt`, reads the canvas, or screenshots. Canvas contents can be exported with `toDataURL()` to a PNG/JPEG/WebP data URL [https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toDataURL]. Page-by-page capture plus OCR also works: Tesseract accepts PNG, JPEG and TIFF and recognises more than 100 languages [https://github.com/tesseract-ocr/tesseract]. This delays bulk theft; it does not create a trusted display.  
**Mobile:** Decryption and image decode add CPU, memory and battery cost on low-end Android phones, and image pages are normally heavier than a text PDF on weak connections. Keep a text-PDF fallback for older WebViews, accessibility needs, or decryption failure.  
**Cost/privacy:** Medium build cost and some edge CPU/storage for derivatives. Keys must be short-lived, scoped to user + document + device, never logged, and never reused as a master key.

### 3. Image-only PDF delivered as one file — weak deterrent, expensive
**How:** Rasterise every page and remove the text layer.  
**What it stops:** `pdftotext`, copy-paste, font extraction, and casual text harvesting.  
**Bypass:** The attacker still receives a complete stamped file and can keep it indefinitely. Screenshots and OCR defeat it; Tesseract is explicitly built to turn images such as PNG/JPEG/TIFF into text [https://github.com/tesseract-ocr/tesseract]. Compared with technique 2, it gives away the whole document in a durable format.  
**Mobile:** Larger files, blurry zoom on small screens, worse search/accessibility, and higher storage/bandwidth. For tens of thousands of students, this is a poor default. Use only if a specific high-value document cannot use per-page delivery.

### 4. Flatten text to outlines — mostly theatre here
**How:** Convert glyphs to vector paths while keeping a PDF.  
**What it stops:** Text selection and font reuse by naive users.  
**Bypass:** Anyone who receives the bytes can render the paths and OCR or screenshot them. Since pdf.js renders PDFs for display on canvas [https://github.com/mozilla/pdf.js], the rendered page is still available to the client. File size and rendering complexity rise, Arabic shaping and maths/symbol fidelity must be tested, and accessibility/search suffer.  
**Verdict:** Do not spend scarce time here unless the same step is a by-product of creating page images for technique 2.

### 5. Metadata stripping alone — necessary hygiene, not protection
**How:** Remove producer/author/tool metadata, attachments, JavaScript and unused objects from the stored master; then add only the portal stamp per request.  
**What it stops:** Accidental disclosure of who created the original, hidden attachments, stale internal paths, and easy recovery of unstamped embedded content.  
**Bypass:** It does nothing against a user who can view the rendered page. Treat it as part of technique 1, not as a standalone anti-redistribution control.

### 6. PDF owner-password permissions — theatre
**How:** Encrypt with an empty user password and a secret owner password, clearing copy/print bits in the permission field.  
**What it stops:** Only conforming readers used by users who do not know the trick. qpdf states the flaw directly: because either password recovers the same key, “there is fundamentally no way to prevent an application from disregarding the security restrictions,” and PDF restrictions on non-password-protected files “only restrict users who don’t know how to circumvent them” [https://qpdf.readthedocs.io/en/stable/encryption.html].  
**Bypass:** Any reader that can open the file already has the key; open-source or modified readers can ignore permissions [https://qpdf.readthedocs.io/en/stable/encryption.html]. qpdf notes older 40-bit encryption can be brute-forced and RC4 is insecure, so weak legacy settings are even worse [https://qpdf.readthedocs.io/en/stable/encryption.html].  
**Mobile/cost:** Cheap to add, but useless inside the existing canvas viewer and harmful if it encourages a false sense of enforceable print/copy bans. Do not rely on it.

### 7. WASM or heavy JS obfuscation of viewer/key logic — theatre
**How:** Hide decryption orchestration and viewer controls in minified, obfuscated JavaScript or WebAssembly.  
**What it stops:** Copy-paste reuse of a snippet by beginners and slows casual reverse-engineering.  
**Bypass:** Locklizard summarises the browser problem bluntly: users can modify JavaScript controls, edit JS in the browser, install plugins/scripts, recover content via the network tab, or print to a fresh file where controls are not enforced [https://www.locklizard.com/document-security-blog/javascript-security-pdf/]. WASM changes the reversing toolset; it does not move trust off the device.  
**Mobile/cost:** Larger bundles, slower startup, harder debugging and crash reporting on shared low-end phones. Not worth it for this portal.

### 8. Commercial PDF DRM: Locklizard, Vitrium, FileOpen
**How they work:** Locklizard sells Safeguard with proprietary secured files, secure viewers, expiry/revocation, device locking and dynamic watermarks [https://www.locklizard.com/]. Vitrium sells Vault/Security with a “zero-footprint HTML web viewer,” downloadable protected PDFs, dynamic watermarks, device/IP/country limits and expiry controls [https://vitrium.com/pricing]. FileOpen advertises cloud encryption/in-browser viewing, dynamic watermarks, print/text-copy toggles, expiry/revocation, iOS/Android support and password-free viewing in native readers [https://www.fileopen.com/pricing].  
**Price:** No usable public price was found. Locklizard says pricing is calculated from a mixture of writers, secure documents, end clients and licence type, and to contact sales [https://www.locklizard.com/purchase_digital_rights_management/]. Vitrium says pricing varies by users, content and portals and asks for a quote [https://vitrium.com/pricing]. FileOpen says it factors admin seats, end-users, document volume and authentication requests before quoting [https://www.fileopen.com/pricing]. That is incompatible with a near-free, self-hosted student portal unless a quote proves otherwise.  
**Bypass reality:** Web-delivered DRM still has to render readable content in a browser or app. Locklizard itself warns that browser viewers can be manipulated with script injection and browser plugins, and recommends watermarks partly to deter phone photos followed by OCR [https://www.locklizard.com/] [https://www.locklizard.com/document-security-blog/javascript-security-pdf/]. Native viewers raise effort more than a web viewer, but screenshots/photos/OCR remain the universal bypass.  
**Mobile:** All three claim mobile support: Locklizard lists Windows/Mac/iOS/Android viewers plus a web viewer [https://www.locklizard.com/purchase_digital_rights_management/]; Vitrium says its web viewer works on iPhone/iPad and other mobile devices [https://vitrium.com/pricing]; FileOpen lists iOS and Android support [https://www.fileopen.com/pricing]. Adoption friction on shared student phones is still a product risk.

## 3) Concrete recommendation for this stack
**Phase 1 — ship now:** Keep `get-document` stamping. Add an ingest/admin job that stores a sanitised derivative and rejects or strips JavaScript/attachments/metadata. Extend `_shared/stamp.ts` only to preserve the current subject/keywords/producer behaviour after stripping; fail closed on error. Do not add owner-password permissions or obfuscation.

**Phase 2 — pilot encrypted page images for past exams only:**
- Migration: `document_derivatives(doc_id, page_no, storage_path, width, height, sha256)` and `view_sessions(id, user_id, doc_id, device_id, expires_at, created_at)` with service-role-only access.
- New shared module `supabase/functions/_shared/page-crypto.ts`: `encryptPage(key, bytes)` returning IV + AES-GCM ciphertext; key generation uses WebCrypto in the edge runtime.
- Extend `get-document` or add `get-page-batch`: authenticate, enforce the existing 120/hour quota, log activity, create a 10–15 minute session, then return a compact binary/JSON manifest for visible pages ±2. Never return a master key or full derivative.
- In `WatermarkedPdf.tsx`, add an encrypted-page mode beside the current PDF mode: import the session key as non-extractable, decrypt with `crypto.subtle.decrypt`, draw to the existing canvas, keep the CSS/server-image watermark layers, revoke object URLs, and clear pages on unmount/visibility loss. Fall back to stamped PDF on unsupported browsers.
- Roll out by collection: past exams first; keep mocks/summaries on technique 1 until pilot metrics justify the cost.

## 4) Risks, false positives, and what to measure
- **Honest-student harm:** Session expiry mid-revision, image blur for Arabic accents, French text, maths symbols and tables, older Android WebViews without reliable `SubtleCrypto`, and re-downloads on weak connections can trigger quota lockouts and push students to share photos instead. The current 120/hour quota already needs a humane retry path on shared devices.
- **False confidence:** Per-session encryption stops file saving, not a second phone photographing the screen. Overselling it will misdirect effort away from watermark attribution, quota/device signals and rapid takedown/revocation.
- **Privacy/legal:** Stamped name+email is intentional attribution, but minimising logs of keys, page ciphertext and device identifiers matters. Image-only delivery also removes selectable text, so consider accessibility and study workflows before imposing it broadly.
- **Measure in the pilot:** time-to-first-page and p75 page load on mobile, decrypt failures by browser/Android version, pages viewed per session, quota hits/429s, support complaints, suspected leak reports and time-to-identification from watermark, and whether leaks contain session-attributable pages. Expand only if attribution stays fast without materially hurting honest access.

## 5) Sources
- qpdf encryption restrictions are enforced only by software; empty-user-password model and weak legacy crypto — https://qpdf.readthedocs.io/en/stable/encryption.html
- Locklizard Safeguard features and browser-viewer warning — https://www.locklizard.com/
- Locklizard quote-based licensing and hosted/own-server options — https://www.locklizard.com/purchase_digital_rights_management/
- Locklizard on JS controls, network-tab recovery and print-to-new-PDF bypasses — https://www.locklizard.com/document-security-blog/javascript-security-pdf/
- Locklizard on trivial watermark/restriction removal — https://www.locklizard.com/document-security-blog/why-google-docs-watermarks-are-useless/
- Vitrium quote-only pricing, web viewer and controls — https://vitrium.com/pricing
- FileOpen quote-only pricing, browser/native viewing and controls — https://www.fileopen.com/pricing
- MDN SubtleCrypto availability, secure context and non-extractable keys — https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto
- MDN canvas `toDataURL()` export — https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toDataURL
- pdf.js general-purpose canvas rendering — https://github.com/mozilla/pdf.js
- Tesseract OCR image inputs/languages — https://github.com/tesseract-ocr/tesseract

Researched: 2026-12-08
