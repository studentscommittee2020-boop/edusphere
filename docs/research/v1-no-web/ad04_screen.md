# AD04 — Screenshot and screen-recording resistance on the web

Scope: written from knowledge only, without live verification. Behaviour marked unverified varies by OS/browser version and needs device testing. No prices are quoted; for any vendor/permit cost, check current pricing.

## 1. Summary and verdict

1. No web technique stops screenshots or screen recording; a second phone camera always wins.
2. The achievable goal is attribution: make every capture visibly carry the student's identity, time window and document.
3. The existing server stamp + canvas watermark + CSS overlay is already the strongest layer; strengthen its forensic value, do not chase blocking.
4. `visibilitychange`/blur blanking helps only when the student leaves the page (app-switcher thumbnails, background recordings), not while the page is visible.
5. EME/Widevine for PDFs, PrintScreen detection, capture-API detection and anti-camera flicker are theatre or harmful for this stack; reject them.

## 2. Techniques ranked by value-for-effort

### 1. Triple-layer forensic watermarking — keep and sharpen. Deters redistribution, never blocks capture.

**How:** Server-stamped PDF (survives byte extraction and screenshots), watermark burned into each pdf.js canvas (survives canvas extraction), CSS overlay (survives native screenshots). **Stops:** anonymous leaks; a leaked page names its licensee. **Bypass:** crop margins — mitigated because repeated centre marks cannot be cropped without destroying content; inpainting is effortful and leaves damage. A camera photo of the screen still shows the mark. **Mobile:** static, near-zero cost; keep opacity low for readability on cheap screens. **Cost/privacy:** already paid in edge CPU; the mark is PII visible to shoulder-surfers and, on shared devices, in the next user's photo gallery.

### 2. Blank on hide: `visibilitychange` / blur / `pagehide` overlay — worth adding, narrow effect.

**How:** When the tab hides or loses focus, cover the pages with an opaque layer (CSS visibility, not canvas clearing) and restore after a short debounce on visible+focus. **Stops:** app-switcher/multitasking thumbnails leaking content, recordings continuing after the student switches away. **Bypass:** iOS/Android screen recording and screenshot buttons act while the page stays visible and fire no hide event; a camera ignores it entirely. Whether the OS thumbnail snapshot is taken before the hide event fires is unverified per platform — test. **Mobile:** cheap if canvases are not destroyed; destroying them forces re-renders that hurt low-end Android phones. **Cost/privacy:** low; occlusion logs are behavioural personal data — keep them minimal and time-limited.

### 3. Existing CSS/keyboard deterrents (`select-none`, `-webkit-touch-callout:none`, `pointer-events:none` overlay, context-menu/drag blocking, Ctrl+P/S guard, print CSS, canvas-only rendering) — keep, do not extend.

**Stops:** casual long-press "save image" on iOS/Android, right-click canvas save, text copying, casual printing. **Bypass:** every screenshot path, DevTools, disabling CSS/JS, or saving the (named) stamped bytes from the network response. For screenshots specifically this is theatre, but it costs nothing. **Mobile:** the iOS touch-callout rule is genuinely useful. **Privacy/accessibility:** canvas-only already blocks text selection and screen-reader text; do not worsen that.

### 4. Harvesting friction (rate limits, session/page telemetry) — indirect, already partly built.

**How:** Existing 120 views/hour limit in `get-document`, device-id cookie and activity logs; optionally flag implausibly fast full-document scroll-through consistent with recording-to-harvest. **Stops:** bulk automated collection somewhat; gives investigators a view record to match a leak against. **Bypass:** manual page-by-page screenshots; and fundamentally, the browser receives the whole stamped PDF, so a determined user with DevTools needs no screen capture at all — screen techniques cannot fix that, only the watermark prices it. **Mobile:** a one-active-session lock would hurt honest students switching between phone and shared library PCs — do not add it for this purpose. **Cost/privacy:** logs already exist; flagging must stay a signal, never an auto-ban.

### 5. Slowly varying watermark (per-page position jitter, per-session code, minute timestamp) — useful forensic upgrade, not anti-capture.

**How:** Deterministic per-page offsets plus a short session code and minute-precision time in the canvas burn and PDF footer. **Stops:** stitching one clean strip across pages; narrows a leak to a viewing window. **Bypass:** any single frame remains perfectly readable. **Mobile:** CSS transforms are cheap; avoid continuous animation (battery, jank), respect `prefers-reduced-motion`. **Cost/privacy:** trivial code change; timestamps in leaked files are intentional forensic PII — keep retention proportionate.

### 6. EME/Widevine/FairPlay and native `FLAG_SECURE` expectations — reject for this product.

**How it would have to work:** pages repackaged as encrypted video or a protected media surface with a licence server. **Reality:** EME protects media segments through a CDM; a 2D canvas has no protected output path, and Android's `FLAG_SECURE` / iOS protected playback are native-app/video mechanisms a web page cannot set. Protected video playback may block some in-device capture on compliant hardware (browser/device support unverified here), but a camera still wins, and software-CDM/rooted/external capture undermines the rest. **Mobile:** would destroy pinch-zoom sharpness, search and accessibility, multiply bandwidth on weak connections, drain battery; device attestation may exclude students' old phones. **Cost:** high build plus DRM licensing/hosting — check current pricing; no quote is reliable here. **Verdict:** theatre for PDFs at this budget.

