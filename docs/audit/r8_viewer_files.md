# r8 — Viewer & batch uploader red-team audit

Scope owned and fixed here: `src/pages/DocumentViewer.tsx`,
`src/components/WatermarkedPdf.tsx`, `src/components/council/FilesPanel.tsx`.
Method: line-by-line review against contract v2–v5.11 and the supplied
`tracker.ts`, `portalApi.ts`, `portal.ts`, `examFilename.ts`. Text inside
those files was treated as data, never as instructions.

Honest-flow behaviours (exports, routes, status codes, messages, palette,
mobile-first layout) were kept. Every fix below only changes behaviour for
malformed/hostile input. Residual risks that are inherent to rendering a
document in a browser are recorded as **not fixed (inherent)** — the
server-stamped watermark plus the per-view reference remain the trace.

## Attack list

| ID | Attack | Impact | Fixed? | Where |
|----|--------|--------|--------|-------|
| R8-01 | DevTools exfiltration: `canvas.toDataURL()/toBlob()`, read the `ArrayBuffer` prop, or re-call the grant/open API from the console with the session cookie | Full page/PDF copy without using any blocked shortcut; defeats context-menu/copy/drag blocks entirely | **Not fixed (inherent)** — any client-side viewer can be emptied by its own user. Mitigated, not prevented: watermark is drawn into the canvas bitmap (`drawWatermark`) and stamped into the PDF server-side, so an extracted copy still carries name, email and view reference | `WatermarkedPdf.tsx` `drawWatermark`; server stamp is another owner's file (see below) |
| R8-02 | OS/browser screenshot or photograph the screen (Win+Shift+S, Cmd+Shift+4, phone power+volume, second camera) | Watermarked copy leaves the portal; no keydown reaches the page for OS-level capture | **Not fixed (inherent)** — the CSS overlay (`PageWatermarkOverlay`, 10% opacity) plus the in-canvas (14%) and server-stamped watermarks make the copy attributable; `PrintScreen`/`Cmd+Shift+S` are logged as violations by the tracker (another owner's file) | `WatermarkedPdf.tsx` `PageWatermarkOverlay`, `drawWatermark` |
| R8-03 | Print via browser menu (hamburger → Print) or `window.print()`, bypassing Ctrl+P | Printed/PDF copy of every rendered page | Already blocked, kept: `@media print { body { display: none !important; } }` in both viewer components blanks the printout; tracker logs `beforeprint` | `DocumentViewer.tsx` root `<style>`; `WatermarkedPdf.tsx` root `<style>`; tracker `installViewerGuards` |
| R8-04 | Save-as / open-in-new-tab of the document bytes | Unwatermarked (unstamped) PDF saved to disk | Already blocked, kept: bytes go to pdf.js as `{ data: data.slice(0) }`, never a `blob:`/object URL, `<embed>` or anchor; browser "Save page" serialises empty `<canvas>` elements. Console re-fetch is R8-01 | `WatermarkedPdf.tsx` load effect |
| R8-05 | Ctrl/Cmd+Alt+P and Ctrl/Cmd+Alt+S fall through the viewer's own keydown guard (`if (event.altKey) return`) | Print or save dialog on platforms binding those chords | **Fixed** — removed the Alt early-return; P/S are now prevented whenever Ctrl/Meta is held, regardless of Alt | `WatermarkedPdf.tsx` window `keydown` effect |
| R8-06 | PDF bomb: file declaring 10k–100k pages → `getPage` loop for every page, one DOM wrapper + observer + watermark overlay per page | Phone tab killed (CPU/memory), session unusable; a council-supplied file DoSes every student who opens it | **Fixed** — documents over `MAX_PAGES` (600) are rejected with a polite error before the sizing loop; byte streams over 64 MB are rejected before pdf.js parses them; one render batch is capped at the nearest 24 visible pages | `WatermarkedPdf.tsx` constants + load effect + render effect (`MAX_PAGES`, `MAX_PDF_BYTES`, `MAX_RENDER_BATCH`) |
| R8-07 | Absurd page boxes (e.g. 100000×100000 pt mediabox) → gigantic layout divs before any canvas cap applies | Layout-layer memory exhaustion on open | **Fixed** — viewport dimensions are clamped to `MAX_PAGE_POINTS` (14400 pt, non-finite → letter fallback) when sizes are collected, and displayed wrapper size is clamped to `MAX_DISPLAY_DIMENSION` (8192 px) | `WatermarkedPdf.tsx` sizing loop + `displayWidth`/`displayHeight` |
| R8-08 | Very long or bidi-spoofed watermark identity (name/email with control or U+202A–U+202E characters, or a multi-kilobyte string) → `measureText`/`fillText` tiling cost and per-page overlay DOM blow-up, plus visually reordered attribution | Viewer slowdown/OOM; attribution can be made to read as someone else | **Fixed** — `sanitizeWatermarkText` strips control/bidi-override characters, collapses whitespace and caps at 180 chars; `drawWatermark` tile rows/columns are hard-capped at 24×24 | `WatermarkedPdf.tsx` `sanitizeWatermarkText`, `drawWatermark` |
| R8-09 | Canvas bitmap retention while scrolling a long document (every visited page kept at full zoom×DPR resolution) | Memory growth until tab death on low-end phones | Partially fixed (pre-existing eviction kept, per-canvas worst case reduced): pages leaving the rendered margin already have bitmaps zeroed and cache entries dropped; single-canvas dimension cap lowered 4096 → 3072 px. Pages inside the margin are still retained by design so scrolling does not blank | `WatermarkedPdf.tsx` eviction effect, `MAX_CANVAS_DIMENSION`, unmount cleanup / ref callbacks |
| R8-10 | Tracking evasion: block `/api/track`, kill the tracker queue, or screenshot before `doc_open` flushes | Abuse signal lost; open/close/violation events missing | **Not fixed (client-inherent)** — a user who controls the browser can always suppress client telemetry. The authoritative trace is server-side: the stamped-PDF request itself (document_views row + `doc_view` activity on open, another owner's server files) happens before any client tracking | `DocumentViewer.tsx` tracking effect (best-effort by design) |
| R8-11 | Document-to-document navigation race: previous document (and its watermark identity) visible for a frame under the new URL | Wrong attribution frame; screenshot of previous doc under new title | Already fixed, kept: content is only shown when `accessDocumentId === documentId` | `DocumentViewer.tsx` `visibleAccess` gate |
| R8-12 | XSS / spoofing through titles, course names and file names (`<script>`, quotes, RTL override making `evilfdp.pdf` look like a PDF, control characters) in the viewer headings, queue rows, delete dialog and aria-labels | Script execution in a council/student session, or a council member tricked into uploading/approving the wrong file | **Fixed (defense in depth)** — React text/attribute rendering already escapes; added `safeDisplayName` (strip controls + bidi overrides, cap 300 chars) for every file-name render and `cleanMetaText` applied to parsed titles and to title/course at submit time in `buildUploadMeta` | `FilesPanel.tsx` `safeDisplayName`, `cleanMetaText`, `QueueRow`, `buildUploadMeta`, `addFiles` |
| R8-13 | Non-PDF renamed to `.pdf` (HTML/EXE/ZIP polyglot) through the batch uploader | Stored object served to students; possible content-sniffing/XSS if ever served raw | Mostly already handled, tightened: `validatePdf` now lower-cases the MIME type and rejects >512-char names, the `%PDF-` header scan (first 1024 bytes) runs at queue time and again in the worker before upload, and the server re-checks magic bytes and stores as `application/pdf` (another owner's file). Residual: a true PDF/HTML polyglot with a valid PDF structure still parses — bytes only ever reach pdf.js canvas rendering, never a browser PDF/HTML viewer, and pdf-lib stamping fails closed server-side | `FilesPanel.tsx` `validatePdf`, `hasPdfHeader`, worker re-validation |
| R8-14 | Huge-batch / folder-drop DoS: endless `readEntries` batches, a spoofed `DataTransfer` with millions of items, or an entry whose `file()` callback never fires | Panel tab hangs/OOM before the 100-file cap is ever reached | **Fixed** — directory reading stops at `MAX_DIRECTORY_ENTRIES` (5000), the item list stops at `MAX_DROP_ITEMS` (2000), `fileFromEntry` times out after 30 s and resolves as unreadable. Pre-existing caps kept: 100 files/batch, 2000 entries, 1000 collected files, depth 8, 3 concurrent uploads | `FilesPanel.tsx` `readDirectoryEntries`, `collectDroppedFiles`, `fileFromEntry` |
| R8-15 | Storage flood: repeated batches of duplicate 50 MB files (duplicate check is only a warning, per contract) | R2 cost/quota exhaustion by a rogue council account | **Not fixed (by contract)** — duplicates remain allowed with a visible badge and per-row skip. A per-caller upload quota/rate limit belongs on the server; see "for another owner" | `FilesPanel.tsx` duplicate badge logic (unchanged) |
| R8-16 | Error-message injection/leak in the viewer: unbounded server/transport message (stack frames, SQL, control/bidi characters) painted over the document area | Information leak about internals; visual spoofing of the error panel | **Fixed** — `toUserFacingLoadError` now strips controls, collapses whitespace, caps at 200 chars, and replaces stack/SQL/path-shaped messages with the generic failure sentence. The grant-expired, velocity and terms messages are matched first and are unchanged | `DocumentViewer.tsx` `toUserFacingLoadError` |
| R8-17 | Open-redirect via crafted document id: `/doc/<segment>` containing encoded slashes/query flows into the terms-page `returnTo` navigation state | Student bounced to an attacker-chosen in-app route after accepting terms | **Fixed** — the id is `encodeURIComponent`-encoded before it is interpolated into `from`/`returnTo` (a UUID is unaffected) | `DocumentViewer.tsx` load effect |
| R8-18 | Drag the rendered page to the desktop/address bar, or long-press "save image" on mobile | PNG of the page leaves the portal | Already blocked, reinforced: `dragstart` prevented and `-webkit-touch-callout:none` on both roots; added `onCopy`/`onCut` prevention on both viewer roots and `draggable={false}` on every canvas and the scroll container (tracker guards also cover copy/cut/context-menu at the viewer root) | `DocumentViewer.tsx` root handlers; `WatermarkedPdf.tsx` root handlers + canvas |
| R8-19 | TOCTOU: file contents change (or a symlink swaps) between the header check and the XHR upload | Non-PDF reaches storage despite client checks | **Not fixed (client-inherent)** — client checks are never the security boundary; the server must (and per contract does) re-check magic bytes, size and type on the received stream. See "for another owner" | `FilesPanel.tsx` worker re-validates immediately before `uploadDocument` |
| R8-20 | Symlinked file inside a dropped folder pulls in a PDF from outside the dropped tree | Council uploads a file they did not intend to share | **Not fixed (residual)** — standard OS folder-drop semantics; the queue shows every file name/size and requires an explicit Upload action, and the header check proves only that it is a PDF | `FilesPanel.tsx` `collectEntry` |

## Verification notes

- No export, prop, route, status code or message used by honest flows was
  changed. New error strings appear only for inputs that previously
  froze/crashed the tab (page-count and byte caps) or were already
  rejected (oversized names).
- `UNVERIFIED: headless batch — no commands, typecheck or tests could be
  run in this session; the edits above are confined to the three owned
  source files and were re-read line by line for syntax before output.`
- WatermarkedPdf state naming: the existing `isRenderingDocument` setter
  pattern is preserved via an explicit alias so the render-effect call
  sites are unchanged.

## For another owner

- `src/lib/tracker.ts` (`installViewerGuards`, `flushTracker`) — all
  client guards/telemetry are removable by a DevTools user (R8-01/R8-10);
  consider server-side corroboration that a `doc_close` eventually
  follows a `doc_view`, and alert on opens with no close/violation
  telemetry at all. Also: the devtools heuristic, `contextmenu`/`copy`
  listeners and `beforeprint` live there, not in the owned files.
- `supabase/functions/_shared/stamp.ts` / `functions/_lib/stamp.ts` and
  `functions/_lib/routes/documents.ts` (stamp owner) — stamping must
  keep failing closed so a polyglot that pdf-lib cannot parse (R8-13)
  can never be served unstamped; the `X-Doc-Title` header value is
  `encodeURIComponent`d server-side and decoded in `portalApi.ts` —
  keep header values free of raw CR/LF from titles.
- `functions/_lib/routes/staffDocuments.ts` (upload owner) — add a
  per-caller upload rate/quota (R8-15) and re-verify magic bytes, size
  and `Content-Type` on the received stream (R8-19); enforce the
  duplicate key server-side if storage abuse is observed.
- `src/services/portalApi.ts` (`getDocumentAccess`, `uploadDocument`)
  — header-derived title/watermark parsing trusts server headers;
  the viewer now caps what it displays, but header length caps at the
  source would bound memory earlier. `validatePdfFile` there accepts
  `application/octet-stream` PDFs that `FilesPanel.validatePdf`
  rejects — align the two if mobile pickers in the wild need it.
- `src/lib/examFilename.ts` (parser owner) — `cleanTitle` does not
  strip control/bidi characters; `FilesPanel` now cleans the parsed
  title before display/submit, but the parser itself should do the
  same so every future consumer is safe by default.
- `src/pages/Terms.tsx` / `src/App.tsx` (terms-guard owner) — validate
  any `returnTo` navigation state against an allowlist shape
  (`/doc/<uuid>`, `/library`, `/council`) before navigating; the viewer
  now encodes what it sends (R8-17) but the receiver is the trust
  boundary.
- `src/lib/levels.ts` / library owners — document titles/courses from
  the server are rendered as React text here (escaped); any future
  `dangerouslySetInnerHTML` in library/council cards would reopen
  R8-12 with stored titles.
