# p7_mock audit — in-memory demo backend (portalMock + portalMockActivity)

Ponytail FULL trim. No behaviour change intended: every export name, function signature, thrown error message, seeded value, timestamp, ordering rule and owner-hiding rule was preserved. No validation, auth, terms, device-reset, fail-closed stamping or detail-sanitisation check was removed.

## Changed

1. src/services/portalMock.ts — the 52 seeded documents are now one tuple per line mapped through a single constructor (same ids, titles, semesters, tracks, courses, kinds, exam types, years, sizes and created_at values) instead of 52 eleven-line object literals.
2. src/services/portalMock.ts — the seeded students are likewise a small tuple table mapped to records, preserving login counts and the mirrored activity timestamps.
3. src/services/portalMock.ts — merged the duplicated view-code and personal-code alphabets into one CODE_ALPHABET and one randomFrom helper, reused by generateViewCode, generatePersonalAccessCode and resetCouncilPassword (same rejection sampling, same lengths).
4. src/services/portalMock.ts — generateReadableCode had two identical 100-try loops; collapsed to one 200-try loop (same total attempts before the fallback candidate).
5. src/services/portalMock.ts — one clampInt helper replaces normalizeDocumentLimit/normalizeDocumentOffset (same 1..500 limit clamp, 200 default, offset minimum 0).
6. src/services/portalMock.ts — one compareCourseRows with an optional kind tie-break replaces compareCourseRows plus compareCourseFacetRows; course rows never tie on kind, so ordering is unchanged.
7. src/services/portalMock.ts — the repeated try/catch around activity recording (recordLoginEvent, safeRecordStaffAction, safeRecordDocView, upload progress callback, failed-login recording) is now a single tryRecord helper with the same “bookkeeping must never break the operation” semantics.
8. src/services/portalMock.ts — one existingCodeSet helper replaces three inline uppercase code sets in createAccessCodeRecord, resendStudentCode and regenerateAccessCode.
9. src/services/portalMock.ts — deleteDocument does one findIndex and reads the row from it instead of a second find; the sample-PDF pages are [text, size, y] tuples with the correct xref offsets preserved.
10. src/services/portalMock.ts — session aliases getCurrentMockSession/readMockSession/getMockUser are now const aliases of getMockSession (same exported names, same function identity), and the module header comment is shortened.
11. src/services/portalMockActivity.ts — the seven known-actor literals are built by one actorOf factory (same ids, emails, names, roles).
12. src/services/portalMockActivity.ts — parseUserAgent is table-driven (browser and OS regex tables in the same priority order, same device-type precedence) instead of two if/else chains.
13. src/services/portalMockActivity.ts — one groupBy helper now backs per-user flags, failed-login grouping, shared-device grouping and error-summary grouping; identityForUser and latestAt are find/sort one-liners with the same results.
14. src/services/portalMockActivity.ts — the six per-user abuse-flag blocks are one specs table (same thresholds, severities, detail keys and relevance filters) consumed by the existing addFlag closure; final severity/time/flag/email sort is unchanged.
15. src/services/portalMockActivity.ts — login, page-view, violation and staff-action seeding uses small loops/helpers (seedViolation, seedStaffAction) in the original insertion order, so the stable sort by timestamp assigns the same event ids; all seeded devices, hours, severities and details are unchanged.
16. src/services/portalMockActivity.ts — one actorEvent draft builder backs recordMockLogin/recordMockStaffAction/recordMockDocView/recordMockLoginFailed/trackEvents, and recordMockLogin shares one stored-device create/update path with one deviceInfo construction (same severity rule: new device for a user who already has one is severity 1).
17. src/services/portalMockActivity.ts — getActivityCounters counts errors/devices with filter+Set instead of manual loops; counters, trackEvents allowlists, listActivity filters/clamps and owner hiding are otherwise untouched.

## Deliberately left alone, and why

1. All exports and aliases in portalMock.ts (getMockSession and friends, onMockSessionChange, CURRENT_TERMS_VERSION, isTermsRequiredError, resendStudentCode, regenerateAccessCode, resetCouncilPassword, the re-exported activity readers): the hard constraint requires keeping every export name, and external callers/tests may import any of them even where they look like thin wrappers.
2. All validation at trust boundaries: email/name/password/access-code parsing and messages, upload meta and PDF checks (size, type, extension), batch per-row failures, label/max_students/expiry parsing, council password minimum and duplicate-account checks.
3. Auth and permission behaviour: generic sign-in failure message, exact staff-password comparison vs trimmed student codes, student/staff expected-role gates, staff/owner session requirements, terms gate before document access, revoked/code-inactive students losing access, device-limit warning and device reset snapshot semantics, owner hidden from council in recent logins, activity, devices and counters.
4. Fail-closed document access: stampPdf failure still throws the generic message and never returns unstamped bytes; view codes are still unique per view and recorded.
5. sanitizeDetail caps (20 keys, 40-char keys, 300-char strings, non-finite numbers to null), trackEvents allowlists (anonymous vs signed-in), UUID doc-id check, severity assignment (violation = 1, client severity ignored) and the never-throw tracking wrapper.
6. Seeded data values: the 52 documents, 5 students, 2 staff credentials, DEMO-1234 group code, ~90 activity events, device ids/countries/login counts and event timestamps — unit tests assert counts, facets, ordering and abuse thresholds against these.
7. Session persistence: the localStorage key, parse/normalise rules, listener notification and the persisted-session fallback in actorFromSession/getMockSession, including the bottom-of-module activity-actor sync (it must stay after the seeded arrays exist).
8. The hand-built 3-page sample PDF structure and its caching; only its line table representation changed.

## Risks for the integrator

1. UNVERIFIED: this was a headless batch with no command execution, so the unit tests and the 132-check end-to-end script were not run here. Run portalMock.test.ts, portalMockActivity.test.ts, abuseControls.test.ts and the e2e script before merging; a failure most likely points at item 1 (seed tuple transcription) or item 15 (seed insertion order).
2. The document/student tuple tables are positional: if someone later edits a row, a swapped semester/track or hours field will compile fine and only fail the facet/count tests — keep the column-order comment with the table.
3. actorEvent computes a default device for the actor and then lets trackEvents override it; that extra mostRecentDevice scan is side-effect free (read-only) on this tiny demo store, but do not reuse this helper where computing the default could throw.
4. generateReadableCode now tries 200 candidates in one loop instead of 100 + 100; the fallback candidate after 200 collisions is unchanged in kind, and collision probability is negligible either way.
5. The shared-device flag now derives its student set from the grouped events instead of a parallel map; the detail payload (students/users/count/device_id) and the at-least-3-students threshold are preserved, but confirm the shared_device and alerts_open expectations in tests.
6. Long single-line seed rows and mapper returns were kept deliberately to shrink the diff; a formatter run may reflow them without changing behaviour — expect whitespace churn if the integrator formats on save.
