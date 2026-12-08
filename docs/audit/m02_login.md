# m02_login — Sign-in page mobile audit (src/pages/Login.tsx)

Scope: student/council sign-in on phones at 320 / 360 / 412 px wide, portrait
and landscape, iPhone notch + dynamic toolbar, low-end CPU, one-hand use.
I am a headless batch editor: I cannot run a browser or a device here, so
anything that needs a live render is marked UNVERIFIED below and must be
re-measured by the QA owner. The prior live-demo measurement in the task
STATUS block (/login: no overflow, no small targets) is the baseline this
change builds on; it was not re-run for this edit.

## Measured / verified by inspection

1. Field order and tab order — KEPT, deliberately. DOM/tab order stays
   Email → Password or access code → Full name → Sign in. The email+secret
   pair stays adjacent because that is the shape every password manager
   fills (username + current password); the optional-for-council Full name
   field stays last so a council member signs in with two fields and never
   has to tab through a blank field, and a student still reaches it before
   the submit button. Visual order, DOM order and tab order are identical;
   no tabindex tricks were introduced.
2. Keyboard types — email: `type=email` + `inputMode=email` +
   `autoComplete=email` (email keyboard, one-tap @/.com). Secret:
   `type=password` (password keyboard, managers attach) +
   `autoComplete=current-password`. Full name: `type=text` +
   `inputMode=text` + `autoComplete=name`. All three inputs are `text-base`
   (16px), so iOS Safari does not auto-zoom on focus.
3. Enter-key flow — added `enterKeyHint`: email `next`, secret `next`,
   full name `go`. On a phone the submit button sits below the keyboard
   fold once the last field is focused; the `go` key on the final field is
   the one-thumb submit path, and `next` moves a student through the three
   required fields instead of dumping them on a premature generic error.
4. Password-manager friendliness — `autoComplete=current-password` on a
   real `type=password` input triggers Chrome/Safari credential fill;
   the input `name` was changed from the non-standard `secret` to
   `password`, which is the name manager heuristics match on (the React
   state and the `signIn({ secret })` service call are unchanged). Email
   keeps `autoComplete=email`, Full name keeps `autoComplete=name`, so the
   three autofill buckets stay distinct. Students will not have a saved
   credential to fill (the code is shared), which is the product design,
   not a defect.
5. Show/hide secret — unchanged behaviour, verified: `type=button` (never
   submits), `aria-pressed` + `aria-controls` + dynamic
   "Show/Hide password or access code" label, 44×44px target
   (`h-11 w-11 min-h-11 min-w-11`) sitting inside the 48px
   (`h-12`) input, and the input reserves `pe-14` so typed text never runs
   under the eye button. The secret input is `dir=ltr` so codes/passwords
   never flip bidi order for Arabic-keyboard users.
6. Student vs council explanation — the intro now states the rule as a
   checklist before any field: "Students: enter your full name, email and
   the access code from the council. Council: use your email and password,
   and leave Full name empty." The per-field hint under Full name and the
   footer note both repeat it. This matters because the server returns one
   generic 401 for every failure (contract v2), so a student who skips the
   name field would otherwise get no clue what was wrong.
7. Error placement vs the keyboard — the server-error alert renders above
   the form (never under the keyboard), is `role=alert`, receives focus
   after a failed submit, and now has `scroll-mt-6` + `min-w-0` +
   `break-words` so a long message wraps inside the card at 320px instead
   of widening it. Field errors stay directly under their field (the
   convention screen readers expect via `aria-describedby`) and now carry
   `aria-live=polite`; on submit, focus moves to the first invalid field,
   which scrolls that field — and its error — above the keyboard.
8. 320px layout, by arithmetic — verified by inspection, UNVERIFIED on a
   device (see below). Page padding 16px/side + card padding now 16px/side
   under `sm` (was 20px) leaves a 256px content column at 320px; every
   wrapper is `w-full max-w-full min-w-0`, long words `break-words`, the
   card is `overflow-hidden`, and the page is `overflow-x-clip`. There is
   no nowrap row, fixed width, table or inner horizontal scroller anywhere
   on this page to reproduce the Library/Council overflow in the STATUS
   block. The secret placeholder will visually truncate at 320px
   (256 − 44 icon pad − 56 toggle pad ≈ 156px of text room); the label
   above it carries the meaning, so nothing is lost.
9. Touch targets — inputs and submit are 48px (`h-12`), the visibility
   toggle and Privacy link are 44px (`h-11`), all with
   `touch-manipulation` (no double-tap-zoom delay). No hover-only control
   exists on this page; the eye toggle is a real button. Spacing between
   fields is 16px (`space-y-4`, was 20px) under `sm`, which also pulls the
   submit button up so it is reachable sooner in landscape.
10. Readability — labels, intro, hints, field errors, the footer note and
    the Privacy link were raised from 14px (`text-sm`) to 16px
    (`text-base` / `leading-6`); inputs were already 16px. No raw
    hex/hsl was introduced; all colour still comes from the existing
    tokens (`bg-card` via `.surface-raised`, `bg-primary`, `text-destructive`,
    `border-border`, `bg-input`). The Full name input now has `dir=auto`,
    `autoCapitalize=words` and `spellCheck=false`, so Arabic and French
    names enter right-to-left and are not red-squiggle/autocorrected;
    icon and padding classes use logical properties (`start-4`, `ps-11`,
    `pe-14`, `end-1`, `me-2`, `text-start`) so the layout mirrors correctly
    if the page direction ever flips.