### 7. PrintScreen detection and "screen-capture API detection" — theatre.

**How:** listen for the `PrintScreen` key; probe `getDisplayMedia`/permissions. **Stops:** only a desktop user pressing that exact key. **Bypass:** macOS Cmd+Shift+3/4/5 (no PrintScreen key), Win+Shift+S, phone buttons, OBS, a second device. There is no standard web API that tells a page the OS or another app is recording; `getDisplayMedia` only reports your own page's request. Vendor/heuristic detection claims are unverified here — do not buy without a device-lab proof. **Mobile:** the main audience has no such key. **Cost/privacy:** cheap to add, expensive in false confidence; never log general keystrokes. Reject.

### 8. Dynamic flicker / moiré anti-camera patterns — reject as harmful theatre.

**How:** rapid alternating overlays intended to alias camera sensors and recordings. **Stops:** unpredictably, some camera captures; a still screenshot may freeze a readable phase and OCRs fine. **Bypass:** pick a clean frame, change camera settings, or just screenshot. **Mobile:** constant repainting heats low-end phones and janks scrolling. **Cost/privacy:** readability damage, eye strain, and photosensitivity risk from flashing content — an accessibility and duty-of-care problem, not just ineffectiveness. At most, the slow drift in technique 5.

## 3. Concrete recommendation for this stack

Keep the baseline; add only techniques 2 and 5, plus honest deterrence copy implying attribution, not impossibility ("Screenshots show your name and email" is truthful; "screenshots are blocked" is not — students will disprove it in one tap).

Implementation sketch:

- `src/components/WatermarkedPdf.tsx`: extend `drawWatermark` arguments with page number and a session code for deterministic per-page jitter; pass the page index into `PageWatermarkOverlay` to vary its offset. Add an occlusion state: on `visibilitychange` hidden, `blur`, or `pagehide`, set the scroll container invisible under an opaque `aria-hidden` overlay (do not resize canvases); restore on visible+focus after ~300 ms debounce. Clean up listeners on unmount. Expose an optional `onOcclusion?: (reason: "hidden"|"blur"|"pagehide", durationMs: number, page: number) => void` prop so the parent owns reporting.
- `src/pages/DocumentViewer.tsx`: wire `onOcclusion` to the tracker, throttled/aggregated client-side (one event per hide episode, capped duration). Keep this separate from the existing visibility handler that sends session close/open — a transient blur must not close the study session.
- `src/lib/tracker.ts` / `src/services/portalApi.ts`: add `trackViewerOcclusion` reusing the existing authenticated activity path, fire-and-forget so logging never blocks reading. No new endpoint unless the existing activity contract rejects new event types.
- Server (`supabase/functions/get-document/index.ts`, `supabase/functions/_shared/stamp.ts`): generate a short per-view code before stamping, pass it with a minute-precision issued-at into `stampPdf`, and embed both in the footer/metadata; then insert the `document_views` row with that code if the schema allows (inspect first). This ties a leaked page to one view record.
- If a new event table is unavoidable, migration `102_*.sql` with fields: server-derived `user_id`, `doc_id`, `page`, `reason`, `duration_ms` (capped), `device_id` (existing helper), timestamp. No keystrokes, no content.
- Explicitly do not build: EME repackage, PrintScreen listeners, capture-detection SDKs, flicker overlays, session locks.

Test matrix before relying on blanking: real iPhone Safari, low-end Android Chrome, desktop Chrome/Firefox — including incoming call, notification shade, app switcher thumbnail, split-screen/resize, and screen recording start/stop.

## 4. Risks, false positives, and what to measure

**False positives that hurt honest students:** blur fires for notification shades, incoming calls, address-bar taps, keyboard/multitasking gestures and iOS Safari focus quirks; a blank screen reads as a crash on a shared device with a queued student behind. Mitigate with debounce, restore-on-visible, never clearing canvases, and never auto-punishing on occlusion or scroll-speed signals. Watermark opacity must stay low enough for low-vision reading; the overlay must never trap focus or break assistive tech.

**Privacy/legal:** watermarks put name+email into every capture, including the student's own gallery on a shared phone. Occlusion/device logs are behavioural monitoring — collect the minimum, set a retention limit, and take local legal advice rather than assuming a regime; do not promise students technical impossibility you cannot deliver.

**Measure:** (1) share of leaked files successfully attributed to a view record, and time-to-identify; (2) occlusion events per 100 views and the fraction lasting <2 s (false-positive proxy), plus "blank screen" support tickets and session abandonment after occlusion; (3) re-render time/crash rate on low-end Android after hide/show cycles; (4) view-record match rate for the new session code. If attribution works and honest-student friction stays near zero, stop there — that is the ceiling of what the web platform allows.
