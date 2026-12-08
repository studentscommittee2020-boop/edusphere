# m07 — FilesPanel batch uploader: mobile audit

Scope owned: `src/components/council/FilesPanel.tsx` only (plus this note).
Mode: headless static audit/fix. No commands were run in this session, so live
browser measurements and typecheck/test results for this file are UNVERIFIED
below; the live numbers quoted are the ones supplied in the contract STATUS
block (360px emulator: council pages at 438px scrollWidth), not new
measurements.

## Measured / verified (static, from the code as supplied)

1. VERIFIED (code): the dropzone labelled control was already full-width with
   `min-h-14` on phones, but the visible copy was desktop-first ("Drag and
   drop PDFs here") and the button read "Choose PDF files". On a phone drag
   and drop is not available, so the primary affordance must be the button.
2. VERIFIED (code): every queue row rendered all seven meta fields expanded.
   With a 100-file batch that is hundreds of inputs in the DOM and a very
   long scroll on a low-end phone, with no way to collapse a row.
3. VERIFIED (code): defaults and queue-row fields used `grid-cols-1` below
   `sm`, so Level/Track/Kind/Year stacked one per row at 360px and 320px.
4. VERIFIED (code): the upload actions (Upload / Cancel / Retry failed /
   Clear finished) sat after the whole queue list, off-screen while editing
   rows near the top of a long batch; there was no overall progress summary.
5. VERIFIED (code): the uploaded-documents table was shown from `sm` (640px)
   up, and its wrapper had no `max-w-full`; cards were only below `sm`, not
   below `md` as the task requires. At `md` the 760px-min table scrolls
   inside its own contained scroller.
6. VERIFIED (code): all inputs already used `text-base` (16px, no iOS focus
   zoom) and `min-h-11` (44px), and the delete dialog already used
   `100dvh` + safe-area bottom padding, but it was a centred dialog on
   phones.
7. VERIFIED (code): long user content (file names, titles, courses) relied on
   `break-words`/`break-all` in most places, with no `dir="auto"` for Arabic
   or French names and a physical `left-3`/`pl-10` search icon/input padding.
8. VERIFIED (code): the uploaded list rendered every returned document row;
   on a large library that is hundreds of heavy rows on a phone.
9. UNVERIFIED: live 320/360/412px overflow, sticky-bar behaviour inside the
   council shell, and the bottom-sheet dialog rendering were not executed in
   this headless session. Typecheck (`tsc --noEmit`) and the vitest suite
   were not run; the integrator/CI must run them.

## Defects fixed in src/components/council/FilesPanel.tsx

1. Dropzone is phone-first: drag copy and larger icon are `sm:`-only, phones
   get "Upload PDFs" + a full-width 56px "Choose PDFs" / "Choose more PDFs"
   button (≥44px target, 16px text), and the file input now references the
   hint via `aria-describedby`.
2. Queue rows are stacked cards with collapsible details: a 44px
   "Document details" toggle (`aria-expanded`/`aria-controls`, rotating
   chevron, reduced-motion safe) shows/hides the seven meta fields; status,
   duplicate badge, error, per-file progress, skip checkbox and retry stay
   visible when collapsed, and a one-line summary (`LS2 · French · Calculus
   · Past exam · Final · 2024`) is always readable. First row and any error
   row start expanded so the common edit/retry paths are not buried.
3. Defaults layout is two-across on phones: Level|Track, Course full-width,
   Kind|Year, Exam session full-width (`order-*` places Year before the
   session select without changing DOM/tab order); `lg` restores the
   three-column desktop arrangement. Same pattern inside queue rows.
4. Upload actions moved into a sticky bottom bar (`sticky bottom-0`,
   `env(safe-area-inset-bottom)` padding, solid background, no blur) with an
   overall progress bar (`role="progressbar"`, done/total text) while a
   batch runs; Upload remains the single primary button (no duplicate
   accessible name), Cancel/Retry/Clear keep their existing handlers.
5. Uploaded documents: cards below `md` (`md:hidden`), table from `md` up
   inside a contained `min-w-0 max-w-full overflow-x-auto` scroller, so a
   wide table can never widen the page. List rendering is capped at 20 rows
   with a "Show more documents (N more)" button (reset when filters change)
   to keep low-end phones fast.
6. Delete confirmation is a bottom sheet on phones (`max-sm:` anchored to
   the bottom, full width, rounded top corners, `100dvh` max height,
   safe-area padding, full-width 44px Cancel/Delete stacked in reverse);
   desktop keeps the centred dialog.
7. Filters are two-across on phones (Level|Track, Session|Kind) instead of
   four stacked rows.
8. RTL/logical fixes: search icon and padding use `start-3`/`ps-10`/`pe-3`,
   the table uses `text-start`, and `dir="auto"` + `[overflow-wrap:anywhere]`
   were added to file names, titles, courses and the delete description so
   long Arabic/French strings wrap instead of overflowing.
9. Containment: root, sections, fieldset, queue list, cards and scrollers
   carry `w-full max-w-full min-w-0`; grid children keep `min-w-0` with the
   shared 16px/`min-h-11` input class, so nothing in this file can force the
   layout viewport wider than the device at 320px.
10. `touch-manipulation` added to the big choose/upload/delete/show-more
    targets to remove tap delay on phones; no exported name, prop, route or
    service signature was changed, tab order is unchanged, and all existing
    upload/delete/duplicate/retry behaviour is preserved.

## Must be changed by other owners (named files)

1. `src/pages/Council.tsx` (console owner): the STATUS measurements show
   every council tab at 438px on a 360px phone, which this file cannot cause
   (its root is `min-w-0 max-w-full` and its only scroller is contained).
   The council header/tab-bar/wrapper must get `min-w-0 max-w-full` with the
   tab row as its own contained `overflow-x-auto` scroller. The same
   wrapper chain must not use `overflow-hidden`/`overflow-x-auto` on an
   ancestor of FilesPanel, or the sticky upload bar will be trapped by that
   ancestor instead of the viewport.
2. `src/components/Layout.tsx` and `src/App.tsx` (app-shell owner): ensure
   the main content wrapper is `w-full max-w-full min-w-0` (no fixed widths)
   so panels can shrink at 320px, and confirm the shell uses `100dvh`
   rather than `100vh` so the sticky bar and bottom sheet sit correctly
   under the iOS Safari dynamic toolbar.
3. `index.html` (app-shell owner): confirm `viewport-fit=cover` is present;
   without it `env(safe-area-inset-*)` returns 0 on notched iPhones and the
   sticky bar/bottom sheet lose their home-indicator clearance.
4. `src/components/ui/alert-dialog.tsx` (primitive owner): verify the
   base `AlertDialogContent` classes merge with the `max-sm:` bottom-sheet
   overrides via tailwind-merge (left/top/translate conflicts). If they do
   not, the primitive itself must accept a mobile bottom-sheet positioning
   variant — do not work around it in FilesPanel.
5. Integrator/CI: run `tsc --noEmit`, the vitest suite and a 320/360/412px
   browser pass over `/council` (Files tab) including a 100-file queue and
   the delete sheet; all three are UNVERIFIED in this headless session.
