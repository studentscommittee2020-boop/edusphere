# m03 — Student Library mobile audit (360px first)

Scope: `src/pages/Library.tsx` only (standalone `/library` and the embedded
council-console instance). Measurements below are the supplied live-demo
measurements at 360x740 plus static inspection of this file in the headless
batch; no browser or device run was possible in this batch.

## Measured / verified

1. Live demo, `/library` as a student at 360x740: `scrollWidth` 529 > 360 and
   the layout viewport grows to 529, so the whole page is wider than the
   phone. No element outside a scroller extends past 360 — the cause is an
   ancestor track sizing to max-content, not a card.
2. Root cause confirmed in code: the page grid had no column template on
   mobile (`grid gap-8`), so its single implicit `auto` track took the
   max-content of the course chip row and document skeletons (three ~175px
   `shrink-0 snap-start` chips ≈ 529px), and the standalone root lacked
   `min-w-0` (the embedded branch already had it), so as a flex/grid item it
   could not shrink below that content. The document grid had the same
   implicit-auto-track exposure on mobile.
3. Touch targets in this file (static check): section tabs are `min-h-11`
   (44px), course chips keep `min-h-[52px]`, course list rows, retry and
   Clear-filters buttons are `min-h-11`, and the new Show-more button is
   `min-h-12` (48px). All interactive elements carry `touch-manipulation`
   and visible focus rings; nothing is hover-only.
4. Inputs: this file contains no text input of its own. The search/sort
   inputs live in `src/components/library/LibraryFilters.tsx` (supplied code
   uses `text-base`, so no iOS zoom there) — re-verified for the other owner
   below.
5. States present and kept: course/document skeletons (with
   `motion-reduce:animate-none`), retryable error panels for courses and
   documents, per-section empty states, and `aria-busy`/`aria-live`
   reporting. Section, semester, track, exam-session, course, search and
   sort behaviour, search params, tab keyboard order (role=tablist, roving
   tabindex, Arrow/Home/End) and `export default Library;` are unchanged.
6. UNVERIFIED: no runtime re-measurement was run in this headless batch.
   After merge, re-measure at 320 / 360 / 412 wide, portrait and landscape,
   on desktop Chrome device emulation and a real Android plus iPhone Safari
   (dynamic toolbar, notch/safe-area): page `scrollWidth` must equal the
   layout width on `/library` and each embedded council library tab, and
   sticky filters must not cover content (`env(safe-area-inset-*)`,
   `100dvh` shell permitting).

## Defects fixed — `src/pages/Library.tsx`

1. Layout root cause: main grid is now `grid-cols-[minmax(0,1fr)]` on mobile
   (and the document grids too, with `[&>*]:min-w-0`), so no track can size
   to the 529px max-content of the chip row again.
2. Page root: both standalone and embedded branches now have `min-w-0`,
   `max-w-full` and `overflow-x-clip`, so this page can never widen the
   layout viewport even if a nested owner file reintroduces a wide child.
3. Horizontal scrollers contained: the section tablist and the course chip
   row now carry `max-w-full min-w-0` + `overflow-x-auto`, and every
   ancestor on the path (`aside`, documents `section`, tab panel, group
   wrappers, skeleton wrappers) carries `min-w-0 max-w-full`.
4. Embedded accessibility defect: in council embedding there is no tablist,
   so the tab panel no longer points `aria-labelledby` at a tab id that does
   not exist; it uses `aria-label` with the section name instead.
5. Performance/feel: document cards are now paginated client-side — first
   24 in the active section render, then a 48px "Show more documents"
   button (with a Showing X of Y line) adds 24 at a time, resetting on any
   section/filter/search/sort change. Course → session → year grouping and
   newest-first year order are unchanged inside the page.
6. Readability/RTL: user-supplied strings (greeting name, course names,
   results heading/summary, group headers) get `dir="auto"`,
   `overflow-wrap:anywhere` and `text-start`; truncated course names keep
   the full text in a `title` attribute; `text-left` replaced with the
   logical `text-start` on chips and course rows.
7. Readability: primary explanatory text (intro, error messages, empty
   states, results summary, semester/track context) is now `text-base`
   (16px) on phones; small `text-xs` remains only for meta labels/counts.
8. Motion: `motion-reduce:transition-none` added to tabs, chips, course
   rows and buttons in this file (skeletons already had it).

## Another owner must change

1. `src/components/library/LibraryFilters.tsx` — its wrapping `section` has
   no `min-w-0`/`max-w-full`, and its sticky bar uses negative margins
   (`-mx-4 sm:-mx-6 lg:-mx-8`) that assume page padding; in the embedded
   council instance (Library root `px-0`) that bar can extend past its
   container. Add `min-w-0 max-w-full` to the section, keep the sticky bar
   inside its parent box, and re-check it at 320px embedded. (Library's
   `overflow-x-clip` root now contains the page-level effect, but the bar
   edges/focus rings can still be clipped.)
2. `src/components/library/DocumentCard.tsx` — add `min-w-0` to the card
   link and `dir="auto"` + `overflow-wrap:anywhere` to title, course and
   badge text so long Arabic/French names cannot force a grid item wider
   than its `minmax(0,1fr)` track, and confirm badge/meta text sizes on a
   320px phone. (Library now supplies `[&>*]:min-w-0` on the grid, but the
   card content itself is that owner's file.)
3. `src/components/Layout.tsx` (app-shell owner) — the main content wrapper
   above this page must be `flex-1 min-w-0` (not just `flex-1`), or any
   flex parent can re-expand a page whose root is `min-w-0`; also confirm
   the viewport meta (`width=device-width, initial-scale=1, viewport-fit=cover`)
   so safe-area insets and `100dvh` behave on iPhone Safari.
4. `src/pages/Council.tsx` + council panels (council owner) — the supplied
   live measurement shows `scrollWidth` 438 > 360 on EVERY council tab;
   that is the console shell/tab bar or panel wrappers, outside this file.
   Apply the same treatment there: `min-w-0 max-w-full` on tab scrollers
   and panel wrappers, `minmax(0,1fr)` grid tracks, stacked cards instead
   of wide tables below `md`.
5. `src/components/CookieBanner.tsx` (tracker owner) — supplied measurement:
   the banner is a fixed 378px-tall section on a 740px screen (half the
   phone) until dismissed. Cap its height, make it a compact bottom card
   with internal scroll if needed, and re-check it does not cover the
   Library sticky filters or Show-more button at 320px wide.
