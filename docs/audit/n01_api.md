# n01 — service layer audit: library scale (facets, paging, mock seed)

## Scope

Owned files only:

- `src/services/portalApi.ts`
- `src/services/portalMock.ts`
- `src/test/portalMock.test.ts`
- `docs/PORTAL-API.md`
- `docs/audit/n01_api.md` (this note)

Everything else (migrations 105/106, `src/types/portal.ts`,
`src/lib/levels.ts`, UI pages/components, `portalMockActivity`) was
read as contract context and not edited.

## What changed

### `src/services/portalApi.ts`

- `listDocuments(filters?)` now honours `DocumentFilters.limit` and
  `DocumentFilters.offset`:
  - `limit`: default 200, clamped to 1..500 (non-finite/non-number
    falls back to 200), truncated to an integer.
  - `offset`: default 0, clamped to a minimum of 0.
  - Applied as `.range(offset, offset + limit - 1)`.
  - Ordering changed from `created_at` desc to `year` desc with
    nulls last (`nullsFirst: false`), then `title` asc, so a mobile
    "Load more" walks a stable, newest-year-first list.
  - All existing filters (semester, track, course, kind, exam_type,
    year) and the existing search escaping (`sanitizeSearchTerm` /
    `buildSearchFilter`: control chars and `"(),*` stripped, `%`/`_`
    escaped, 100-char cap) are unchanged.
  - The narrow `QueryBuilder` structural type gained
    `range(from, to)` and the `nullsFirst` order option; no `any`
    was introduced.
- New export `listCourseFacets(): Promise<{ semester: string; track: Track; course: string; kind: DocKind; count: number }[]>`:
  - Real mode calls `db.rpc("library_courses")` (migration 106,
    SECURITY INVOKER, so RLS decides what the caller can count).
    Rows are validated (`semester`/`course` non-empty, `track` in
    the track set, `kind` in the kind set, `doc_count` — or `count`
    — coerced via the existing count helper, truncated, must be
    > 0), sorted by semester/track/course/kind, and returned
    unfolded.
  - If the RPC is missing (PostgREST `PGRST202`, Postgres `42883`,
    or a `library_courses` does-not-exist / schema-cache message),
    it falls back to a paginated select of
    `semester, track, course, kind` with `.range()` in steps of
    1,000 rows, ordered by those four columns for stable pages, and
    aggregates client-side. Any other RPC error, or a non-array
    payload, throws the existing user-readable course-list error.
- `listCourses()` keeps its exact previous return type
  `Promise<{ semester: string; track: Track; course: string; count: number }[]>`
  but is now implemented by folding `listCourseFacets()` (summing
  counts per semester/track/course) instead of fetching every
  document row — PostgREST caps a response at 1,000 rows and the
  archive is ~1,900 documents, so the old whole-table read would
  silently under-count.
- No other exported name, signature, error message, or behaviour in
  this file was changed.

### `src/services/portalMock.ts`

- Mirrors the real layer exactly:
  - `listDocuments(filters?)` applies the same limit normalisation
    (default 200, clamp 1..500), the same offset normalisation
    (min 0), then filters, sorts by year desc nulls-last then
    title asc (id as a final tie-breaker), and slices
    `[offset, offset + limit)`.
  - New export `listCourseFacets()` with the identical signature,
    aggregating the in-memory documents per
    semester/track/course/kind, sorted the same way, behind the same
    usable-session guard as `listCourses`/`listDocuments`.
  - `listCourses()` unchanged in shape/behaviour (direct fold over
    the in-memory documents).
