# Mobile audit — m05 viewer (DocumentViewer + WatermarkedPdf)

Scope: student/staff on 320 / 360 / 412 px phones, portrait + landscape, iPhone Safari
(notch + dynamic toolbar) and low-end Android, one-handed. Files owned here:
`src/pages/DocumentViewer.tsx`, `src/components/WatermarkedPdf.tsx`.
Method note: this batch is headless — no commands, browser or device measurement could
be run here, so every item below is verified by static inspection of the layout chain,
the CSS classes and the gesture code, cross-checked against the live-demo STATUS
measurements (viewer already measured at 360 px with no page-level overflow). Anything
that needs a real device/browser run is listed as UNVERIFIED at the end, not claimed.

## Verified (numbered)

1. Fit-to-width default: `isFitToWidth` initialises true under 768 px (and on the
   server-guess path), is recomputed from the scroll container's `clientWidth` via
   `ResizeObserver`, and resets on `orientationchange` under 768 px while plain resizes
   (mobile browser bar show/hide) keep a manual zoom. Fit uses the widest page in the
   document, so no single rotated/wide page can force horizontal scrolling at fit.
2. Pinch zoom: two-pointer tracking with pointer capture only once a real pinch starts,
   `touch-action: pan-x pan-y` on the scroll region, zoom applied via rAF and the last
   pending zoom flushed on pointer-up/cancel/lost-capture. Buttons inside the scroll
   region (load-error retry) are excluded from pointer tracking so taps are not swallowed.
3. Double-tap zoom: single-pointer tap detection (300 ms / 12 px travel) toggles
   fit-to-width <-> 200%; recognises touch, pen and mouse uniformly through pointer events.
4. Page counter: toolbar shows "Page X of Y" (aria-live polite, atomic), updated by an
   IntersectionObserver band nearest the container centre; prev/next buttons now flank it
   and jump instantly (no smooth scroll) to the adjacent page.
5. Safe areas + viewport units: outer shell uses `100dvh` height, `env(safe-area-inset-*)`
   padding on all four sides (notch in landscape included); sticky bars sit inside that
   padded shell, so neither the header nor the toolbar can slide under the notch or
   the iOS home indicator. No `100vh` anywhere in either file.
6. Back button: `isStaff` (council/owner) -> `/council` "Back to council", student ->
   `/library` "Back to library"; the same path is used on the error state. Contract v3.9
   (staff open the stamped viewer from the console) holds.
7. No horizontal page overflow chain: root -> shell -> header -> main -> card ->
   scroll region all carry `w-full min-w-0 max-w-full`; the only horizontal scroller
   is the deliberate pan region for zoomed pages, and the pages strip is
   `w-max min-w-full` inside it, left-aligned, so its edges stay reachable (see fix 2).
8. Memory: only pages inside an 800 px margin render; bitmap scale is capped
   (3x) and any canvas dimension capped at 4096 px; eviction zeroes canvas bitmaps of
   pages leaving the margin; unmount releases every canvas; the document is destroyed
   on load failure and on cleanup; the ArrayBuffer is copied before `getDocument`
   (pdf.js detaches its input) and never becomes a blob:/object URL in the DOM.
9. Watermark (3 layers, contract): server-stamped PDF bytes, watermark drawn into each
   canvas (~14% opacity, diagonal tiled), and a decorative CSS overlay
   (aria-hidden, pointer-events-none) that cannot intercept pinch/scroll. Bytes are
   passed as `{ data }` only.
10. Protection: context menu, drag, selection and touch-callout disabled; Ctrl/Cmd+P,
    Ctrl/Cmd+S(+Shift) blocked at capture phase; `@media print { body { display:none } }`
    present in both files; no download/print/open-in-new-tab controls exist. Tracking
    guards (`installViewerGuards`, doc open/close with seconds + highest page) unchanged.
11. Touch targets / focus: back link, prev/next, zoom out, zoom-% and zoom in are all
    min-h-11 (44 px) with min-w-11 (zoom % min-w-14); 8 px gaps between them; visible
    `:focus-visible` rings on every interactive element including the scroll region;
    no hover-only controls; spinners/next-page states are non-interactive.
12. Loading / error states: full-height (>48dvh-equivalent area) spinner states with
    role=status in both layers, error cards capped at max-w-md with w-full buttons that
    stack on phones, `motion-reduce:animate-none` on every spinner/pulse, global
    reduced-motion handling in index.css still applies.
13. Landscape: shell height is `100dvh`-based so a 360 px-tall landscape viewport keeps
    the toolbar reachable; the title clamps to 2 lines below sm (full title in `title=`)
    so a long exam name cannot eat the reading area; fit-to-width re-runs after rotation.
14. Readability: body copy raised to 16 px (text-base) in toolbar, counter, notice,
    error and loading text; user-controlled strings (document title, watermark overlay)
    carry `dir="auto"`; the back link uses logical `-ms-2`; long titles wrap anywhere
    (`[overflow-wrap:anywhere]`) instead of forcing the layout wider.
