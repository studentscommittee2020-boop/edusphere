# Research Note: Screenshot and Screen-Recording Resistance on the Web

## 1) Verdict in 5 lines
1. In a mobile browser there is no web API that blocks a screenshot of DOM/canvas pixels; EME is tied to media playback via `HTMLMediaElement`/`MediaKeys` [https://developer.mozilla.org/en-US/docs/Web/API/Encrypted_Media_Extensions_API] [https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setMediaKeys].
2. `FLAG_SECURE` and iOS capture APIs are native-app surfaces, not reachable from a React page on Cloudflare Pages (see §2.3, evidence limited below).
3. `visibilitychange` blanking helps app-switcher thumbnails/background leakage, not the screenshot button while the page remains visible [https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event].
4. The phone-camera analog hole is absolute: anything legible on screen can be photographed, so the goal is attribution and friction, not prevention.
5. Fund per-view forensic watermarking and signal logging; reject EME-for-PDFs and moiré/flicker for this stack.

## 2) Techniques ranked by value-for-effort

### 2.1 Dense per-view forensic watermark — keep and strengthen (Rank 1)
**How:** You already stamp server-side in `supabase/functions/_shared/stamp.ts`, draw into canvas, and add a CSS overlay in `src/components/WatermarkedPdf.tsx`. Strengthen with a per-view code (below).
**Stops:** Anonymous redistribution and “found a PDF, who leaked it?” — every capture should carry name/email/code including edges.
**Bypassed:** Determined users can photograph the screen, OCR/retype text, or crop. No bypass write-up was successfully fetched in this run (searches returned no results; several fetches 403/404/429 — §5), so specific bypass claims are **UNVERIFIABLE** here. Logically, a visible watermark cannot stop a camera.
**Mobile:** Near-zero cost if density stays readable; too-dark tiling hurts small screens and low-vision students.
**Cost/privacy:** ~Free. Privacy cost is real: name+email is shoulder-surfable and persists on shared devices — clear on logout.

### 2.2 `visibilitychange` blanking + beacon logging (Rank 2)
**How:** On `hidden`, render an opaque overlay; on `visible`, restore. MDN: `visibilitychange` fires when switching tabs/apps, minimizing, or closing [https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event]; `hidden` also occurs with background tab, minimized window, or OS screen lock [https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilityState] [https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API].
**Stops:** App-switcher/recent-task thumbnails, background-tab capture, accidental screen-share of a backgrounded tab. Casual deterrence only.
**Bypassed:** A screenshot or recorder that leaves your page `visible` does not trigger this by the MDN definition above [https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilityState]. External camera bypasses trivially (threat-model fact, not a fetched product claim).
**Mobile:** Cheap (~30 lines). False positives: notification shade, incoming call, keyboard/permission UI, split-screen, Android memory-pressure reloads.
**Cost/privacy:** Free. Log durations, not content; minimize retention.

### 2.3 Native wrapper: Android `FLAG_SECURE`, iOS `isCaptured` / screenshot notification (Rank 3, only if you go native)
**How:** In a native app/WebView you can ask the OS to treat the window as secure or to notify/blank on capture. Evidence caveat: the fetched Android reference is `WindowManager.LayoutParams` but the returned excerpt did not include the `FLAG_SECURE` definition [https://developer.android.com/reference/android/view/WindowManager.LayoutParams]; Apple pages fetched returned only titles — `isCaptured` [https://developer.apple.com/documentation/uikit/uiscreen/iscaptured] and `userDidTakeScreenshotNotification` [https://developer.apple.com/documentation/uikit/uiapplication/userdidtakescreenshotnotification]. Effects/bypasses are therefore **UNVERIFIABLE** from this run and must be spiked on real devices.
**Stops (hypothesis to verify):** In-app OS screenshots/recordings inside that wrapper only.
**Bypassed:** External camera always; rooted/compromised devices and other capture paths are untested here (unverified). A browser tab gets none of this protection.
**Mobile/cost:** High relative to today: Capacitor/TWA, store review, updates, broken-PWA tradeoffs on weak connections and shared devices. Not near-free at scale organisationally, even if tooling is.

### 2.4 Capture heuristics: blur/focus/resize, `getDisplayMedia` detection (Rank 4 — log, never auto-ban)
**How:** Listen for `blur`/`focus`, resize bursts (mobile URL-bar collapse), and your own capture attempts. MDN: `getDisplayMedia()` prompts the user, requires transient activation, and permission cannot be persisted for reuse [https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia] — it gives your page no event when *another* app records.
**Stops:** Almost nothing by itself; at best a weak signal correlated with switching apps.
**Bypassed:** Any recorder/screenshot that keeps the page focused/visible; camera. No fetched source shows reliable in-web capture detection.
**Mobile:** Resize heuristics false-positive constantly on Android Chrome scrolling. Use only as aggregate abuse scoring with your existing activity log.

### 2.5 CSS/canvas tricks: no-select, no-callout, context-menu/print deterrents (Rank 5 — theatre for screenshots)
**How:** `user-select:none`, `-webkit-touch-callout:none`, blocking context menu/copy/print/save keys (already built).
**Stops:** Casual long-press copy and desktop right-click habits.
**Bypassed:** Screenshot/recording captures pixels, not text selection — by construction. No fetched source supports these as screenshot resistance; treat vendor claims as unverified.
**Mobile:** Zero cost, but hurts accessibility, translation, and legitimate note-taking. Keep only if support cost is demonstrably lower than complaints.

### 2.6 EME/Widevine for non-video pages (Rank 6 — reject for PDFs)
**How:** EME “provides interfaces for controlling playback of content subject to DRM” via `Navigator.requestMediaKeySystemAccess()` [https://developer.mozilla.org/en-US/docs/Web/API/Encrypted_Media_Extensions_API]; `setMediaKeys()` sets keys “used to decrypt media during playback” on an `HTMLMediaElement` [https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setMediaKeys]. Android ExoPlayer similarly uses `MediaDrm`, with Widevine “cenc” from Android 4.4/API 19 for DASH/HLS-FMP4 [https://developer.android.com/media/media3/exoplayer/drm]. Google describes Widevine as a system “for premium media” with documentation contingent on licensing [https://developers.google.com/widevine].
**Stops:** Potentially casual capture *inside a supported secure player* — unproven for your case here. To use it you would have to render every exam page as encrypted media, run a licence server, and manage per-student devices/keys.
**Bypassed:** Camera always; any plaintext rendering path defeats it. Netflix/Kindle/Coursera/Udemy/Chegg bypass claims: **UNVERIFIABLE** — e.g. Netflix help fetch returned 404 in this run (§5).
**Mobile/cost:** Worst on weak connections/old phones; licence cost unknown until quoted [https://developers.google.com/widevine]. Disproportionate and not near-free for tens of thousands of students.

### 2.7 Moiré / flicker / alternating-frame watermarking (Rank 7 — reject)
**How (proposed):** Rapidly alternate grids/frames so cameras moiré but eyes read normally.
**Stops/bypass:** No fetched source verified efficacy in real student conditions; screen recording at video frame rates or a second capture can defeat frame tricks (unverified). 
**Mobile:** Battery/GPU load, readability harm, photosensitivity/motion discomfort, accessibility risk. Do not ship without device-lab evidence you do not have.

### The analog hole, explicitly
A second phone pointed at the first defeats every technique above. Mitigations are forensic, not preventive: repeat name+email+view-code across the whole page including margins/corners (no clean crop zones), keep it legible in a photo, make the code per-view so a cropped photo can be matched to one session, and accept that determined redistribution remains possible. Your leverage is attribution, revocation (device-id/activity log/quota already built), and making casual forwarding socially/logably risky.

## 3) Concrete recommendation for this stack
**Keep the current architecture; add per-view traceability and blank-on-hide logging. Do not pursue EME/Widevine or flicker.**

- `supabase/functions/_shared/stamp.ts`: add `viewCode` to `StampPdfOptions`; derive seeded jitter (rotation ~30–35°, offset) from it; put short code (e.g. 6–8 chars) in the footer alongside name/email/date. Reuse existing WinAnsi sanitisation.
- `supabase/functions/get-document/index.ts`: generate `viewId = crypto.randomUUID()` per successful view; pass its short code to `stampPdf`; store `view_id`/`stamp_code` with the existing `document_views` insert; return it via an exposed header (extend `Access-Control-Expose-Headers`) so the client can render the same code. Fail closed as today.
- DB migration: add nullable `view_id uuid`, `stamp_code text` to `document_views`; add `event_type`/`view_id`/`duration_ms` to the activity log if absent. Index `(stamp_code)`.
- `src/components/WatermarkedPdf.tsx`: accept `viewCode`; render it in canvas + CSS overlay on every page including edges. Add a `useCaptureGuard` effect: `visibilitychange→hidden` sets opaque blanked state and beacons `{viewId, secondsVisible}`; `pagehide` beacons once. Unblank ~300ms after visible. Never blank on mere `blur` alone.
- New `supabase/functions/log-view-signal/index.ts` (or extend existing logger): authenticated with existing `getCaller` pattern, validates UUIDs, rate-limits per user, inserts signal rows. Signals score abuse; they never auto-ban.
- Tests: stamp determinism per code, RTL names, blanking does not unmount canvas (no re-render storm), beacon survives `pagehide`.
- Optional Phase 2 spike only: a Capacitor Android build to verify `FLAG_SECURE` behaviour on low-end devices students actually own, before promising it.

## 4) Risks, false positives, and what to measure
**False positives that punish honest students:** blanking during calls/notifications/keyboard resizing; Android killing/reloading the tab under memory pressure; split-screen/multi-window; accessibility magnification/screen readers harmed by no-select overlays; shared-device leakage of the previous student’s watermark if state is cached. Any single signal must be advisory only.
**Privacy/legal:** Watermarks and device/activity logs contain personal data (name, email, device-id). Minimise retention, scope staff access, and get local legal advice — no fetched source here establishes Lebanese requirements, so treat compliance as unverified.
**Measure:** % views with `hidden` events and duration distribution; blank/unblank counts vs. reload/support tickets; leaked samples matched by `stamp_code` and time-to-match; repeat-signal accounts vs. confirmed abuse; student complaints by device/browser. Review monthly; delete raw signal logs on a schedule.

## 5) Sources
- https://developer.mozilla.org/en-US/docs/Web/API/Encrypted_Media_Extensions_API — EME interfaces, `requestMediaKeySystemAccess`, media-element scope.
- https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/setMediaKeys — `setMediaKeys` decrypts during playback on the element.
- https://developers.google.com/widevine — Widevine for premium media; full docs contingent on licensing.
- https://developer.android.com/media/media3/exoplayer/drm — ExoPlayer/`MediaDrm`, Widevine cenc API levels/formats.
- https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event — fires on tab/app switch, minimize, close.
- https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilityState — `visible`/`hidden` definitions.
- https://developer.mozilla.org/en-US/docs/Web/API/Page_Visibility_API — hidden includes background/minimized/screen-off contexts.
- https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia — user prompt each time, transient activation required.
- https://developer.android.com/reference/android/view/WindowManager.LayoutParams — fetched; excerpt lacked `FLAG_SECURE` body (unverified here).
- https://developer.apple.com/documentation/uikit/uiscreen/iscaptured — fetched title only; no body returned.
- https://developer.apple.com/documentation/uikit/uiapplication/userdidtakescreenshotnotification — fetched title only; no body returned.
- Could not fetch (claims depending on them marked unverified): `https://www.w3.org/TR/encrypted-media/` (403), `https://en.wikipedia.org/wiki/Widevine` (429), `https://help.netflix.com/en/node/101988` (404), `https://source.android.com/docs/security/features/protected-media` (404). Web `SEARCH` returned no results in rounds 1–2, 5 and 9.

Researched: 2026-12-08