- Seed grown from 12 to 52 documents: the original 12 entries keep
  their exact ids, titles, and fields (`...0001`–`...0012`), and 40
  new entries (`...0013`–`...0052`) were added covering:
  - Levels LS1-LS6, MS1, and CONCOURS (LS4 and LS5 and LS6, MS1 and
    CONCOURS are new; LS1-LS3 gained older papers).
  - All three tracks (french/english/arabic) in the new entries.
  - `midterm`, `final`, and `resit` sessions, plus `null` exam
    types on guides/notes.
  - Years 2018 through 2026 (2018/2019/2020/2021 papers included).
  - Every kind: 21 new past exams, 9 new mock exams, 8 new study
    guides, 1 new notes entry, on top of the original mix.
    Courses are the existing medical set (Pharmacology, Pathology,
    Internal Medicine, Surgery, Radiology, …) plus Paediatrics,
    Neurology, Cardiology, Obstetrics, Psychiatry, Emergency
    Medicine, and Community Medicine. No new LS1/french/Anatomy
    document was added, so the pre-existing facet expectation for
    that course remains count 1.

### `src/test/portalMock.test.ts`

- Two pre-existing seed-count expectations were updated (not
  weakened) to the enlarged seed, because a bigger seed makes the
  old literals false: the seeded-library test now expects 52
  documents across LS1-LS6/MS1/CONCOURS (still exact sets for
  semesters and tracks), and the course-counts test now expects
  the folded counts to sum to 52 (the LS1/french/Anatomy count-1
  assertion is unchanged). Every other pre-existing test body is
  untouched; several already computed expectations dynamically
  from `listDocuments()` and pass unchanged with 52 documents.
- Appended (no existing assertion removed or loosened):
  - `course facets`: counts sum to the library size, keys are
    unique per semester/track/course/kind, kinds are valid,
    folding facets by kind reproduces `listCourses()` exactly, and
    known facets exist (LS1/french/Anatomy/past_exam,
    LS4/french/Pharmacology/past_exam, CONCOURS/arabic/
    Pharmacology/mock_exam, MS1/french/Internal Medicine/
    past_exam — each count 1).
  - `document limit, offset and ordering`: limit honoured;
    consecutive offset pages disjoint and contiguous with one
    larger page; limit clamped to 1..500 and offset to >= 0
    (`limit: 0` → 1 row, `limit: 10000` → same as 500, negative
    offset → from start, offset past the end → `[]`); year-desc /
    nulls-last / title-asc ordering properties over the whole
    seeded list and within a single year.
  - `null-year ordering`: a council-uploaded guide with
    `year: null` and an alphabetically-first title sorts after
    every dated document (proves nulls-last, not title order).
  - `seeded new levels`: LS4/LS5/LS6/MS1/CONCOURS each filter to
    non-empty single-level results; years span 2018-2026 and exam
    types are exactly {midterm, final, resit, null}; at least five
    guides and five mock exams exist, including MS1 guides and
    CONCOURS mocks.

### `docs/PORTAL-API.md`

- Header now lists migrations 105 (wider level check) and 106
  (`library_courses()`).
- New "Library facets — `library_courses()` RPC" section: shape,
  SECURITY INVOKER/RLS note, the 1,000-row PostgREST cap, the
  missing-RPC fallback, and row validation.
- `documents` table-read note and the `listDocuments` service entry
  now document `limit` (default 200, clamp 1..500), `offset`
  (default 0), `.range(offset, offset + limit - 1)`, and year-desc
  nulls-last-then-title ordering.
- New `listCourseFacets()` service entry with its full return
  type; `listCourses()` entry rewritten to describe the RPC fold
  plus paginated fallback instead of the whole-table read.
- Mock-mode seed description updated from ~12 to 52 documents with
  the level/kind/year spread. (One pre-existing wording slip in
  the `uploadDocument` entry — "Supabase statistics upload API" —
  was left byte-identical to avoid an unrelated diff; flagging it
  here / in Handoff below.)

## Verification

Performed in this headless batch (static inspection only — this
environment cannot execute commands, by the batch contract):

- Export mirror checked by reading both files: `portalApi` and
  `portalMock` now export the same service names with identical
  signatures for the changed surface (`listDocuments`,
  `listCourses`, `listCourseFacets`), and every other previously
  exported function is present in both with unchanged behaviour.
