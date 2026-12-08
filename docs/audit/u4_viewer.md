# u4_viewer audit

Direction: view-only exam library viewer and canvas, calm, exact, trustworthy. World: exam papers, ink, a desk lamp at night. Moments: the document card and viewer chrome with the stamped `Ref` code, kept quiet so the paper carries the screen. Signature: the small `Ref ABCD2345` stamp, now set the same mono way in both footers. No behaviour change: exports, props, routes, tracking, guards, error strings, aria roles and labels that tests may match are unchanged except where noted.

## Changed

1. src/components/WatermarkedPdf.tsx — exported the existing `FOCUS_VISIBLE_CLASS` and `normalizeViewCode` helpers (additive) so the page can reuse them.
2. src/pages/DocumentViewer.tsx — deleted the local copies of `FOCUS_VISIBLE_CLASS` and `normalizeViewCode` and imported them from WatermarkedPdf (ponytail: one copy of each duplicated helper, identical logic).
3. src/pages/DocumentViewer.tsx — removed the redundant `startsWith('terms_required')` check in `isTermsRequiredFailure`, already subsumed by the following `includes` check (ponytail, same result).
4. src/pages/DocumentViewer.tsx — title `font-bold` to `font-medium`, `mt-1` to `mt-2` (4px grid), and dropped redundant `break-words` now covered by `[overflow-wrap:anywhere]`.
5. src/pages/DocumentViewer.tsx — document-kind badge from a `rounded-full` pill with `font-semibold` to a quiet `rounded-md` label with `font-medium`.
6. src/pages/DocumentViewer.tsx — error heading `font-semibold` to `font-medium` so hierarchy comes from size and colour, not weight.
7. src/pages/DocumentViewer.tsx — `ShieldCheck` colour `text-secondary` to `text-muted-foreground` so the icon takes its text role colour instead of its own accent, and the loading spinner `text-primary` to `text-muted-foreground` to quieten the chrome.
8. src/pages/DocumentViewer.tsx + src/components/WatermarkedPdf.tsx — every lucide icon now one size (`h-[18px] w-[18px]`) and one stroke (`strokeWidth={1.5}`), replacing the mixed 16/20/24/32px sizes; added the missing `aria-hidden` to the page placeholder spinner in WatermarkedPdf.
9. src/pages/DocumentViewer.tsx + src/components/WatermarkedPdf.tsx — `Loading document...` to `Loading document` in the heading fallback, toolbar status and both loading states (pure punctuation change, no trailing period or ellipsis on labels).
10. src/pages/DocumentViewer.tsx + src/components/WatermarkedPdf.tsx — bare `transition` replaced with `transition-colors` on all links and buttons, so only colour properties animate on hover.
11. src/pages/DocumentViewer.tsx — footer reference set as quiet mono meta (`font-mono text-xs leading-4`) instead of `text-sm`.
12. src/components/WatermarkedPdf.tsx — removed the one-use `isLoading` alias and used `isLoadingDocument` directly in `aria-busy` (ponytail).
13. src/components/WatermarkedPdf.tsx — current page number `font-semibold` to `font-medium`.
14. src/components/WatermarkedPdf.tsx — removed `animate-pulse` (and its now-dead `motion-reduce` class) from the render progress bar; the static primary bar and `role="progressbar"` stay.
15. src/components/WatermarkedPdf.tsx — toolbar and footer `py-1.5` (6px, off the 4px grid) to `py-2`.
16. src/components/WatermarkedPdf.tsx — page sheet `shadow-md` to `shadow-sm` for quieter depth; the hairline `ring-1` stays.
17. src/components/WatermarkedPdf.tsx — footer `Ref` line aligned with the page footer: mono `text-xs leading-4`, and dropped redundant `break-words` beside `[overflow-wrap:anywhere]`.

## Deliberately left alone

- All logic and security behaviour: two-step grant loading, terms redirect, viewer guards, print blocking, context-menu and drag prevention, open/close tracking, pdf.js loading, render debounce and bitmap caps, pinch and double-tap zoom, IntersectionObservers, bitmap eviction. Any refactor there risked behaviour change for no user benefit.
- Every user-facing error string, including its trailing periods. These are full sentences in paragraphs (allowed to keep periods) and other code or tests may assert the exact wording.
- The internal period in the zoom reset aria-label (`Reset zoom to fit width. Current zoom 100%`). It separates two phrases for screen readers and is not a trailing period; the substring tests may match is unchanged.
- Button labels (`Try again`, `Back to library`, `Back to council`, `Previous page`, `Next page`, `Zoom in`, `Zoom out`) and all aria roles, test-visible attributes and form-free structure. Only punctuation changed anywhere, per the contract.
- 16px (`text-base`) text on controls and buttons and the 44px touch targets. On 360px phones this prevents iOS input zoom and meets the touch-target floor, which overrides the smaller generic type sizes.
- The project radius system (`rounded-lg` controls, `rounded-xl` cards, `rounded` paper sheets) from the shared `--radius` token. It is the established system, so values were kept rather than swapped.
- Canvas watermark weight and colour (600 Arial, gray, 0.14 alpha) and the CSS overlay watermark (`font-semibold`, neutral greys on the white page). These are the security trace layer, not interface type or chrome; lightening them would weaken the stamp that deters sharing.
- `bg-white` paper and `text-neutral-400` placeholder glyphs on it. Page content must stay white and legible inside the dark theme.
- `animate-spin` loaders with `motion-reduce:animate-none`. Ingeterminate loading is functional motion, and the global reduced-motion rules still apply.
- Title `leading-snug`. Long Arabic and French document titles need the line height; tight Latin display leading would clip Arabic marks.
- The `-ms-2` on the back link. It intentionally aligns the back icon with the title start edge, a deliberate optical alignment on the 4px grid, not a stray nudge.
- Repeated pinch-frame cancellation blocks in WatermarkedPdf. They sit in different lifecycle moments (pinch end, last pointer up, unmount); extracting a helper in a no-behaviour batch was judged riskier than the few lines saved.
- The `h-[calc(100dvh-3.5rem)]` viewer height and safe-area padding. Functional viewport maths for the app shell, untouched.

## Risks for the integrator

- Additive exports: `FOCUS_VISIBLE_CLASS` and `normalizeViewCode` are now exported from src/components/WatermarkedPdf.tsx and imported by DocumentViewer. No existing export was renamed or removed, but check any barrel file or export-snapshot test on the integration branch.
- Icon glyphs are smaller than before in the error and loading states (18px instead of 32px). Layout boxes are unchanged, but a 360px visual check should confirm the error and loading screens still read clearly.
- The render progress bar no longer pulses. It remains visible as a static bar with `aria-busy` on the container; confirm on a slow device that the state is still obvious.
- `Loading document` lost its ellipsis. Substring or regex text matches still pass; an exact-string assertion on `Loading document...` would need updating.
- The `Ref` footer is now 12px mono. Long codes still wrap via `[overflow-wrap:anywhere]`; visual-check a long reference at 360px.
- UNVERIFIED: no build, typecheck, axe run or screenshots were executed in this headless batch. Integrator should run `npm run build`, `tsc --noEmit`, an axe check on the viewer (including the toolbar and scroll region), and 360px light/dark screenshots with reduced-motion emulation before shipping.