15. Contract shapes untouched: `WatermarkedPdfProps` unchanged, `export default
    DocumentViewer` kept, routes/labels for zoom ("Zoom in"/"Zoom out"/"Reset zoom to
    fit width... current zoom N%") and "Page X of Y" wording preserved, no service
    signature changed, no feature removed (prev/next added, nothing taken away).

## Defects fixed

1. `src/components/WatermarkedPdf.tsx` — pages strip was `mx-auto w-max`: any zoom wider
   than the container got its left edge margin-centred outside the scrollable area and
   was unreachable by panning; removed `mx-auto` (left-aligned `w-max min-w-full` still
   centres pages when zoomed out via `items-center`).
2. `src/components/WatermarkedPdf.tsx` — CSS watermark overlay font was fixed to the
   viewport (`clamp(13px, 3vw, 26px)`, fixed 64 px row gap, fixed 7 rows): at 200-300%
   zoom the text stayed phone-sized on a 1000 px page and tall pages were covered only
   in the middle; font/gap/row/repeat counts now derive from the page's displayed
   size (capped at 12 rows / 4 repeats, memoised).
3. `src/components/WatermarkedPdf.tsx` — fit-to-width had no rounding safety: reserving
   padding + 4 px now prevents a 1 px spill from summoning a horizontal scrollbar at fit.
4. `src/components/WatermarkedPdf.tsx` — no one-handed page navigation: added 44 px
   Previous/Next buttons around the counter (instant jump, disabled at the ends);
   toolbar now wraps (`flex-wrap`, `shrink-0`) instead of squeezing at 320 px.
5. `src/components/WatermarkedPdf.tsx` — IntersectionObservers re-attached on every zoom
   tick (`zoomKey` dep) during a pinch; removed, observers observe the same DOM nodes
   across zooms, saving low-end CPU during pinch gestures.
6. `src/components/WatermarkedPdf.tsx` — page wrappers gained
   `[content-visibility:auto]` so off-screen pages in long documents skip rendering
   work (explicit inline sizes keep scroll geometry exact; ignored harmlessly where
   unsupported).
7. `src/components/WatermarkedPdf.tsx` — Arabic names/emails were drawn LTR on canvas,
   breaking joining; canvas direction now follows an Arabic-script test. Body/toolbar
   text raised from 14 px to 16 px (counter, zoom %, error banners, loading text).
8. `src/pages/DocumentViewer.tsx` — header used `backdrop-blur` over a translucent bar:
   removed on this low-end target (solid `bg-background`, same contrast, no blur cost
   over the scrolling pages).
9. `src/pages/DocumentViewer.tsx` — shrink chain gaps: root/shell/header/main/error/
   loading wrappers now `w-full min-w-0 max-w-full` with `overscroll-contain` on the
   error scroller, so nothing in the chain can widen the layout viewport at 320 px.
10. `src/pages/DocumentViewer.tsx` — title could force width/height: added `dir="auto"`,
    `title=` with the full title, `[overflow-wrap:anywhere]` and a 2-line clamp below
    sm; back link switched to logical `-ms-2` and 16 px text; notice/error/loading copy
    raised to 16 px; error actions stack full-width on phones (`w-full sm:w-auto`)
    instead of squeezing two 44 px buttons side by side at 320 px.

## For other owners

1. `src/components/CookieBanner.tsx` (tracker owner) — measured 378 px tall on the
   740 px-tall demo phone: it covers the bottom of the first PDF page until dismissed.
   Compact it (max-height with internal scroll, smaller copy/padding on phones) and keep
   its bottom safe-area padding; the viewer itself needs no change for this.
2. `src/index.css` (app-shell owner) — consider a global `overflow-x: clip` on
   `html, body` as belt-and-braces against other pages' overflow (the Library 529 px
   and Council 438 px measurements in STATUS); verify it does not break the sticky
   headers there. The viewer's own chain is already contained without it.
3. `supabase/functions/_shared/stamp.ts` (functions owner) — the server stamp replaces
   characters Helvetica cannot encode with `?`, so Arabic student names read as `???`
   in the stamped layer even though the client canvas/overlay now render Arabic
   correctly; an embedded font or transliteration decision is needed server-side.

## UNVERIFIED (needs a device/browser run, not claimed here)

1. Live overflow/scroll measurements at 320/360/412 px on real Safari + Chrome Android
   (STATUS measured 360 px clean for the viewer before these edits; re-measure after).
2. Pinch + double-tap feel and render latency under slow 3G / low-end CPU with a large
   (100+ page, 50 MB) document — bitmap caps and visible-only rendering are in place,
   but frame times were not measured in this headless batch.
3. Screen-reader announcement behaviour of the aria-live page counter during fast
   flings on TalkBack/VoiceOver.
