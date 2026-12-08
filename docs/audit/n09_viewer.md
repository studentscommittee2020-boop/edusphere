# n09 audit — document viewer and PDF canvas (contract v4)

## Files owned and delivered

- `src/pages/DocumentViewer.tsx`
- `src/components/WatermarkedPdf.tsx`
- `docs/audit/n09_viewer.md` (this note)

No other file was changed by this owner. Every export used by other
files is preserved: the default `DocumentViewer` component and the
named `WatermarkedPdf` component with its existing required props.
`WatermarkedPdfProps` gained one additive optional prop, described
below, so existing callers and older payloads keep compiling.

## What was implemented

### Per-view serial in the overlay (`WatermarkedPdf.tsx`)

- `WatermarkedPdfProps` now accepts the serial in two equivalent
  places: the new optional top-level `viewCode?: string` prop, and the
  existing `watermark.viewCode?: string` field from `DocumentAccess`
  (contract v4 type). The explicit prop wins; the watermark field is
  the fallback. `DocumentViewer` passes both, so either source works.
- The resolved serial is normalized before use: control characters are
  replaced, whitespace is collapsed, the value is trimmed and capped
  at 32 characters. A missing, blank or whitespace-only serial renders
  exactly as before v4 (no reference text anywhere).
- The overlay text is now `name · email · Ref <viewCode>` (parts that
  are empty are omitted; the previous `EduSphere` fallback is kept
  when everything is empty). That single text feeds both watermark
  layers that already existed:
  - the watermark drawn into each page canvas bitmap by
    `drawWatermark` (about 14% opacity, diagonal, repeated), and
  - the CSS `PageWatermarkOverlay` layer over the canvas.
  So a screenshot of a rendered page carries the serial even though
  the overlay repeats are capped for DOM size, exactly as before.
- Canvas re-rendering now keys cached bitmaps on the watermark text
  as well as on zoom (`bitmapWatermarkRef`). Previously a text-only
  change at the same zoom was skipped by the zoom check and the old
  bitmap stayed. The per-page text entry is cleared on document load,
  on page eviction, and on unmount, alongside the existing zoom entry,
  so memory behaviour is unchanged.

### Per-view serial in the footer line

- `WatermarkedPdf` renders a persistent footer bar under the scroll
  region when a serial is present: the text is exactly
  `Ref <viewCode>`, small muted text on the card surface, wrapping
  with `overflow-wrap:anywhere` so a long value cannot overflow a
  360 px phone. It is real text (not `aria-hidden`), unlike the
  decorative overlay, so the reference a student should quote to the
  council is readable by assistive technology and selectable by eye
  in support conversations. It is absent entirely when there is no
  serial.
- `DocumentViewer` additionally renders a page footer line under the
  viewer card when a serial is present:
  `Document reference: Ref <viewCode>`. It uses the same normalized
  value, shrinks the card rather than the page, and wraps on narrow
  screens.

### Terms handling (`DocumentViewer.tsx`)

- The load effect catches failures from `getDocumentAccess`. A
  terms failure navigates to `/terms` instead of showing the error
  card. Detection covers every documented form so the viewer does
  not depend on one exact string from the service layer:
  - a message starting with or containing `terms_required`
    (the service contract in v4.4 surfaces errors whose message
    starts with `terms_required`),
  - a plain server message containing `Accept the terms first`
    (the exact v4 `get-document` 403 copy), and
  - an error object carrying `code: "terms_required"`.
- Navigation uses `replace: true` so Back does not return to the
  failed document load and loop, and carries the intended
  destination twice for the terms owner to consume, as
  `state.from` and `state.returnTo`, both `/doc/<id>`. If the terms
  page ignores state it can fall back to its own default; nothing in
  the viewer depends on it reading the state.
- The navigation only happens when the load was not cancelled (the
  existing per-document cancellation flag), so navigating between
  documents or unmounting cannot trigger a stray redirect from a
  stale request.
- The server returns this signal only for students; staff are exempt
  server-side and never receive it, so no role check is needed here.

### Two-step grant errors with a clear retry message

- `getDocumentAccess` now performs the v4 grant-then-consume exchange
  in the service layer. The viewer maps its failures to copy before
  display (`toUserFacingLoadError`):
  - `Open the document again.` (missing, expired, used or mismatched
    grant) becomes: "This secure link expired before the document
    could open. Please try again."
  - Any other message mentioning a grant becomes: "This document
    could not be opened securely. Please try again."
  - The velocity message is preserved in its clear server form:
    "You are opening documents very quickly. Wait a few minutes and
    try again."
  - All other messages keep the previous behaviour: the thrown
    message when present, otherwise "This document could not be
    opened. Please try again."
- The existing "Try again" button remains the recovery path and now
  has the right semantics for grants: it clears access and error
  state and increments the reload key, which re-runs
  `getDocumentAccess` from scratch, issuing a brand-new grant. No
  failed grant is ever reused by the viewer. Double-clicking retry
  is safe: each effect run has its own cancellation flag and only
  the latest run may publish state (existing behaviour, retained).
- The retry button stays enabled for velocity errors too, so a
  student who waits can retry without leaving the page; the message
  tells them to wait first.

