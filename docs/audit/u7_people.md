# Audit: u7_people — students, access codes, council accounts, code sheet

Unslop direction applied as given: calm, exact, trustworthy. Exam papers and ink at night. Moments stay the document and code cards and the stat figures. Signature stays the Ref stamp elsewhere in the app; these panels keep quiet chrome around it. Fixed palette kept throughout: dark surfaces, red primary, green secondary, no gradients, glows, or extra hues. No dependencies added. No behaviour change except the required contract v5.11 wiring.

## Changed

1. src/components/council/StudentsPanel.tsx — imported ResendStudentCodeButton and rendered it in the mobile card and desktop row action areas with userId, name, email and disabled={student.status === "revoked"}.
2. src/components/council/StudentsPanel.tsx — stat figures changed from font-bold to font-medium with tabular-nums, so numbers align and type stays in the 400 to 600 range.
3. src/components/council/StudentsPanel.tsx — removed uppercase and wide tracking from definition terms and table headers, moved label and value spacing onto the 4px grid (mb-2, mt-1, badge px-2 and gap-2), and removed the trailing period from the short load-error heading.
4. src/components/council/StudentsPanel.tsx — Ponytail: removed the cn() wrapper and import used for a single static class string on the Restore buttons in both layouts.
5. src/components/council/AccessCodesPanel.tsx — imported RegenerateCodeButton and rendered it on personal codes only (row.max_students === 1, with codeId, label and email from bound_email) in the mobile card action stack and the desktop row action cell; group codes (null) and codes over 1 never render it.
6. src/components/council/AccessCodesPanel.tsx — creation tabs changed from full pills to rounded-lg, label and hint spacing moved to the 4px grid (mb-2, mt-2), badge padding normalised to px-2, uppercase and wide tracking removed from terms and headers, and the trailing period removed from the short load-error heading.
7. src/components/council/AccessCodesPanel.tsx — Ponytail: removed the dead ternary that returned "ready" on both branches in the batch preview count.
8. src/components/council/CouncilAccountsPanel.tsx — imported ResetCouncilPasswordButton and rendered it beside Remove in the mobile card and desktop row only inside the existing isOwner branch, so council members never see it and the owner-only handlers stay guarded.
9. src/components/council/CouncilAccountsPanel.tsx — removed uppercase and wide tracking from terms and headers, moved label and value spacing onto the 4px grid, removed the trailing period from the short load-error heading, sized the Shield icon to the icon scale, and removed the animated width transition from the password strength meter (width is now set without motion).
10. src/components/council/IssuedCodeSheet.tsx — credential figure changed from font-bold to font-semibold, definition list spacing moved from space-y-1.5 to space-y-2, and redundant left-0 and right-0 classes removed where inset-x-0 already sets them.
11. src/components/council/AccessIssueButtons.tsx — Ponytail: removed the single-use firstNonBlank helper and replaced its one call with the existing emailOrNull fallback, which returns the same trimmed email or null.
12. docs/audit/u7_people.md — this audit file.

## Deliberately left alone and why

1. All button labels, tab labels, toast text, validation messages, dialog titles and warnings stay word-for-word, including sentence punctuation in paragraphs, alerts and toasts. Tests and other code match on this text, and the copy was already plain, sentence case, without exclamation marks or hype.
2. All exports, prop interfaces, ids, form field names, aria roles and labels, tablist keyboard handling, API calls and request shapes stay unchanged. The new buttons are additive only.
3. The responsive mobile-card and desktop-table duplication stays in StudentsPanel, AccessCodesPanel and CouncilAccountsPanel. The two layouts need different markup for overflow and touch targets, and keeping the v5.11 wiring explicit inline in each action area makes the conditions auditable and avoids a shared-action refactor touching busy and dialog state.
4. The three issue buttons in AccessIssueButtons keep their separate confirm, busy and sheet state machines. They differ in API call, arguments, sheet title and error hint; merging them into one hook would be the risky kind of trim and would touch unmount and double-submit guards for little gain.
5. Status and type badges keep their small pill shape and dot. They carry state rather than decoration, use only the fixed red, green and neutral tokens, and do not glow.
6. The duplicated errorMessage and date helpers across panels stay per-file. There is no owned shared module in this scope to move them into, and their fallback behaviour differs slightly (trim check in two files).
7. Skeleton loaders keep animate-pulse paired with motion-reduce:animate-none, spinners keep motion-safe:animate-spin, and no transition-all, hover scale, parallax or looping glow was added. Reduced-motion handling is unchanged apart from the strength meter no longer animating width at all.
8. The 16px input text size, 44px touch targets, min-w-0 children, safe-area dialog padding and table overflow wrappers stay as they were. On phones the new buttons stack full width in the existing flex columns; on desktop they sit in flex-wrap row containers.
9. IssuedCodeSheet keeps the clipboard fallback, close guards, WhatsApp and mailto message construction, and bottom-sheet layout exactly, including the greeting inside the message sent to the student. That message is sent copy, not interface chrome, and other code may assert on it.
10. Physical left and right classes in the council password field stay as they were. The panel is English left-to-right, the eye button is anchored right, and switching to logical properties was not needed for this pass.

## Risks for the integrator

1. UNVERIFIED: no build, typecheck, test, axe or screenshot run was possible in this headless batch. Run npm run build, tsc --noEmit, the unit and end-to-end suites, and screenshots at 360px before shipping.
2. Each new per-row button mounts a closed confirm dialog and code sheet, so a visible page of 50 students or codes now mounts 100 extra closed dialogs. The components are provided as designed, but check render cost and memory on a weak phone with the maximum visible count, and confirm closed dialogs do not trap focus or add scroll height.
3. AccessCodesPanel desktop table still has an "Active" column header, but the cell now also holds New code for personal codes. The header text was kept to avoid breaking text-based tests; consider whether the integrator wants the header renamed in a separate, test-updated change.
4. CouncilAccountsPanel desktop table has a 560px minimum width inside its overflow wrapper. With Reset password added beside Remove, narrow tablet widths will scroll that table sideways more often. Check at 640 to 768px.
5. StudentsPanel desktop table minimum width is 840px and now carries a third action button per row. It already scrolls horizontally inside its wrapper, but confirm the Actions column does not push the table into excessive scrolling at small desktop widths.
6. ResendStudentCodeButton is disabled only for revoked students, as specified. Other states are handled by the server error and the existing "Restore this student first." hint in the confirm dialog, so integrator tests should cover a student whose status changes between render and click.
7. ResetCouncilPasswordButton renders for every council row when the signed-in role is owner, including the owner's own row if the owner appears in the list. The server remains the authority on whether self-reset is allowed; the Remove button keeps its existing self-protection and was not changed.
8. RegenerateCodeButton calls regenerateAccessCode with reactivate: true, so regenerating an inactive personal code also reactivates it. That is the provided component behaviour; flag it in release notes in case staff expect regenerate to preserve the inactive state.
9. The short load-error headings lost only their trailing period, and uppercase styling was removed without changing the underlying text. Any test doing an exact text match including the period, or a screenshot comparison, will see a deliberate diff.
10. Numbers in the StudentsPanel stat cards now use tabular-nums and a lighter weight. Confirm the display font renders the figure transition cleanly when counts load, since the placeholder dash and the loaded count share the same box.
