# n03 — Council Files panel at scale

Owner files: `src/components/council/FilesPanel.tsx`, this note.
Scope: level pickers, server-paginated uploaded-documents list, duplicate detection. The batch uploader (drag/drop incl. folders, filename prefill, defaults + Apply to all, per-row editing, skip/remove/retry, 3-at-a-time upload with progress, cancel-remaining, clear-finished, uploaded/failed summary) and its mobile layout (360px, 44px targets, `min-w-0`, safe-area sticky upload bar) are unchanged in behaviour.

## What changed

### Levels — all levels from `src/lib/levels.ts`
- Removed the hard-coded `SEMESTERS = ["LS1","LS2","LS3"]`.
- New `LevelSelectOptions` renders every entry of `LEVELS` grouped by `LevelOption.group` (`Licence` / `Master` / `Other`) inside `<optgroup>` elements, with option text from `levelLabel(code)` (e.g. “LS1 · Licence 1, semester 1”, “Concours”, “Old sessions”). Used by: the “Defaults for all files” Level select, every per-row Level select in the upload queue, and the uploaded-list Level filter.
- Default level is unchanged: `useState("LS1")`.
- Row summaries and the uploaded list show `levelShort(code)` (code for LS/MS, words for CONCOURS/OLD) with `levelLabel` as the tooltip/title, so table/card rows stay compact.
- Validation in `buildUploadMeta` now uses `isLevelCode(row.semester)` instead of `/^LS[1-9]$/`, so MS levels, CONCOURS, OLD (and any code `levels.ts` accepts) pass. If a row somehow carries a code not in `LEVELS`, the select still renders that one value with `levelLabel` so it is never silently blank.

### Uploaded documents — server-paginated, never fetch-all
- Deleted the “load everything” paths: the former `listDocuments({})` full fetch (`allDocuments` state + loader) and the client-side slicing (`visibleUploadedCount` / “Show more documents (N more)” over an already-fully-loaded array) are gone. Every documents request in this file now carries an explicit `limit`/`offset`:
  - first/filtered page: `listDocuments({ ...filters, limit: 50, offset: 0 })`
  - Load more: `listDocuments({ ...filters, limit: 50, offset: fetchedCount })`, then appends with id-based de-duplication.
- Filters sent to the server are exactly: level (`semester`), track, kind, exam session (`exam_type`) and search, debounced 350ms as before; filter/clear changes reset to offset 0 through a generation-guarded loader (stale responses are discarded, Load-more results from a previous filter set are discarded too).
- `hasMore` is driven by the last page size (a full 50-row page means there may be more) and is corrected by the facet total when that total has been loaded.
- “Load more documents” button (with spinner while loading, disabled while a first/reset load is running, `aria-live` “Showing X loaded [of Y] documents”) replaces the old client-side button. A failed Load-more shows its own alert with Try again and does not advance the offset, so retry fetches the same page.
- Count line: when `listCourseFacets` is available in `portalApi`, its result is requested for the current filters and turned into a total (see adapter below); header shows “N documents · X loaded” accordingly. When it is absent/fails, the total falls back to the exact count inferred from a short final page, and otherwise shows loaded count only. The count is never derived by fetching all documents.
- After a successful batch, the list resets to the first server page for the current filters (new uploads are at the top, as before) and the facet total/courses refresh. After a successful delete, the row is removed locally, the raw fetched offset and inferred total are decremented by one, and only the facet total is refreshed — already-loaded pages are preserved instead of refetching everything/first-page.

### Duplicate detection at scale
Three layers, badge text and “still allowed, skip it yourself” semantics unchanged:
1. Currently loaded pages: `hasExistingDuplicate(row, documents)` now checks only the server pages actually loaded (first page + any Load-more pages), using the existing normalised key `(semester, track, course, kind, exam_type, year)` (course normalised for case/accents/Arabic folding).
2. Within-batch duplicates: unchanged (`hasBatchDuplicate`).
3. Server check before upload: in the upload worker, after PDF validation and before `uploadDocument`, `checkServerDuplicate` runs — but only when the local list is not provably complete (it skips when a successful unfiltered load has no further pages and covers the facet total). It calls `listDocuments` with the exact tuple `{ semester, track, course, kind, exam_type?, year?, limit: 50, offset: 0 }` and matches returned rows by the same normalised key. Results are cached per duplicate-key for the batch, stored on the row as `serverDuplicate`, reset whenever the row’s meta/title/defaults/retry/skip state changes, and OR-ed into the existing “Possible duplicate” badge. It is advisory (upload still proceeds, per contract v3.6) and fail-open: a failed check never blocks an upload. The row is re-read after the `await`, re-checked for skip/cancel, and the meta is rebuilt from the freshest row snapshot before uploading, so edits made during the check are not lost.

