# Audit — b09 Activity feed, student activity drawer, Alerts panel

Scope owned: `src/components/council/ActivityPanel.tsx`,
`src/components/council/StudentActivityDrawer.tsx`,
`src/components/council/AlertsPanel.tsx`, this file.
Contract checked: v3.1 points 3–5, v3.4 (client services used by these
panels), v3.7 (Activity panel, drawer, Alerts panel), v3.9 (council sees
every tab). STATUS block checked: typecheck was clean before this pass;
the one failing test is in `src/test/examFilename.test.ts` (not owned
here — see item 22). The batch is headless: no command was run in this
pass, so compile/test claims for the edited files are UNVERIFIED and
must be re-checked with `tsc -b --force` and the vitest suite by the
integrator.

## Verified against the contract

1. ActivityPanel — event-type select, severity select ("All / Notable+ /
   Suspicious" mapped to `severity_min` 1/2), search box, and
   "Last 24 h / 7 days / 30 days / All" range all build an
   `ActivityQuery` and call `listActivity`; Refresh reloads; "Load
   older" paginates with `before_id` on the last loaded id, page size
   100. Severity colours: 0 neutral, 1 green-tinted outline, 2 red —
   matches the palette rule (no amber/yellow anywhere in these files).
2. ActivityPanel — rows show event badge, relative + absolute time,
   student name/email or role, document title or path, device chips and
   `detail` as small key/values; clicking a row with `user_id` opens
   the drawer, and the inner name button is the keyboard path to the
   same action. Empty state ("No activity found" + Clear filters),
   full error state, stale-data error banner, older-page error with
   retry, first-load skeletons and a "N events shown" live count all
   present.
3. StudentActivityDrawer — props exactly
   `{ userId, name, email, onClose }`; right-side sheet, full-screen on
   phones (`w-full max-w-xl`), safe-area top/bottom padding, focus
   trap on Tab/Shift+Tab, Escape closes, body scroll locked while open
   and restored on close, focus returned to the opener, initial focus
   on the close button (44px target, labelled).
4. StudentActivityDrawer — Summary (logins, devices, documents viewed,
   violations, last seen), Devices from `listUserDevices` (phone/tablet/
   desktop/bot phrase, first/last seen, IP, country, login count,
   screen, language, timezone), Timeline from
   `listActivity({ user_id })` grouped by day with filter chips
   All / Logins / Documents / Violations / Errors and "Load older".
   Devices and timeline load and fail independently, each with its own
   skeleton, error + retry, and empty state.
5. AlertsPanel — abuse flags from `getAbuseFlags(window)` with a
   24 h / 7 days select; every `AbuseFlagKind` is explained in plain
   English with the triggering number and window ("Signed in from 5
   different devices in 24 h"); severity 2 = red "Act now", severity 1 =
   green-tinted "Watch"; "Open activity" opens the drawer when
   `user_id` is set; "No alerts. Good." empty state present. Client
   errors from `getErrorSummary` render as cards on phones and a table
   on wider screens, with count/users/last-seen/path/browser+OS, its
   own loading/error/empty states.
6. v3.9 — none of the three panels branch on role, so a council member
   and the owner see the same Activity / Alerts / drawer UI; nothing
   here hides a tab or a section from council. Owner hiding is a data
   rule (see item 21), not a UI rule, and these files correctly contain
   no client-side owner filter.
7. No `any`, no TODOs, no `dangerouslySetInnerHTML`; all server strings
   (names, emails, paths, error messages, detail values) render as
   React text, so there is no XSS path through these panels. All
   touch targets are ≥ 44px, every input/select has a visible label,
   filter chips use `aria-pressed`, the drawer is a labelled
   `role="dialog"` with `aria-modal`, and long names/emails/paths/IPs
   wrap (`break-words`/`break-all` + `min-w-0`) instead of overflowing
   a 360px screen.

## Defects found and fixed

8. `ActivityPanel.tsx` — "Load older" appeared after any non-empty
   first page (`hasMore = data.length > 0`), offering a page that does
   not exist; now `hasMore` is true only when a full page (100) came
   back, and a page that adds no new ids also ends pagination instead
   of looping on the same button.
9. `ActivityPanel.tsx` — search fired a query on every keystroke; the
   query now uses a 300 ms debounced value (cleared immediately on
   "Clear filters"), and the existing request-id guard still discards
   stale responses, so fast typing on a phone makes one request
   instead of one per character.
10. `ActivityPanel.tsx` / `StudentActivityDrawer.tsx` — rows re-rendered
    on every parent render and rendered eagerly off-screen; rows are
    now `React.memo` (with a stable `handleSelect` callback) and carry
    `[content-visibility:auto]`, and `detail` rendering is capped at 8
    entries per row, so paging toward 500 rows stays usable on a phone.
11. `ActivityPanel.tsx` / `StudentActivityDrawer.tsx` — device chips
    omitted city and timezone even though `DeviceInfo` carries both;
    both are now shown (wrapped and capped) so "many countries" and
    roaming investigations are answerable from the feed, and the
    absolute-time tooltip names the event's own timezone.
12. `StudentActivityDrawer.tsx` — initial timeline load reused the
    service default and set "has more" on any non-empty result, so
    "Load older" showed for students with a handful of events; it now
    requests `limit: PAGE_SIZE` explicitly and derives has-more from a
    full page, same as the Activity feed.
13. `StudentActivityDrawer.tsx` — dead code: an unused
    `drawerContent: ReactNode = null` was declared and rendered; removed
    (with the now-unused `ReactNode` import).
14. `StudentActivityDrawer.tsx` — Summary counts were computed over the
    loaded timeline but labelled as lifetime totals; while older pages
    remain unloaded they now carry "Counts cover loaded activity —
    load older for more", the Devices card shows "—" (not a fake 0)
    when the devices request failed, and Last seen shows "—" while
    loading instead of "Never".
15. `StudentActivityDrawer.tsx` — day grouping used the council
    member's browser timezone, so a student's late-night events could
    land on the wrong day heading; grouping now uses each event's own
    device timezone when it is a valid IANA name (falling back to local
    time), and the heading names that timezone.
16. `StudentActivityDrawer.tsx` — an unparseable `first_seen`/`last_seen`
    rendered a double dash (relative and absolute both "—"); invalid
    timestamps now render a single "—". Future timestamps (clock skew)
    also fall back to the absolute time in all three files instead of a
    negative "−5 min ago".
17. `AlertsPanel.tsx` — every flag card printed the time twice (top-right
    and a redundant "Last seen" block); the duplicate block is removed,
    keeping the single labelled time in the card header.
18. `AlertsPanel.tsx` — a flag with `user_id = null` (failed-logins for
    an unknown email, shared-device) silently had no action, reading as
    a missing button; it now states "This flag is not tied to a single
    account, so there is no single activity page to open."
19. `AlertsPanel.tsx` — counts in explanations, the fallback "Count:"
    line, the error totals and the error table were raw numbers; they
    now use a shared `Intl.NumberFormat`, detail-derived numbers are
    capped at 40 chars, and `windowPhrase` guards a zero/invalid
    `window_hours` ("in this period") instead of printing "in 0 hours".
20. All three files — error text from services is now trimmed and
    capped at 240 chars before display, so a verbose server/SQL message
    cannot blow out the mobile layout; identity buttons also gained an
    explicit visible focus ring (the drawer close button included).

## Could not fix here / another owner must change

21. Owner hiding (`src/services/portalApi.ts` w06,
    `src/services/portalMock.ts` w07, migration
    `supabase/migrations/104_activity_devices.sql` w01) — the panels
    render whatever the service returns. If `abuse_flags` /
    `activity_events` RLS ever returned owner rows to a council caller,
    filtering here would only hide them in the UI while the API still
    leaked them; the exclusion must hold in SQL/RPC. Verify with a
    council JWT against w01/w06 before production — UNVERIFIED in this
    headless batch.
22. `src/test/examFilename.test.ts` (w08) — the STATUS block's failing
    Arabic-final test is outside this ownership and untouched; still
    failing per STATUS until w08 fixes `parseExamFilename`.
23. Drawer Summary exactness (`src/services/portalApi.ts` w06 / w01) —
    "Total logins / Documents viewed / Violations" are exact only once
    every page is loaded (now labelled as such, item 14). Exact
    lifetime totals need a per-student aggregate RPC (e.g.
    `student_activity_summary(user_id)`); not added because the service
    contract in v3.4 fixes the exported signatures this batch must keep.
24. Council tab order/badges and the read-only Council accounts tab
    (`src/pages/Council.tsx` + `OverviewPanel`/`StudentsPanel`, w10) —
    not in these files and not re-verified from source here; the panels
    above are role-agnostic (item 6), so w10 only needs to mount them
    for both roles as v3.9 requires.
25. Not run in this batch (headless): `tsc -b --force`, vitest,
    migration 104 on a real database, and the production build — all
    still UNVERIFIED per the STATUS block; re-run before release.
