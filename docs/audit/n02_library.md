# n02 — Student Library redesign (1,900 documents)

Owner files: `src/pages/Library.tsx`, `src/components/library/LibraryFilters.tsx`,
`src/components/library/DocumentCard.tsx`, this note.

## What I did

### Browse flow (replaces "load everything, filter client-side")

The library no longer fetches documents on mount. A student now walks three
steps inside the active section, and documents are only requested at the end:

1. **Section tabs stay exactly as before** — Previous exams (`past_exam`),
   Mock exams (`mock_exam`), Student council summaries (`guide`/`notes`/`other`),
   same labels, same ARIA tablist behaviour (`role=tablist/tab/tabpanel`,
   arrow/Home/End keyboard navigation), same `LibrarySection` export and the
   same `embeddedSection` prop the council console uses
   (`<Library embeddedSection="exams" />` etc.). `export default Library;`
   is unchanged. Counts on the tabs are now derived from course facets when
   the kind-aware facet service is present; with the aggregate-only service
   the badges are omitted instead of showing wrong per-section numbers.
2. **Level first.** Grouped pickers — Licence (LS1–LS6), Master (MS1–MS4),
   Other (CONCOURS, OLD) — driven by `LEVELS`/`levelLabel` from
   `src/lib/levels.ts`, with a per-level document count for the current
   section. Unknown codes returned by the facets (e.g. a future LS7) are
   appended under "Other" instead of being dropped.
3. **Track second, only when needed.** Shown only if the chosen level has
   more than one track in this section. A single-track level auto-selects
   that track and goes straight to courses.
4. **Course third.** A searchable list ("Search courses" input) of courses
   for the chosen level+track in this section, each row showing its document
   count. The course search is local text filtering over the facet rows —
   no extra network calls.
5. **Documents last.** Only now is `listDocuments` called, with
   `{ semester: level, track, course, kind, exam_type?, limit: 200, offset: 0 }`
   (`kind` passed for the single-kind sections; the summaries section uses
   one bounded call and filters the three summary kinds client-side because
   `DocumentFilters.kind` is a single value). Results are grouped by exam
   session (Midterm, Final, Resit / 2nd session, Other exam, then
   "No session") and inside each session by academic year, newest first,
   null years last. Cards are the existing touch-friendly `DocumentCard`s.

### Global search

The search box at the top is now global across levels/courses/sections:
typing (debounced 250 ms) hides the pickers and calls
`listDocuments({ search, limit: 100, offset: 0 })`. Results render as a flat
card grid; every card shows its level (short code badge, full label in the
title/accessible name via `levelLabel`) and its course. Clearing the search
returns to the preserved level/track/course step.

### Pagination — never more than 200 at once

- Course view fetches at most 200 per request; search fetches 100.
- A full page (`rows.length === pageSize`) enables "Load more documents",
  which requests the next slice at `offset = fetchedCount`, appends
  de-duplicated by document id, and stops when a short page returns.
  Load-more failures keep the already-loaded documents visible and offer a
  retry instead of replacing the list with an error.
- Replace-fetches (step/section/search change) are cancellable via a
  request-id guard, so a slow earlier response can never overwrite a newer
  selection.

### Remembering the choice

Level/track/course are persisted to `sessionStorage`
(`edusphere.library.selection.v1`, JSON `{level, track, course}`) on every
change and restored on mount (URL params `semester`/`track`/`course` still
seed the initial state for standalone deep links, and standalone mode keeps
those params in sync; embedded council mode does not touch the council URL).
On load, a restored selection is validated against the facets: a level/track/
course that no longer exists in any kind is cleared step by step, while a
course that merely has no documents **in the current section** is kept and
lands on the empty state (below) instead of bouncing back to the pickers.

### Empty and error states

- No levels / no tracks / no courses for a choice in this section: plain-
  language `role="status"` copy naming the level/track and the section.
- Course with no documents in this section, and search with no matches:
  icon panel with a specific title ("No mock exams for this course yet"),
  explanation, and a "Back to courses" action.
- Facets load failure: alert panel with the service message and
  "Retry levels and courses". Documents/search failure: the existing
  `ErrorState` with retry (replacement fetch), distinct from load-more
  failure (inline retry, list preserved).

### Mobile / accessibility

- Pickers are full-width buttons (min-height 44–48 px) stacked on phones,
  two-column on `sm:`; the course list scrolls internally
  (`max-h-[60dvh] overflow-y-auto`) instead of stretching the page.
- Breadcrumb `Level > Track > Course` (using `levelShort` for compactness,
  full `levelLabel` in `title`) plus an explicit Back button; every completed
  step is a button that jumps back to that step. Step changes move focus to
  the next step's heading (headings are `tabIndex={-1}`), and "Back to
  courses" is repeated in the documents header for when the panel has
  scrolled away.
- All containers keep `min-w-0 max-w-full`, text uses
  `[overflow-wrap:anywhere]`, and roots keep `overflow-x-clip` — no
  horizontal page overflow at 360 px. Labels on every input, `aria-live`
  result counts, `aria-pressed` on picker buttons, visible focus rings,
  44 px targets throughout.