### Delete
Unchanged confirmation `AlertDialog` (same copy, destructive action, busy/disabled state, mobile bottom-sheet styling); only the post-delete refresh changed as described above.

## What was verified (static, this headless batch)
- Re-read the previous `FilesPanel.tsx`, `src/lib/levels.ts`, `src/types/portal.ts` and the `listDocuments`/`listCourses` shapes in `src/services/portalApi.ts` as supplied in the brief; kept every existing exported name, prop (`QueueRowProps`), id, aria-label and user-visible behaviour except the intentional “Load more documents” wording/pagination and level option lists.
- Checked by inspection that this file contains no unbounded `listDocuments({})`/`listDocuments()` call: all calls pass `limit: 50` (constant `UPLOADED_PAGE_SIZE`) with `offset` 0 or the running fetched count; the server duplicate check uses `limit: 50, offset: 0` with the exact tuple.
- Checked that `LS1` default remains, grouped `LEVELS`/`levelLabel` are used in all three selects, `isLevelCode` replaces the LS-only regex, and `levelShort` is only presentation in summaries/lists.
- Checked race handling by inspection: reset loads bump a generation counter and set `documentsLoadedRef = false` before awaiting; Load-more and facet loads capture the generation/request id and discard stale results; fetched-offset only advances on a current-generation success, and appended pages are de-duplicated by id.
- Checked strict-TS surface by inspection: no `any`; the optional `listCourseFacets` is accessed structurally (`unknown` → guarded `typeof === "function"` cast), `DocumentFilters` spreads add `exam_type`/`year` only when non-null, and all row-state patches are typed `Partial<UploadQueueRow>` including the new `serverDuplicate` field.

UNVERIFIED (could not run anything in this headless batch — no commands, no other files):
- TypeScript/build: run `npx tsc --noEmit` and the app build.
- Existing vitest suite and any FilesPanel component tests (mock behaviour for `limit`/`offset` and for the optional `listCourseFacets` namespace access needs a run).
- Live behaviour against Supabase with ~1,900 documents: page boundaries at exactly 50/1000 rows, ordering stability of `listDocuments` under `limit`/`offset`, and the duplicate server-check round-trip per row.

## What another owner must change / confirm
1. **Services owner (`src/services/portalApi.ts` + `portalMock.ts`, parity required):**
   - `listDocuments` must actually honour `filters.limit` (default 200/max 500 per contract, this panel always sends 50) and `filters.offset` with a stable order (currently `created_at desc`), otherwise Load-more will duplicate/skip rows. The version supplied in this brief ignored both fields.
   - Provide `listCourseFacets` (real + mock) for the count line. This panel calls it as `listCourseFacets(filters?)` and accepts, without `any`: a number, a record with `total`/`count`/`doc_count`/`document_count`, an object wrapping rows under `facets`/`courses`/`rows`/`data`, or an array of facet rows with `doc_count`/`count` (filtering rows client-side by any of semester/track/kind/course/exam_type that the row actually carries). If the service returns plain facet rows (semester, track, course, kind, doc_count from migration 106 `library_courses()`) and ignores the filters/exam-session/search dimension, the displayed facet total for exam-session or free-text-search filters will overstate the true filtered total — so either filter server-side (including exam_type/title search) before returning rows/a total, or confirm this approximation is accepted. Absence of the function is handled (fallback to inferred/loaded count).
   - `listCourses()` (still called once for the course datalist suggestions) must be backed by the `library_courses()` RPC / paginated `.range()` queries, not by selecting the whole `documents` table — as supplied it selected every document’s course columns, which defeats the not-fetch-all rule at 1,900 rows even though this panel no longer calls `listDocuments` unbounded.
2. **DB/migrations (already-decided files, just confirm applied):** migration 105 level values (LS1–LS9, MS1–MS9, CONCOURS, OLD) matching `isLevelCode`, and migration 106 `library_courses()` returning `(semester, track, course, kind, doc_count)` for the caller’s RLS view.
3. **Offset-pagination caveat for whoever owns ordering:** `offset` pagination over `created_at desc` can shift if documents are inserted/deleted between Load-more clicks. This panel de-duplicates by id on append and resets to page 1 after its own uploads, and adjusts the offset after its own deletes; concurrent uploads by another council member between pages may still cause a skipped/duplicated boundary row on the next Load more (acceptable for a council admin list; a cursor change would be a service+panel contract change).
4. **Tests owner:** add/adjust component tests for: grouped level options incl. CONCOURS/OLD and LS1 default, first page `limit:50/offset:0`, Load-more offset progression + dedupe + short-final-page `hasMore=false`, facet-total display when `listCourseFacets` exists and fallback when it does not, local-page vs server duplicate check (exact tuple query, fail-open), and delete-confirm flow. Note this panel imports the service as a namespace (`import * as portalApi`) to access the optional facet function, so mocks must provide that namespace shape.
