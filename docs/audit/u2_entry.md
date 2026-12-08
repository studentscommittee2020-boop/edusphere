# u2_entry audit — sign-in, terms, cookie banner, privacy

Unslop direction applied: calm, exact, trustworthy. World: exam papers, ink, a desk lamp at night. Quiet dark chrome, red reserved for the primary action and errors, icons in the muted text role. Ponytail trim: dead decorative markup and duplicated focus-ring strings removed inside the owned files; no logic, validation, routes, API shapes, ids, field names, aria attributes, or asserted copy changed.

## Changes

1. src/pages/Login.tsx — removed the dead background layer (bg-mesh, bg-grid, bg-orb-red/green/accent) and the redundant rule-glow strip; the CSS already renders those classes flat or hidden, so this is dead markup only.
2. src/pages/Login.tsx — removed duplicate/conflicting utilities on the page wrapper (`overflow-hidden` next to `overflow-x-clip`, `max-w-full` next to `max-w-md`).
3. src/pages/Login.tsx — entrance motion trimmed from slide + zoom over 300ms to a short fade and 8px rise over 200ms, still `motion-safe:` only.
4. src/pages/Login.tsx — heading weight 700 to 500 and dropped negative tracking at 30px; hierarchy now comes from size and colour.
5. src/pages/Login.tsx — controls aligned to the radius token scale: inputs, submit button, visibility toggle, security-check box and privacy link to rounded-sm (10px); error panel to rounded-lg (14px); flat logo tile to rounded-lg with a 24px mark, shadow removed.
6. src/pages/Login.tsx — field and footer icons unified to 18px, stroke 1.5, muted text colour (footer ShieldCheck was primary-coloured at 16px).
7. src/pages/Login.tsx — the repeated focus-visible string is now one FOCUS_VISIBLE_CLASS constant reused by the toggle, error panel, security-check box and privacy link.
8. src/pages/Terms.tsx — removed the dead bg-mesh/bg-grid background layer and rule-glow strip, and the duplicate max-w utilities on the wrapper.
9. src/pages/Terms.tsx — heading 700 to 500 without negative tracking; bold lead-ins in the rule list 600 to 500.
10. src/pages/Terms.tsx — rule-list icons decoloured from primary red to muted foreground at 18px/1.5, so red stays on the action and errors only; list rows to the 14px card radius.
11. src/pages/Terms.tsx — checkbox hint indent fixed from ps-2 to ps-11 (44px) so the hint text aligns with the checkbox label text instead of the box edge.
12. src/pages/Terms.tsx — buttons, links and panels aligned to the radius scale (controls 10px, panels 14px); logo tile flattened like Login.
13. src/pages/Terms.tsx — the four copies of the focus-visible string are now one FOCUS_VISIBLE_CLASS constant.
14. src/components/CookieBanner.tsx — heavy shadow (`shadow-lg shadow-black/40`) replaced with a small neutral shadow-sm; depth now comes from the border and surface step.
15. src/components/CookieBanner.tsx — icon tile decoloured from primary tint to muted surface/muted icon at 18px/1.5 and rounded-sm; card radius 16px to the 14px token; padding unified to p-4.
16. src/components/CookieBanner.tsx — generic `transition` replaced with named properties (`transition-colors` on buttons, `transition-transform` on the chevron), motion-reduce behaviour kept.
17. src/components/CookieBanner.tsx — heading and accept button weight 700/600 to 500.
18. src/pages/Privacy.tsx — page title extrabold (800) to 500 and section titles bold to 500; hierarchy from size (30/36px title, 18px sections) and colour.
19. src/pages/Privacy.tsx — every section icon tile decoloured from primary tint to muted surface/muted icon at 18px/1.5, cards to the 14px radius token, toggle radius to 10px.
20. src/pages/Privacy.tsx — back link decoloured from primary text to foreground (same pattern as the Login and Terms privacy links) and focus ring aligned to ring-ring.

## Deliberately left alone

- All behaviour: sign-in flow, Turnstile handling, safe-next-path validation in both files, terms acceptance and recovery effects, consent recording, storage keys, error messages, field names, ids, aria wiring. The two next-path resolvers look similar but enforce different allow-lists, and the session loaders in Login and Terms are identical markup; merging either pair needs a shared file outside this area's ownership, so both stay duplicated rather than risking a behaviour change.
- Button labels and placeholders exactly as they were ("Sign in", "I agree", "Try again", "OK, got it", "Read more", "Back to portal", field placeholders). Shorter or plainer wording would be nicer, but tests may query by visible text or placeholder; the integrator should confirm selectors before any copy change.
- Body, hint and error text stays at 16px/24px on phones. Shrinking captions toward 13px would fight the mobile-first rule and the iOS input-zoom guard in the global CSS.
- The eyebrow line keeps its text-sm override of the 12px eyebrow token for contrast of muted text on the raised surface.
- The student-versus-council guidance sentences on Login and the full legal text on Terms and Privacy stay verbatim; they carry functional distinctions and retention periods that other copy must not drift from.
- 48px inputs, 44px minimum targets, safe-area inline padding, min-w-0 on flex/grid children, and spinner motion-reduce handling were already correct and are untouched.
- The decorative utility classes themselves (bg-mesh, bg-orb-*, rule-glow) remain in index.css because files outside this area may still reference them; only this area's dead usage was removed.

## Risks for the integrator

- UNVERIFIED: this was a headless batch run with no command execution, so no build, typecheck, test, screenshot or axe output exists for these files. Run the app build and typecheck, the login/terms/cookie end-to-end flows, and visual checks at 360px (plus a desktop width) before shipping.
- Headings now request weight 500 in the display face (Syne). Confirm the font request in index.html actually loads a 500 weight; if it only loads 700, browsers will synthesise or fall back and the headings will look heavier than intended.
- rounded-sm/md/lg map through the provided Tailwind config (--radius 0.875rem, so sm is 10px, md 12px, lg 14px). If the config token changes, control corners move with it — that is intended, but re-check the nested-radius look after any token change.
- Icon size/stroke unification (18px, 1.5) is visual only, but do a quick pass at 360px to confirm the field icons still sit clear of typed text with the existing ps-11/pe-14 input padding.
- If any test asserts on the removed background divs, the zoom entrance, or exact class strings, it will fail on markup rather than behaviour; search the test suite for bg-mesh, bg-orb, rule-glow and zoom-in before merging.