- Seed count checked by enumeration: 12 original entries retained
  verbatim (ids `...0001`–`...0012`) + 40 appended entries
  (`...0013`–`...0052`) = 52; levels, tracks, kinds, exam types,
  and years in the appended entries were each tallied above.
- Logic traced for the new paths: limit/offset normalisation is
  identical in real and mock code; the RPC path validates every
  field before use, the missing-RPC detection covers the documented
  PostgREST/Postgres codes and messages, the fallback loop breaks
  on a short page (an exact multiple of 1,000 terminates on the
  following empty page), and `listCourses()` is a pure fold of
  `listCourseFacets()`, so folded and unfolded counts cannot drift
  apart. No `any`, no TODO/placeholder code was added; all error
  paths throw the module's existing user-readable messages.
- Test expectations in the pre-existing suite were re-checked
  against the new seed and ordering: dynamic-expectation tests
  (filters, search, upload/delete lengths) are order- and
  count-insensitive; the two updated literals match the enumerated
  seed; the appended tests assert only exact, hand-verified seed
  facts (facet count-1 rows were confirmed against the seed table
  above).

UNVERIFIED (must be run where a shell exists):

- `UNVERIFIED: typecheck/tests/build were not executed in this
  headless batch` — run `npx tsc --noEmit`,
  `npx vitest run src/test/portalMock.test.ts` (full suite:
  `npx vitest run`), and `npm run build`. Expected: typecheck
  clean; the mock suite passes including the appended facet /
  paging / new-level tests; the previously reported 105-test
  baseline grows by the appended tests.
- `UNVERIFIED: live library_courses RPC behaviour` — after
  applying migrations 105+106 to a real project, call
  `select * from library_courses()` as an authenticated student and
  as council and confirm row shape (`doc_count` numeric type),
  RLS scoping, and that `listCourses()`/`listCourseFacets()` match
  `select semester, track, course, kind, count(*) … group by …`
  totals. Also confirm the missing-RPC fallback by exercising an
  environment without migration 106.
- `UNVERIFIED: PostgREST order syntax acceptance` — the real
  `listDocuments` relies on `.order("year", { ascending: false,
  nullsFirst: false })` followed by `.order("title", …)`; confirm
  against the installed supabase-js version in the typecheck/
  live run above (the structural `QueryBuilder` type was extended
  to match, so a mismatch would fail compilation, not silently).

## Handoff — what another owner must change

- DB owner: apply `105_more_levels.sql` then
  `106_library_scale.sql` (both reported not yet applied). Until
  106 is applied the service layer falls back to the paginated
  select, which is correct but slower; no client change is needed
  when 106 lands.
- Types owner: nothing. `DocumentFilters.limit`/`offset` already
  exist in `src/types/portal.ts`; `listCourseFacets` return shape
  is spelled out inline in both service files. Do not add a
  parallel facets type unless you also update both signatures.
- Library/UI owners (Library page, filters, council Files/Overview):
  adopt `limit`/`offset` page-by-page loading ("Load more" with a
  growing offset, keeping the page size constant) and
  `listCourseFacets()` for level/track/course/kind pickers instead
  of deriving facets from a full `listDocuments()` fetch. Note the
  ordering is now year-desc/title-asc, not newest-uploaded-first —
  anything that assumed `created_at` order must be rechecked.
  Level codes beyond LS3 (LS4-LS6, MS1, CONCOURS, OLD) are valid
  filter values and seed data now exercises them.
- `portalMockActivity` owner: no change required. `getStats()`
  counts documents from the same in-memory array, so
  `documents_total`/`documents_by_kind` now report the 52-document
  seed automatically; activity seeds are untouched.
- Docs owner (optional, cosmetic): fix the one-word slip noted
  above in the `uploadDocument` entry of `docs/PORTAL-API.md`
  ("Supabase statistics upload API" → "Supabase Storage upload
  API"); left untouched here to keep this diff scoped.
