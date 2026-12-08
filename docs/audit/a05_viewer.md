# Viewer audit (a05)

Scope: `src/components/WatermarkedPdf.tsx`, `src/pages/DocumentViewer.tsx`
against the portal contract viewer rules (canvas rendering with pdf.js,
fit-to-width under 768px, two-finger pinch and double-tap zoom, in-canvas
plus CSS watermark, no download/print/open-in-new-tab, context menu /
drag / selection disabled, Ctrl+P and Ctrl+S blocked, print hidden,
bytes passed to pdf.js as `{ data }` and never as a DOM URL).

1. **High — `src/components/WatermarkedPdf.tsx` — full-resolution page
   bitmaps were retained forever and unbounded.** Every rendered page
   kept its canvas bitmap for the life of the viewer, at
   `zoom x devicePixelRatio` (up to 3 x 2), so scrolling through a long
   exam accumulated dozens of multi-megabyte/bitmaps on a phone and
   eventually killed the tab even though it was showing one page.
   **Fix applied:** pages that leave the observed rendered margin now
   release their bitmap (`width`/`height` zeroed, bitmap-zoom entry and
   rendered/failed markers dropped) and re-render when they return; the
   canvas bitmap scale is capped (`MAX_BITMAP_SCALE`, plus a maximum
   canvas dimension) while CSS sizing still follows the requested zoom.

2. **High — `src/components/WatermarkedPdf.tsx` — browser pinch-zoom and
   the custom pinch handler fought each other.** The scroll container
   declared `touch-action: pan-x pan-y pinch-zoom`, so supporting
   browsers zoomed the layout viewport while the handler also zoomed
   the canvas (double zoom, shifting layout), and pointer capture was
   taken on the very first pointerdown. **Fix applied:** the container
   now allows only `pan-x pan-y` (one-finger panning stays native);
   pointer capture is taken only once a two-pointer pinch actually
   begins, capturing both pinch pointers; pointerdowns that start on an
   interactive descendant (the in-scroll-container load-error retry
   button) are ignored by the gesture tracker so their click is not
   retargeted away and swallowed.

3. **Medium — `src/components/WatermarkedPdf.tsx` — the final pinch zoom
   was discarded when the first finger lifted.** The pending zoom was
   applied only when the pointer map reached zero, but pinch state was
   cleared as soon as it dropped below two, so the last
   pointermove-to-lift adjustment (and any browser-cancelled gesture)
   was lost. **Fix applied:** the pending zoom is now applied
   immediately when a pinch ends for any reason, the scheduled frame is
   cancelled, and `lostpointercapture` for a still-tracked pointer is
   treated as a cancel so stale pointer entries cannot corrupt the next
   gesture.

4. **Medium — `src/components/WatermarkedPdf.tsx` — one unrenderable
   page aborted rendering of all remaining visible pages.** The render
   loop returned from the whole batch on the first non-cancellation
   error, leaving later visible pages blank. **Fix applied:** per-page
   failures are recorded and the loop continues with the next page;
   only cancellation (unmount, superseded zoom/batch) stops the batch.

5. **Medium — `src/components/WatermarkedPdf.tsx` — a failed
   never-rendered page spun forever.** Failed pages kept the loading
   spinner overlay indefinitely with no indication anything went wrong
   (beyond the generic banner). **Fix applied:** failed pages are
   tracked, show an alert icon instead of the spinner, clear their
   failed marker when a retry attempt starts, and are cleared by the
   render-retry action.

6. **Medium — `src/components/WatermarkedPdf.tsx` — render order was
   page-number order, so fast scrolling waited on the wrong pages.**
   Pages render sequentially; with plain ascending order, flinging to
   page 40 rendered margin pages 37–39 first and left the page actually
   on screen blank longest. **Fix applied:** targets are ordered by
   distance from the reader's current page (tracked in a ref, so a page
   change does not cancel/restart an in-flight batch).

7. **Low — `src/components/WatermarkedPdf.tsx` — the "Page X of Y"
   indicator picked the last intersecting page, not the centred one.**
   At zoomed-out sizes several pages intersect the middle band and the
   last entry delivered won. **Fix applied:** the observer now selects
   the intersecting page whose centre is closest to the container
   centre. The same effect also missed `pageSizes` as a dependency, so
   observers could fail to attach if document and sizes ever committed
   separately; `pageSizes` is now a dependency.

8. **Medium — `src/components/WatermarkedPdf.tsx` — failed opens leaked
   the half-loaded document, zero-page PDFs spun forever, and scroll
   position survived a document swap.** A `getPage` failure left the
   loaded document alive until unmount; a 0-page document left
   `pageSizes` empty and showed "Loading document..." forever; a new
   `data` prop kept the previous scroll offset while claiming page 1.
   **Fix applied:** the document is destroyed on open failure, a
   sub-1-page document is an explicit empty-document error, and the
   scroll container resets to the top when a load starts.

9. **Medium — `src/pages/DocumentViewer.tsx` — the previous document
   (and its watermark identity) could flash under a new document URL.**
   Access/error state was cleared only in a passive effect after paint,
   so a direct doc-to-doc navigation rendered the old document for a
   frame. **Fix applied:** fetched access and errors are tagged with
   the document id they were loaded for and are only rendered when they
   match the id currently in the URL; the loading flag is derived from
   that gate instead of a stale state value. An empty/whitespace title
   also fell through to a blank heading (`??` only catches nullish);
   the heading now falls back to "Document".

10. **Medium — `src/components/WatermarkedPdf.tsx`,
    `src/pages/DocumentViewer.tsx` — long-press image saving and
    pull-to-refresh/scroll chaining were not deterred on mobile.**
    iOS Safari's long-press callout (save/copy image) is not governed
    by the context-menu handler, and the inner scroller chained to the
    page/pull-to-refresh at its ends. **Fix applied:**
    `-webkit-touch-callout: none` on the viewer roots and page scroller,
    `overscroll-contain` on the page scroller, and `role="region"` on
    the labelled focusable scroller (an `aria-label` on a role-less
    div is ignored by assistive technology).

11. **Low — `src/components/WatermarkedPdf.tsx`,
    `src/pages/DocumentViewer.tsx` — keyboard focus was invisible,
    reduced-motion was ignored, and two text-fidelity nits.** Zoom,
    retry, reset, back-link and scroller focus relied on unspecified
    default outlines; spinners/pulse animated even under
    `prefers-reduced-motion`; the zoom-percentage button's accessible
    name did not state the current zoom; and the CSS watermark layer
    upper-cased the `<name> · <email>` text so it no longer matched the
    traced identity exactly. **Fix applied:** explicit
    `focus-visible` rings on all interactive elements and the scroller,
    `motion-reduce:animate-none` on all spinners/progress, a dynamic
    reset-zoom accessible name including the current percentage, and
    removal of the overlay `uppercase`.

Verification: UNVERIFIED — headless audit (no commands, build, browser,
or device available in this pass). Before release, run the project
build/typecheck and manually check on a phone: pinch and double-tap
zoom, fast fling through a long PDF (no blank current page, no tab
kill), retry after a forced load/render failure, zoom-button and
keyboard focus visibility, and that long-press/Print/Ctrl+P/Ctrl+S are
deterred while the stamped watermark remains legible.