11. Height / safe areas / no double scroll — the page is a single
    `min-h-[100dvh]` column (not `100vh`, so the iPhone dynamic toolbar
    cannot clip the submit), the container pads with
    `env(safe-area-inset-*)` on all four sides (notch + landscape), and
    there is exactly one scroll region: the page itself. The card growing
    taller than a landscape viewport scrolls the page, which is correct.
12. Feel / performance — the three decorative orbs are `filter: blur(90px)`
    520/420/360px animated layers from `index.css`; on a low-end Android
    they are now `hidden sm:block`, so phones under 640px paint only the
    cheap mesh/grid gradients. The card entrance is gated behind
    `motion-safe:` (and the spinners keep `motion-reduce:animate-none`),
    so `prefers-reduced-motion` users get no transform animation at all.
    No nested scroll trap, no heavy shadow added.
13. Contract check — nothing exported changed: default export `Login`
    (itself, not Library), same route `/login`, same `signIn({ email,
    secret, full_name? })` call, same role-based redirect and validated
    `next` handling, same labels/placeholders/button text, same
    `role=alert` generic-error behaviour. No feature, field or behaviour
    was removed.

## Defects fixed (all in src/pages/Login.tsx)

1. Missing `enterKeyHint` on every field — mobile keyboards offered no
   next/go path and the submit sat hidden below the keyboard; added
   `next` / `next` / `go` matching the field order.
2. Full name had no keyboard declaration — added `inputMode=text`,
   `autoCapitalize=words`, `spellCheck=false` and `dir=auto` (Arabic/French
   names, no autocorrect mangling). Email/secret gained `dir=ltr` so
   Latin codes typed on an Arabic keyboard do not flip.
3. Secret input was named `secret` — renamed to the standard `password`
   so password-manager heuristics recognise the field.
4. Student-vs-council rule was split across a vague intro, a hint under
   the last field and a footer line — replaced the intro with an explicit
   two-line checklist above the form.
5. 14px body text at phone widths (intro, hints, errors, footer, link) —
   raised to 16px/`leading-6`; labels too; eyebrow overridden to `text-sm`.
6. Possible horizontal blow-out at 320px from long error/hint text — added
   `min-w-0 max-w-full` down the tree, `break-words`, `scroll-mt-6` on the
   alert, and trimmed mobile card padding `p-5 → p-4` and field spacing
   `space-y-5 → space-y-4` to buy back width/height.
7. Expensive blurred orbs animated full-time on phones — hidden below
   `sm`, and the card entrance is now `motion-safe:` only.
8. Physical `pl/pr/left/right/mr` classes — replaced with logical
   `ps/pe/start/end/me` + `text-start` for RTL correctness.

## UNVERIFIED — must be re-measured on a device/browser by the QA owner

1. UNVERIFIED: no horizontal overflow at 320 / 360 / 412 in portrait and
   landscape, iOS Safari and Android Chrome — re-run the STATUS scrollWidth
   script on `/login` after this change; the arithmetic in item 8 is not a
   measurement.
2. UNVERIFIED: focused-field visibility with the keyboard open (email,
   secret, full name) at 320×568 and landscape heights, and that the
   field error appears above the keyboard after a failed submit.
3. UNVERIFIED: real password-manager fill (Chrome Android, iOS Safari,
   1Password) for a saved council password into the renamed field, and
   that toggling Show does not clear an autofilled value.
4. UNVERIFIED: tap accuracy of the 44px eye toggle and Privacy link with a
   thumb, and that the fixed cookie banner (see handoff) does not cover
   the submit button on a 360×740 login screen.

## Handoffs — files another owner must change

1. `index.html` (App-shell owner) — confirm the viewport meta includes
   `viewport-fit=cover`; without it `env(safe-area-inset-*)` is always 0
   and the notch padding in Login is dead code on iPhone.
2. `src/index.css` (design-system owner) — (a) add an
   `:-webkit-autofill` rule: Chrome's autofill paints a pale background
   over the tokenised `bg-input` on the email/password fields, which can
   break text contrast here; (b) the `.eyebrow` 12px size is overridden
   locally in Login, consider raising the token; (c) consider reducing
   the 90px orb blur for small screens instead of hiding the orbs, if the
   atmosphere must stay on phones.
3. `src/components/CookieBanner.tsx` (tracker owner, w05) — per the STATUS
   block the banner is 378px tall on a 360×740 screen, which on `/login`
   covers the lower fields and the submit button until dismissed. It
   needs a compact mobile form (max-height with internal scroll or a
   single-line bar); Login cannot fix an overlay it does not own.
4. `src/App.tsx` / `initTracker` owner — confirm page-view tracking on
   `/login` does not log the typed email/secret into any event `detail`;
   Login only ever sends them to `signIn`.