### Existing protections and mobile behaviour preserved

Both files keep every previous guard; v4 added display and routing
only:

- PDF bytes still reach pdf.js as `{ data }` with a copied
  `ArrayBuffer` (`data.slice(0)`); no object URL or blob URL is ever
  created for the document.
- No download, print or open-in-new-tab controls were added.
- Context menu and drag are prevented on the viewer root and on the
  PDF scroll region; selection is disabled (`select-none`,
  touch callout off); Ctrl/Cmd+P and Ctrl/Cmd+S are blocked in
  `WatermarkedPdf` and the tracker guards installed by
  `DocumentViewer` (`installViewerGuards`) are unchanged, as are
  `trackDocOpen` / `trackDocClose` with highest-page tracking.
- Print hiding (`@media print { body { display: none !important; } }`)
  is present in both components, as before.
- Mobile behaviour is unchanged: fit-to-width under 768 px by
  default, pinch zoom, double-tap zoom, zoom buttons, page
  navigation, `100dvh` sizing, safe-area insets, 44 px touch targets,
  visible focus rings, and no horizontal page overflow. The new
  footer lines wrap and shrink within the existing flex layout
  instead of pushing the page wider.
- Stale-document protection is unchanged: `DocumentViewer` only
  shows access fetched for the document currently in the URL, and
  remounts `WatermarkedPdf` per document id, so a previous document
  serial can never appear under a new URL.

## Edge cases handled

- Serial absent in mock or legacy payloads: overlay text, canvas
  watermark and both footers behave exactly as before v4.
- Serial present only as `watermark.viewCode`, only as the explicit
  prop, or in both: the explicit prop wins, with a single source of
  truth for normalization in each file.
- Serial with surrounding whitespace, internal repeated whitespace
  or control characters: normalized and capped before display; it
  cannot break layout or inject markup (rendered as React text).
- Name and email both empty but a serial present: the overlay text
  becomes `Ref <viewCode>` instead of falling back to `EduSphere`.
- Arabic names and emails: the existing canvas RTL detection and
  `dir="auto"` overlay handling are unchanged; the appended ASCII
  serial does not alter text direction of the name part.
- Terms failure arriving after the reader navigated to another
  document: suppressed by the cancellation flag; no redirect.
- Grant failure on the first attempt, success on retry: retry issues
  a fresh exchange (service layer) and the viewer publishes it under
  the same document-id gate as any other load.
- Velocity (429) failure: shown with its clear wait message and a
  working retry; no automatic retry loop is introduced.
- Document switch while a load is in flight: previous access, error
  and serial are hidden until the new document's access is published.
- Long documents: footer additions are `shrink-0` single lines; page
  bitmap eviction still bounds retained canvases, including the new
  per-page watermark-text entries.

## What another owner must do

- **n05 (services, `portalApi.ts`)** — the viewer depends on this
  contract and nothing more: `getDocumentAccess` performs the grant
  call then the consume call, maps the `X-View-Code` header (and the
  watermark payload) to `DocumentAccess.watermark.viewCode`, and
  surfaces a terms refusal as an error whose message starts with
  `terms_required` (exporting `isTermsRequiredError` as specified is
  welcome but not required by the viewer, which also accepts the
  plain server message and a `code` field). An expired or mismatched
  grant should surface the server copy `Open the document again.` so
  the clear retry message above applies.
- **n06 (mock, `portalMock.ts`)** — mock `getDocumentAccess` should
  return a `watermark.viewCode` (any 8-character serial) so the demo
  shows the overlay reference and both footer lines, and ideally can
  simulate a terms refusal to exercise the `/terms` navigation.
- **n08 (app shell, `App.tsx`, `Terms.tsx`, `AuthContext`)** — provide
  the `/terms` route for students. The viewer navigates there with
  `replace: true` and `state.from` / `state.returnTo` set to
  `/doc/<id>`; if the terms page reads neither key it should still
  land the student somewhere sensible after acceptance. Note the
  app-level guard may redirect before the viewer loads at all; the
  viewer handling is the second line of defence, for example when
  terms change mid-session or the guard is bypassed by a direct link.
- **n03 (stamp and get-document)** — no viewer change is needed for
  the stamped PDF footer or metadata; this owner only needs the
  `X-View-Code` header and watermark payload described above so the
  serial reaches the client in the first place.
- **Integrator** — run the project typecheck and the viewer-related
  tests after merging all v4 owners, then a manual pass at 360 px:
  open a document, confirm `Ref` text in the diagonal overlay, in
  the card footer and under the card; refuse terms and confirm the
  redirect; let a grant expire and confirm the retry message and a
  successful second attempt.

## Verification

UNVERIFIED: this batch is headless and cannot execute commands, so
no typecheck or test output was captured by this owner. The
integrator should run, and paste output for, the project typecheck
(equivalent to `npx tsc --noEmit`), the Vitest suite (viewer tests
for terms navigation, grant-error copy and serial display), and the
local end-to-end script. The code was written to strict TypeScript
with no `any` types and no new dependencies; the only new import is
`useNavigate` from `react-router-dom`, already a project dependency
and already required indirectly by the existing `Link`/`useParams`
usage in this file.
