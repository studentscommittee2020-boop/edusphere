# u6_files audit — batch uploader and document list

Direction (fixed for this run): a view-only exam library and a small console for student council staff. Calm, exact, trustworthy. Exam papers, ink, a desk lamp at night. The `Ref ABCD2345` stamp belongs to the viewer and document cards in other files; this panel keeps quiet chrome so that moment carries the colour. No behaviour change: exports, props, routes, API shapes, ids, form field names, aria, button labels and validation were left intact except for the pure punctuation removals noted below.

## Changed

1. src/components/council/FilesPanel.tsx — Spacing: label gap `mb-1.5` (6px, off the 4px grid) changed to `mb-2` (8px) in `labelClassName`, used by every field label.
2. src/components/council/FilesPanel.tsx — Spacing: chip horizontal padding `px-2.5` (10px, off-grid) changed to `px-3` (12px) in `chipClassName`.
3. src/components/council/FilesPanel.tsx — Spacing: `mt-0.5` (2px nudges) changed to `mt-1` (4px) for the queue-row file size and for the three mobile-card values (Exam, Size, Uploaded).
4. src/components/council/FilesPanel.tsx — Type: removed `uppercase tracking-wide` from the mobile-card term labels and the desktop table header, replaced with sentence-case `font-medium` text at the same labels and sizes.
5. src/components/council/FilesPanel.tsx — Type: section headings `font-semibold` (600) changed to `font-medium` (500), so both `h2` titles sit in the 400–500 weight band and hierarchy comes from size.
6. src/components/council/FilesPanel.tsx — Type/figures: added `tabular-nums` to the uploaded-count summary, both queue counts, progress captions, the mobile-card definition list, the desktop table body and the status chips, so sizes, dates and counts align in one format.
7. src/components/council/FilesPanel.tsx — Icons: dropzone `FileText` normalised from responsive `h-6 w-6 sm:h-8 sm:w-8` to a single `h-4 w-4`, matching the search icon and the button icon set; still lucide only, no emoji anywhere in the file.
8. src/components/council/FilesPanel.tsx — Details: chips changed from full-pill `rounded-full` to `rounded-md` so radius follows element size, and the duplicated destructive chip classes were extracted to one `duplicateBadgeClassName` reused by the error status and the duplicate badge.
9. src/components/council/FilesPanel.tsx — Motion: progress-bar fill now uses `motion-safe:transition-[width]` so the width transition is explicitly disabled under reduced motion; spinners and the chevron already used `motion-safe`.
10. src/components/council/FilesPanel.tsx — Copy: removed trailing periods from two short status strings only (`We couldn’t load documents` heading and the `Showing … documents` caption); no button label wording, error message or placeholder was changed.
11. src/components/council/FilesPanel.tsx — Ponytail: `KIND_LABELS`, `TRACK_LABELS` and `EXAM_LABELS` now derive from the existing option arrays via one small `labelMap` helper instead of repeating the same strings a second time; values are identical.
12. src/components/council/FilesPanel.tsx — Ponytail: the two near-identical progress-bar blocks (per-file and overall) were merged into one `UploadProgress` component with the same roles, labels, values and captions.
13. src/components/council/FilesPanel.tsx — Ponytail: the repeated “reset a row to queued” object was extracted to `asQueued` and reused by unskip, retry-failed and retry-one-row, resetting exactly the same fields as before.
14. src/components/council/FilesPanel.tsx — Ponytail: duplicated `Array.from(dataTransfer.files ?? [])` try/catch fallbacks in `collectDroppedFiles` were merged into one `filesFromDataTransfer` helper with the same fail-soft behaviour.

## Deliberately left alone

- All logic, state, refs, effects and callbacks: upload concurrency (3), PDF header sniffing, `validatePdf`, `buildUploadMeta`, duplicate detection (local, batch and server), drop-folder collection limits, pagination and facet-total inference are untouched, because they are the behaviour contract and the trust-boundary validation.
- Every export, prop, `id`, `name`, `htmlFor`, `aria-*` attribute, role and form field, including the defensive optional `listCourseFacets` lookup: removing or “simplifying” any of these could change focus order, screen-reader output or the optional API shape, and `isPdfFileForFolder` intentionally differs from `validatePdf` (folder filter vs upload validation).
- Button labels and error strings word-for-word (`Upload documents`, `Retry failed`, `Clear finished`, `Delete`, all `validatePdf`/`buildUploadMeta` messages, batch errors, toasts): other code and tests may match on them, and the run only permits pure case or punctuation changes.
- Colour classes (`primary`, `secondary`, `destructive`, `muted`, `border`): they already use the fixed owner palette through design tokens, with no gradients, glows or off-palette accents present to remove.
- 16px input text (`text-base`), `h-11`/`min-h-11` targets, `min-w-0` on flex/grid children, safe-area `pb-[max(…)]` values, the contained `min-w-[760px]` table scroller and the mobile `max-w-[45%]` kind chip: these are functional mobile rules (iOS zoom prevention, touch size, no page overflow), not spacing slop.
- The `animate-pulse` skeleton rows: they render only while loading, have fixed heights to avoid layout shift, and already carry `motion-reduce:animate-none`.
- The `AlertDialogContent` positioning classes and the three separate “Try again” error boxes: the former is Radix mobile-sheet positioning that is easy to break with a class “cleanup”, and the latter differ in heading and padding, so extraction would risk aria or copy drift for little gain.
- Multi-sentence help paragraphs keep their periods: the copy pass removes trailing periods from labels, buttons and captions, not from full-sentence paragraphs.

## Risks for the integrator

- Visual-only shifts to re-check at 360px: the 8px label gap (was 6px), 4px value gaps (was 2px), wider chips (`px-3`, `rounded-md`) and the smaller dropzone icon; the status/duplicate badge row wraps, so a long status plus “Possible duplicate” should wrap rather than overflow, but confirm on a real device.
- The two punctuation removals are the only text changes: if an end-to-end test matches the exact strings `We couldn’t load documents.` or `… documents.` it will need updating; substring matches are unaffected.
- `labelMap` is a new generic helper: label values were copied from the existing option arrays unchanged, but run the unit tests that assert kind, track and exam-session labels to confirm.
- `UploadProgress` preserves `role="progressbar"`, `aria-label`, `aria-valuenow` and `aria-valuetext` for both bars; verify progressbar queries in tests still resolve, especially the overall bar’s `aria-valuetext` template, which was kept verbatim.
- `asQueued` spreads the full row into the existing `Partial` patch in the unskip path; confirm retry and unskip tests still pass, since the patch now also carries unchanged fields such as `id` and `file`.
- UNVERIFIED in this headless batch: no build, typecheck, test run, axe check or screenshots were run here. Before shipping, run the project build and tests, an axe pass, and screenshots at 360px in both themes, and confirm the table still scrolls inside its container with no page-level horizontal overflow.

Method: Unslop by Damir Sokolovsky (@heydamir), CC BY 4.0.