### `LibraryFilters` compatibility

All previous exports are kept (`SemesterFilter`, `TrackFilter`,
`ExamTypeFilter`, `LibrarySort`, `LibraryFiltersProps`, `LibraryFilters`,
default export) and all previous props still work:

- New optional browse props were **added** (`level`, `levelCounts`,
  `trackCounts`, `courses`, `selectedCourse`/`course`, `onLevelChange`,
  `onCourseChange`, `browseActive`, `sectionLabel`, `facetsLoading`,
  `facetsError`, `onRetryFacets`, plus new `CourseOption`,
  `LevelCountOption`, `TrackCountOption` types).
- `SemesterFilter` was widened to include `MS…`, `CONCOURS` and `OLD`
  (previous `LS…` values still assignable).
- When the browse callbacks are absent, the component renders the legacy
  semester/track/session chip panel with the mobile bottom-sheet behaviour
  exactly as before, so any other caller or test using the old API is
  unaffected. `Library` itself uses the browse mode.

### `DocumentCard` compatibility

Exports unchanged (`KIND_LABELS`, `KIND_GROUP_LABELS`, `TRACK_LABELS`,
`EXAM_TYPE_LABELS`, `DocumentCardProps`, `DocumentCard`, default). The only
change: the semester badge now renders `levelShort(semester)` (so `CONCOURS`
shows "Concours" and `OLD` shows "Old sessions" instead of raw codes) with
`levelLabel(semester)` as the badge title and inside the accessible label.
Whole-card link, badges, file-size/date meta and Arabic `dir/lang` handling
are untouched.

## What I verified

This batch is headless and output-only: I could not run commands, read files
on disk, or execute tests. Verification here is a static cross-check against
the contract and the file contents supplied in the batch prompt:

- Every exported name, prop and behaviour named above was checked against
  the supplied current versions of `Library.tsx`, `LibraryFilters.tsx`,
  `DocumentCard.tsx`, `src/lib/levels.ts`, `src/types/portal.ts`,
  `src/services/portalApi.ts` and the council embedding in `Council.tsx`
  (`<Library embeddedSection=… />`, default import).
- `DocumentFilters` usage matches the supplied type (`limit`, `offset`,
  `exam_type`, `search`, single `kind`): course calls pass
  semester/track/course (+kind for single-kind sections), search calls pass
  `search` with `limit: 100`; no call exceeds a 200-row page.
- No `listDocuments` call happens before a course is chosen (guarded by
  `courseReady`/`searchActive` in the fetch effect), and none happens while
  facets are merely loading.
- Strict-TS self-review: no `any`, all imports used, refs null-checked,
  unknown facet/search payloads parsed through `isRecord` guards, storage
  access wrapped in try/catch, promise rejections handled on every path
  (facets, replace fetch, load-more).

**UNVERIFIED (integrator must run):**
- `npx tsc --noEmit` — UNVERIFIED in this batch (no shell).
- `npx vitest run` (existing 105 tests plus any Library tests) — UNVERIFIED.
- `npm run build` — UNVERIFIED.
- Manual phone-width pass (360 px, no horizontal scroll, focus movement
  between steps) — UNVERIFIED; needs a real browser/device check.

## What another owner must change / confirm

1. **Services owner (`portalApi.ts` / `portalMock.ts`) — important.**
   - `listDocuments` must honour `filters.limit`/`filters.offset` (default
     200, max 500) server-side; the supplied real implementation currently
     ignores them, which would silently break pagination (first page would
     return everything the filters match). The mock must slice by
     limit/offset the same way.
   - Ideally expose `listCourseFacets()` backed by the migration-106
     `library_courses()` RPC returning `(semester, track, course, kind,
     doc_count)`. `Library` probes for it structurally and accepts rows with
     either `count` or `doc_count`; if only aggregate `listCourses()` exists,
     the UI still works but (a) tab counts are hidden and (b) course counts
     are totals across kinds, so a course can be listed in a section where
     it has no documents — those cases land on the new empty states.
   - `listCourses()` must not fetch the whole `documents` table client-side
     (PostgREST 1000-row cap); use the RPC and aggregate in SQL.
2. **Council/Files owner:** uploads already accept LS1–LS9/MS1–MS9/CONCOURS/
   OLD per migration 105 — confirmed against the supplied `portalApi.ts`
   validator; no Library-side change needed. Council tabs embedding
   `Library` need no change.
3. **Tests owner:** if any test asserts the old semester-chip UI, tab count
   badges from a documents fetch, or `listDocuments` being called on mount,
   those assertions contradict the new contract (no fetch before course
   selection) and should be updated to drive Level → Track → Course.
   Step headings are "Choose your level", "Choose your track",
   "Choose your course"; picker buttons show `levelLabel` text and counts.
4. **Assumption to confirm:** for Student council summaries the documents
   call omits `kind` (single bounded 200-row call, filtered client-side to
   guide/notes/other). If the service later supports a multi-kind filter,
   pass all three there and drop the client filter — the pagination and
   grouping code already tolerates a pre-filtered response.
