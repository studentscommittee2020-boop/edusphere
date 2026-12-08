# u3_library audit

Direction (preset): calm, exact, trustworthy. Quiet chrome in the fixed dark/red/green palette, richness in the document card, one red selection accent, no gradients or glows, mobile-first at 360 px.

Skipped in this headless batch: build, typecheck, tests, axe and screenshots were not run because no command execution is available here. Everything below is class, punctuation or internal-helper changes only.

## Changes

1. src/components/library/DocumentCard.tsx — meta badges now use the small control radius (`rounded`, px-2) and `gap-2` instead of full pills at px-2.5/gap-1.5, so spacing sits on the 4px grid.
2. src/components/library/DocumentCard.tsx — kind icon tile and chevron now use muted surface/text roles instead of a repeated red tint, and the exam badge no longer carries a red tint on every card.
3. src/components/library/DocumentCard.tsx — title and the View document text use `font-medium` instead of `font-semibold`, with hierarchy from colour and size.
4. src/pages/Library.tsx — removed the unused `documentsHeadingRef` declaration and `ref` prop (the heading was never read through the ref; focus uses `getElementById`), with no rendered change.
5. src/pages/Library.tsx — page, section, empty-state, error and session headings use `font-medium` instead of bold/semibold, and the year group label drops `uppercase tracking-wide` for sentence case.
6. src/pages/Library.tsx — section tabs use `rounded-lg` instead of a full pill and the tab count is plain tabular text instead of a pill badge, with the sr-only count text unchanged.
7. src/pages/Library.tsx — empty-state icon tiles use the muted surface/text roles and `rounded-lg` instead of red-tinted circles, and skeleton badge placeholders use the badge radius.
8. src/pages/Library.tsx — header icon uses `text-muted-foreground` instead of `text-primary`, and the header subhead trailing period was removed (punctuation only).
9. src/components/library/LibraryFilters.tsx — ChipGroup uses `rounded-lg` plus `motion-reduce:transition-none`, its label uses `font-medium`, and the level group headings drop `uppercase tracking-wide`.
10. src/components/library/LibraryFilters.tsx — labels, picker headings, option titles, breadcrumb, Back and retry controls use `font-medium` instead of `font-semibold`, and breadcrumb text uses `text-foreground` instead of red primary text.
11. src/components/library/LibraryFilters.tsx — level and track chevrons use `text-muted-foreground`, and the course count and the legacy active-filter count are plain tabular text instead of pill badges, with their aria-label/sr-only text unchanged.
12. src/components/library/LibraryFilters.tsx — option buttons move from `py-2.5` to `py-2`, search hints move from `sm:mt-1.5` to `sm:mt-2`, and both search hints lose their trailing period (punctuation only).
13. src/components/library/LibraryFilters.tsx — one module-level `handleSortSelect(event, onSortChange)` replaces the two identical local sort handlers, and all four sort selects call it with the same invalid-value fallback to `newest`.

## Deliberately left alone

1. All exports, prop names and types, routes, element ids, aria roles and labels, form field names, URL and storage keys, API calls and page sizes were kept, because other files and tests depend on them and the run allows no behaviour change.
2. Button labels, sort option labels, placeholders, empty-state titles, error titles and error messages were kept word for word, apart from the three trailing-period removals noted above, because tests may match them by text.
3. The greeting heading (`Hello, <name>`) was kept despite the unslop greeting-headline sign, because it carries the signed-in student name that other code or tests may assert, and changing it would go beyond a punctuation change.
4. The legacy chip-filter mode, its mobile portal and focus trap, and the backwards-compatible prop aliases (`semester`, `exam_type`, `course`) were kept in full, because existing callers use them.
5. Exported label maps such as `KIND_GROUP_LABELS` were kept even where unused inside these files, because other files may import them.
6. The small duplicated `pluralize` and `focusElementById` helpers were kept once per file instead of being shared across the module boundary, because importing them from the filters module into the page would change the module surface that test mocks may stub.
7. The duplicated search-field markup between browse and legacy modes was kept, because the two modes differ in placeholder, hint text and refs, and extracting it would risk focus behaviour for little gain.
8. The `animate-pulse` skeletons were kept, because they mark transient loading rather than decorating static content, already carry `motion-reduce:animate-none`, and are covered by the global reduced-motion rules in the shell CSS.
9. Functional layout values were kept as found: the sticky `61px` offset and safe-area paddings, the `60dvh` and `85dvh` panel limits, the `minmax(0,1fr)` grid columns, and the mobile sheet drag handle, because these are layout mechanics, not spacing slop.
10. The red fill on the selected tab and selected chips was kept as the single selection accent from the fixed palette, and every `focus-visible` ring, 44px touch target, `min-w-0` guard and safe-area padding was preserved unchanged.
11. Icon sizes in tiles and fields (`size-5`, `size-7`) and the hover chevron nudge were kept, because they are display and field sizes rather than inline row icons, and the nudge is 2px with reduced-motion handling already present.

## Risks for the integrator

1. UNVERIFIED: no build, typecheck, unit or end-to-end test, axe run, screenshot pass or reduced-motion emulation was run in this batch, so run the project build and tests and check 360px light/dark layouts before shipping.
2. The weight, radius and colour-role class changes could break snapshot tests or tests that assert on `font-semibold`, `font-bold`, `rounded-full` or `text-primary` classes; search the test suites for those strings before merging.
3. The three punctuation-only period removals (library header subhead and both search hints) could break exact-text matches that include the trailing period, even though wording is otherwise unchanged.
4. Headings now request weight 500 in the display face; if the loaded display font only ships heavier weights, browsers may synthesise or substitute, so confirm the rendered heading weight in the visual check.
5. Quieting the red icon tiles, chevrons and exam badge reduces the red presence on document cards; this is a visual preference risk only, with no functional impact.
6. `handleSortSelect` is internal and unexported, and `documentsHeadingRef` was confirmed unread by reading the file (focus uses element ids), so both trims are low risk, but either would surface immediately in a typecheck.
