# u1_shell audit

Direction: calm, exact, trustworthy. Exam paper, ink, desk lamp at night. Quiet chrome, red primary and green secondary only, `Ref` stamp detail untouched outside this shell.

## Changed

1. `src/index.css` — Removed the blue/info tokens and all atmosphere tokens; surfaces, red and green ramps, semantic roles and layout tokens stay.
2. `src/index.css` — Collapsed three easing curves and the spring curve to one ease-out curve, with legacy variable names kept as aliases to the same value.
3. `src/index.css` — Removed the global background/colour transition on `html`, `body` and surface classes.
4. `src/index.css` — Removed the global tight tracking on headings.
5. `src/index.css` — Toasts: removed backdrop blur and coloured glow shadows, kept semantic red/green hairline borders on a solid surface.
6. `src/index.css` — `.surface-interactive`: removed hover lift, red edge and coloured shadow; hover is now a surface step, active is the next step, transitions name background and border only.
7. `src/index.css` — `.rule-glow` is now a solid hairline instead of a red gradient rule.
8. `src/index.css` — `.eyebrow` is sentence case medium text instead of uppercase wide-tracked labels.
9. `src/index.css` — Gradient-text and gradient-background classes kept as selectors but rendered as solid colours.
10. `src/index.css` — `.bg-mesh`, `.bg-mesh-intense`, `.bg-grid` and `.bg-dots` flattened to transparent; orb classes hidden and their drift keyframes deleted.
11. `src/index.css` — `.card-glow` and `.card-glow-green` hover now use a neutral strong hairline ring and name the animated property instead of `all`.
12. `src/index.css` — `.glass` is a solid surface with a hairline; backdrop blur removed at every width.
13. `src/index.css` — `.skeleton` is a static surface block; the looping shimmer keyframes were deleted from this file.
14. `src/index.css` — `rise` entrance reduced from 12px to 8px travel, still disabled under `prefers-reduced-motion`.
15. `src/components/Sidebar.tsx` — All lucide icons unified to 20px; nav, brand, sign-out and drawer icons were mixed 20/24px.
16. `src/components/Sidebar.tsx` — Weights lowered: brand wordmark, display name and avatar initials from bold/semibold to medium.
17. `src/components/Sidebar.tsx` — Role pill replaced with quiet muted text; the words Student, Council and Owner are unchanged.
18. `src/components/Sidebar.tsx` — Removed the drawer shadow; depth now comes from the border and surface.
19. `src/components/Layout.tsx` — Removed the drop shadow from the skip link focus state.
20. `index.html` — Removed the duplicate dark `theme-color` meta.
21. `index.html` — Font request trimmed: dropped Syne 400/800, DM Sans 300 and the DM Sans italic axis; weights 400–700 needed by existing markup stay.
22. `src/pages/NotFound.tsx` — 404 numeral reduced from 7xl extrabold red at 20% to 5xl medium muted with tabular figures.
23. `src/pages/NotFound.tsx` — Heading and buttons lowered to medium weight; button padding unified to 16px sides; icons unified to 20px; primary hover is a colour change instead of opacity.

## Deliberately left alone

1. `src/components/Sidebar.tsx` — Focus trap, Escape handling, scroll lock, focus return, sign-out guard and route-change close are behaviour and accessibility logic; untouched.
2. `src/components/Sidebar.tsx` — All labels (Library, Council, Sign out), the brand `aria-label`, drawer `role="dialog"`, `aria-modal`, ids and aria-expanded/controls are unchanged.
3. `src/components/Sidebar.tsx` — 48px row and button heights kept over the token 44px minimum; they are the mobile touch targets on a 360px-first portal.
4. `src/components/Sidebar.tsx` — Solid red brand tile with the graduation cap kept: it is a flat glyph, not a gradient or sparkle tile.
5. `src/components/Layout.tsx` — `scroll-mt` of 61px kept: it exactly matches the mobile header height (48px button plus 8px top and bottom padding plus border), so it is alignment, not an arbitrary value.
6. `src/index.css` — 16px input font-size and the phone-scoped `!important` kept: prevents iOS auto-zoom and is load-bearing against utility classes.
7. `src/index.css` — `overflow-x: clip` safety net, sticky-header assumption, focus-visible ring, forced-colors rule and reduced-motion block kept.
8. `src/index.css` — `.mask-fade-b` kept as-is: it is a functional alpha mask, not a colour gradient.
9. `src/index.css` — Legacy class selectors (`.text-gradient-*`, `.bg-gradient-*`, `.bg-mesh*`, `.bg-orb-*`, `.card-glow*`, `.glass`) kept as solid or no-op rules so markup in files outside this area still renders one flat surface instead of an undefined class.
10. `index.html` — Font families, forced-dark inline script, viewport-fit and noscript copy unchanged; periods stay in the two-sentence noscript paragraph, which is body copy, not a label.
11. `src/pages/NotFound.tsx` — Routes, `window.history.back()`, safe-area padding and button labels (Go to library, Go back) unchanged.

## Risks for the integrator

1. UNVERIFIED: no build, typecheck, test run, axe check or screenshot was possible in this headless batch. Run `npm run build`, `tsc --noEmit`, the test suites, and screenshots at 360px and desktop in light forced theme before merge.
2. Search the whole repo for `var(--blue-500)`, `var(--info)` and `var(--atmosphere-*)` before merging; those tokens were removed in `src/index.css` and any other file referencing them will now get an invalid declaration.
3. Search for usages of `.bg-orb-*`, `.bg-mesh*`, `.bg-grid`, `.bg-dots`, `.text-gradient-*` and `.bg-gradient-*` outside this area; they now render flat or hidden by design, and any layout that relied on the orb glow for separation needs a surface-step alternative.
4. The font URL no longer loads DM Sans italic or weight 300, or Syne 400/800; check other pages for italic emphasis or 300/800 classes that will now synthesise or clamp.
5. `.skeleton` no longer animates; confirm loading states elsewhere still read clearly as placeholders without the shimmer.
6. The role pill is now plain text; if any visual or snapshot test asserts on pill classes, update the expectation while keeping the role words themselves.
7. Legacy easing variable names now resolve to the single ease-out curve; any element that depended on the spring overshoot will move differently, intentionally.
