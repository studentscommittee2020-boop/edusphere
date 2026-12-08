# f5_ui audit note — IssuedCodeSheet and AccessIssueButtons

## Files owned and changed

- `src/components/council/IssuedCodeSheet.tsx` — new.
- `src/components/council/AccessIssueButtons.tsx` — new.
- `docs/audit/f5_ui.md` — this note.

No other files were edited.

## What changed and why

### IssuedCodeSheet

Implemented the contract v5.11 shared sheet with the exact props
`{ open, title, email, code, name?, note?, onClose }` (exported as
`IssuedCodeSheetProps`, with both a named and a default export so either
import style works for integrators).

- Large monospace, selectable credential display
  (`text-2xl`/`sm:text-3xl`, `font-mono`, `break-all`, `select-text`) at
  360 px width.
- Copy button: tries `navigator.clipboard.writeText` first, then falls
  back to a temporary textarea + `execCommand("copy")` for insecure
  contexts, then leaves the code selectable with an inline error and a
  toast. Success and failure are announced with `aria-live`.
- “Share on WhatsApp” anchor to `https://wa.me/?text=` plus the
  URL-encoded contract message:
  `Hello {name}, your EduSphere access code is {code}. Sign in with your
  email ({email}) and this code at {origin}. Do not share it: every copy
  you open carries your name.` The origin is `window.location.origin`
  (omitted if it is unavailable/`"null"`); the email clause is omitted
  when no email is set.
- “Send by email” `mailto:` link with subject and body, rendered only
  when the trimmed email is non-empty.
- One-time warning, always visible: `Shown once. The old code no longer
  works.` An optional `note` is shown under it when supplied.
- Focus trap and Escape: built on the existing Radix `Dialog`
  (`src/components/ui/dialog.tsx`), which traps focus while open;
  Escape, outside interaction, the 44 px close button and “Done” all
  funnel into one guarded `requestClose`.
- Bottom sheet on phones: the dialog content is anchored to the bottom
  edge (`bottom-0`, full width, rounded top corners, safe-area padding,
  `max-h-[92dvh]` with scrolling) below `sm`, and returns to the
  centred `sm:max-w-lg` dialog at `sm` and up.
- Clearing on close: the sheet renders `code` only while `open` is true
  (`shownCode = open ? code : ""`), resets its copy state on close, and
  the buttons below also drop the credential from their own state in
  the close handler. Integrators using the sheet directly must likewise
  clear the `code` they pass when `onClose` fires.

Password variant: when the title contains “password”, the warning,
copy feedback, WhatsApp/mailto subject and message noun switch to
“password” (`Shown once. The old password no longer works.`, “your
EduSphere password is …”) instead of “access code”. The email is shown
in its own labelled line, so the reset-password sheet shows both the
email and the password. The code path keeps the contract wording
verbatim.

### AccessIssueButtons

Three self-contained named exports, each rendering its own 44 px
(`h-11 min-h-11`) trigger button, confirm dialog and issued sheet, so
any panel can drop them in without shared state:

- `ResendStudentCodeButton { userId, name, email, disabled? }` —
  trigger “Send new access code”. Confirm warning is the contract text
  verbatim: `This replaces {name}'s current code immediately.` Calls
  `resendStudentCode(userId)` from `@/services/portalApi`. On success
  it opens `IssuedCodeSheet` titled `New access code for {name}` with
  the returned code and email (falling back to the props).
- `RegenerateCodeButton { codeId, label, email, disabled? }` — trigger
  “New code” (integrators must only render it for personal codes).
  Confirm warning: `This replaces {label}'s current code immediately.`
  Calls `regenerateAccessCode(codeId, { reactivate: true })` so a
  regenerated code for a deactivated personal code is immediately
  usable; the confirm copy says the new code will be active. Success
  opens the sheet with the returned code/email.
- `ResetCouncilPasswordButton { userId, email }` — trigger “Reset
  password”. Confirm warning: `This replaces {email}'s current password
  immediately.` plus copy that the new password is shown once. Calls
  `resetCouncilPassword(userId)`. Success opens the sheet titled “New
  council password” showing the returned email and password, with the
  note that all of that member’s sessions were revoked.

Shared behaviour in all three:

- The confirm dialog cannot be dismissed while the request is in
  flight (busy ref + state guard; cancel/confirm disabled, spinner and
  busy label shown; double-submit prevented).
- Errors keep the confirm dialog open: the thrown `Error` message is
  shown inline (`role="alert"`) and as a toast. In particular the
  backend’s revoked-student message `Restore this student first.` is
  displayed verbatim in the resend confirm with the hint to restore
  the student in the Students tab first; no sheet is opened.
- Async completions after unmount are ignored (mounted ref), and
  closing the issued sheet clears the credential from local state.

## Verified by reading

- Contract v5.11 (API signatures, warning/message texts, sheet props)
  and v5.2/v5.6 client rules (44 px targets, safe-area, tokens only, no
  raw hex).
- `src/components/ui/dialog.tsx`: `DialogContent` accepts
  `showCloseButton`, `onEscapeKeyDown`, `onPointerDownOutside` and
  `onInteractOutside`, and merges classes, so the bottom-sheet
  overrides compose with the centred default at `sm`.
- `StudentsPanel.tsx`, `AccessCodesPanel.tsx` and
  `CouncilAccountsPanel.tsx` (provided context): established patterns
  for `toast` from sonner, `AlertDialog` confirms with
  `event.preventDefault()` on the action, `errorMessage` helpers,
  `h-11 min-h-11` controls and safe-area dialog padding — this code
  follows them.
- `src/types/portal.ts`: `CreatedAccessCode`
  `{ id, label, code, email: string | null, max_students }` matches the
  fields consumed from `resendStudentCode`/`regenerateAccessCode`, and
  `resetCouncilPassword` returns `{ email, password }` per contract.

UNVERIFIED: typecheck, tests and a live render were not run — this was
a headless batch with no command execution. Strict-TS concerns were
checked by reading only: no `any`, every awaited call is in
try/catch, clipboard and `execCommand` failures fall back instead of
throwing.

## What another owner must do

1. Services owner: `portalApi.ts`/`portalMock.ts` must export
   `resendStudentCode(userId, opts?)`,
   `regenerateAccessCode(codeId, opts?)` and
   `resetCouncilPassword(userId)` with the contract v5.11 signatures
   and user-readable `Error` messages (including the exact
   `Restore this student first.` 409 text). These buttons do not
   compile until those exports exist.
2. Panel integrators: render `ResendStudentCodeButton` in the Students
   row/drawer, `RegenerateCodeButton` only on personal-code rows
   (`max_students === 1`), and `ResetCouncilPasswordButton` only in the
   owner-only Council accounts panel. The owner gate for the reset
   button is the panel’s job (plus the server’s 403); the button itself
   deliberately has no role prop. Council callers therefore never see
   it, as the contract requires.
3. Panel integrators own list freshness: the buttons take no callback
   prop (fixed by the task), so after a regenerate (which may
   reactivate a code) or a resend, refresh the parent list if its
   displayed active/bound state must change immediately.
4. Anyone using `IssuedCodeSheet` directly must clear the `code` prop
   (set it to `""`) when `onClose` fires; the sheet hides the code
   while closed regardless, but the parent copy must not linger.
5. Note for reviewers: WhatsApp and `mailto:` links put the credential
   in a URL that the staff member’s own apps open. That is the
   contract’s manual-delivery design (nothing is sent automatically);
   the links are only rendered inside the sheet and only act on a
   staff click.
