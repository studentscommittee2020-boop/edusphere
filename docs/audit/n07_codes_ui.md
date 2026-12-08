# n07 — Access codes panel and student activity drawer (contract v4.5)

## Implemented

### `src/components/council/AccessCodesPanel.tsx`

- Rebuilt the creation area as three accessible tabs, with **One student**
  selected by default:
  - **One student** — full name, student email and optional expiry. Calls
    `createAccessCode({ label, email, max_students: 1, expires_at? })` and
    shows the returned plain code once in the existing reveal dialog, with
    the bound email, type and Copy.
  - **Many students (paste list)** — textarea for `Name, email` lines. The
    parser accepts a comma, tab or semicolon separator (the last separator
    on the line, so the email is the final field), trims and collapses
    whitespace in names, lowercases emails, and validates name length
    (2–80), email shape/length, missing fields and duplicate emails within
    the paste. A live preview shows valid rows, a valid/error count, and
    per-line errors (first 20 rendered, the rest summarised). A shared
    optional expiry is supported. The submit button reads
    `Create N codes`, is disabled while there are no valid rows, any parse
    error, more than 300 valid rows, or a request is in flight, and calls
    `createAccessCodesBatch(items, expires_at?)`.
  - **Group code (shared)** — label, optional custom code (existing
    no-spaces / 4–128 character rules kept) and optional expiry. Calls
    `createAccessCode({ label, code?, max_students: null, expires_at? })`
    and explains that personal codes are safer.
- Batch results are shown in the panel: a prominent “shown only once”
  warning, created/failed counts, the server-reported failures by email,
  per-row Copy, **Copy all**, and **Download CSV**. The CSV is generated in
  the browser as a Blob with header `name,email,code` and RFC-style
  quoting/escaping; it contains nothing else. After a completed batch
  response the paste field is cleared so the same list cannot be submitted
  again by accident; a thrown error keeps the paste for correction/retry.
- The code list now shows, on mobile cards and in the desktop table:
  type (**Personal** when `max_students` is set, **Group code (shared)**
  when it is `null`), bound email (or “Not bound”), students used
  (`used / max · Full` for limited codes, `N students` for group codes),
  status, expiry, created date and the existing activate/deactivate toggle.
- Tabs use `tablist`/`tab`/`tabpanel`, `aria-selected`, roving `tabIndex`
  and ArrowLeft/ArrowRight/Home/End keys. The tab row scrolls inside its
  own container on a 360 px phone; all controls are at least 44 px high
  and long labels/emails wrap instead of widening the page.
- Every create path is guarded against double submit (busy flag plus a
  disabled `fieldset`), validates expiry dates (future only, end-of-day in
  the browser’s local time), and surfaces service errors inline with
  `role="alert"` plus a toast. Plain codes are never rendered anywhere
  except the one-time reveal/results produced by the create calls.

### `src/components/council/StudentActivityDrawer.tsx`

- Kept the existing summary, devices and timeline behaviour unchanged.
- Added **Reset devices** in the Devices section. It opens an inline
  confirm sheet (inside the drawer’s focus trap, so keyboard users stay
  inside) naming the student, warning that the reset cannot be undone and
  that the next sign-in counts as a new device. Cancel returns focus to
  the Reset button; Escape cancels the confirm sheet first and only closes
  the drawer when no confirm sheet is open (Escape is ignored while a
  reset is in flight).
- Confirming calls `resetUserDevices(userId)` once (double-click safe),
  then reloads the device list so the summary count and device cards
  reflect the reset. A success notice reports how many devices were
  deleted. If the reset succeeds but the reload fails, the drawer shows
  the devices error with the existing Try again action instead of stale
  devices. A failed reset keeps the confirm sheet open with the error so
  it can be retried or cancelled. Stale async completions are ignored if
  the drawer’s student changes or the drawer unmounts mid-request.

## Edge cases handled

- Paste parser: blank lines skipped; CRLF/CR/LF line endings; mixed
  separators on different lines; a separator with an empty name or email;
  invalid or over-long emails; over-long names; duplicate emails in one
  paste (later lines are errors, the first proceeds); more than 300 valid
  rows (creation blocked with a message matching the server limit); paste
  capped at 60,000 characters via `maxLength`.
- CSV generation escapes commas, quotes and newlines in names/emails;
  the object URL is revoked in a `finally` block.
- Clipboard failures (denied permission, non-secure context) fall back to
  an error toast telling the user to select/copy manually or use the CSV.
- Partial server failure in a batch (`failed[]`) still shows the created
  codes, lists every failure, reloads the code list, and clears the paste
  so a retry cannot silently recreate the successful rows.
- Drawer reset: disabled while devices are loading or a reset is running;
  request-identity checks prevent a late response for one student from
  updating another student’s drawer; unmount invalidates in-flight work.
- Owner hiding is not done in these components: the drawer is only opened
  for students and the server/RLS layer must keep excluding owner rows
  from council callers (already the contract rule).

## What other owners must provide (v4 integration points)

- **n05 (`src/services/portalApi.ts` / `portalMock.ts`)** must export the
  v4 signatures this UI calls: `createAccessCode({ label, code?,
  expires_at?, max_students?, email? }) → CreatedAccessCode`,
  `createAccessCodesBatch(items, expires_at?) → { created, failed }`,
  `listAccessCodes()` returning `max_students`, `students_used` and
  `bound_email`, and `resetUserDevices(userId) → Promise<number>`. The mock
  must mirror these 1:1, including rejecting duplicate batch emails.
- **n04 (`staff-admin`)** must implement `create_access_code` with
  personal codes stored only as `code_lookup` (no bcrypt) when
  `max_students` is set, the `create_access_codes_batch` action (max 300,
  per-item failures, no partial duplicates), and `reset_user_devices`
  with a `staff_action` log that never includes codes or passwords.
- **n01 (migration 107)** must provide the updated `access_codes_public`
  view exposing `max_students`, `bound_email` and computed
  `students_used`.
- **n08/n05 routing**: no change needed in these files; the panel and
  drawer keep their existing default/named exports and props
  (`StudentActivityDrawerProps`) so current callers keep working.

## Verification status

UNVERIFIED: integration typecheck/tests could not be run in this headless
batch while the parallel v4 owners (n01, n04, n05, n06) had not yet
landed. Re-run after integration: `npm run typecheck` (or the repo
equivalent), the Vitest suite, and a 360 px manual pass over the Access
codes tab and the drawer reset flow in mock mode.
