# f2 — staffInsights audit (functions/_lib/routes/staffInsights.ts)

## Scope reviewed by reading

- `functions/_lib/routes/staffInsights.ts` in full: routes `GET /api/staff/stats`, `GET /api/staff/activity`, `GET /api/staff/devices/:userId`, `GET /api/staff/abuse-flags?hours`, `GET /api/staff/error-summary?hours`.
- `src/types/portal.ts`: `AbuseFlag`, `PortalStats`, `RecentLogin`, `ActivityEvent`, `UserDeviceRow`, `ClientErrorSummary`, `DeviceInfo`.
- `scripts/e2e-cloudflare.mjs`, seeded-violations section (the `abuse-flags returns a violations flag after seeded events` check, `flagCountOf` / `pollRows` predicate around the task's lines ~790-805).
- `functions/_lib/activity.ts`: shared `ownerHiddenSql` / `ownerHiddenActivitySql` fragments and their alias validation.
- `migrations/0001_init.sql` header and timestamp columns, for the ISO-text timestamp rule.

## Headline finding: abuse-flags field name (route is correct, harness is wrong)

Verified by reading both sides:

- Type `AbuseFlag` in `src/types/portal.ts` has `flag: AbuseFlagKind`, plus `user_id`, `email`, `full_name`, `severity`, `count`, `window_hours`, `last_at`, `detail`. There is no `kind` field.
- The route returns exactly that shape: `user_id`, `email`, `full_name`, `flag`, `severity` (1|2), `count`, `window_hours` (the clamped requested window), `last_at`, `detail` (with the triggering numbers, e.g. `violations` / `count`). The SQL alias is also `flag`, and other-flag rules match contract thresholds (many_devices 3/5, many_ips 4/8, many_countries 2, heavy_viewing 60/100, many_documents 25/40, violations 3/10 counting every `violation` event including `device_limit` and `velocity` kinds, failed_logins 5/15 per lower(email), shared_device 3 students per device).
- The e2e check reads `f.kind === "violations"` in both the poll predicate and the final check, while its other reads (`f.user_id`, `row.count` via `flagCountOf`) match the route. So the list is found, but the predicate can never match. This matches the STATUS note: "harness reads f.kind but the API field is flag".

Decision: do not rename the API field and do not add a duplicate `kind` alias. The type is the contract and the client services/UI are written against `flag`. One owner must fix the harness (see Cross-owner actions). No route change was needed for the field name itself.

## What changed in staffInsights.ts and why

1. Owner-hiding now uses the shared fragments from `functions/_lib/activity.ts` (`ownerHiddenActivitySql` for `activity_events`, `ownerHiddenSql` for `login_events`/`user_devices`) instead of two local copies. The predicates are the same or stronger (stored role `owner`, subject user is owner, or subject email is the owner's, which covers null-user_id `login_failed` rows), and the alias is now validated as a plain identifier by the shared helper. Aliases used here remain server constants (`ae`, `ud`, `le`); request input is never interpolated into SQL.
2. `portal_stats` aggregate and recent-logins owner checks were folded into those same fragments, removing the `isOwnerInt` bound placeholders. Bind order is now only the five timestamp binds in aggregate order (today, 7d, 7d, 7d, 24h). Recent logins keep the extra stored-role check for non-owner callers (`le.role`/`u.role` not `owner`) on top of the user-existence check. An owner caller still gets the `1 = 1` fragment and sees the full list.
3. Abuse flags: the eight rule SELECTs are now an explicit `blocks` array instead of one large template that was sliced apart with `indexOf`/`lastIndexOf` and a dead trailing `ORDER BY`. Each run still executes two D1 statements of four UNION ALL terms (under the 5-term compound-SELECT limit) in one `DB.batch`, binds the single `since` placeholder from the shared CTE header once per statement, then merges and sorts in JS by severity desc, then last_at desc, then flag. A length guard fails closed with 500 if the block list ever drifts from eight. Semantics, thresholds, columns and ordering are unchanged.
4. Abuse-flag merge sort compares `last_at` by parsed time first (falling back to string compare), hardening the JS-side ordering if stored timestamp text ever mixes equivalent formats.
5. `AbuseFlag.email` / `full_name` now map empty string to `null` (their type is `string | null`), so `shared_device` and unresolved `failed_logins` names serialize as `null` rather than `""`. `user_id` was already nullable-correct.
6. Devices route branch is now explicit (`route === 'devices'`) with the existing UUID validation and bound parameter; behaviour unchanged (unknown or owner-hidden user returns `200 []` for a council caller, never a leaking 404).

No changes to thresholds, route paths, methods, auth (`requireCaller` council/owner, GET-only else 405 after auth), parameter parsing/clamping, or response field names for stats, activity, devices or error-summary.

## D1 pitfalls reviewed

- Compound SELECT limit 5: handled as above (4 + 4 terms, batched). See also the note that the header CTE is repeated per statement because each prepared statement is independent.
- LIKE escaping: activity `search` is trimmed/sliced (200), lowercased, passed through `likeEscape` from `validate.ts`, wrapped in `%...%` as a bound parameter (x4), and matched with `LIKE ? ESCAPE '\'` against `lower(...)` columns for email, full name, path and IP. No search text is concatenated into SQL. Reliance: `likeEscape` must escape backslash first, then `%` and `_` (contract v5.10); flagged below for its owner to confirm.
- Owner hiding: every staff read in this file excludes owner subjects for council callers — abuse-flag base CTE, error-summary base, activity list, devices list, stats client_errors_24h, stats devices_total, stats recent_logins. Owner callers see everything. See headline/changes above.
- Pagination keyset: activity honours the contract `before_id` (`id < before_id`) with `ORDER BY at DESC, id DESC`, `limit` default 100 clamped 1..500, `before_id` digits-only. Note for integrators: this is exact only while `at` is monotonic in `id`, which holds for server-written rows (`logActivity` stamps `now` at insert); it is the contract-defined cursor, kept as specified.
- Timestamps as ISO text: all comparisons bind `new Date().toISOString()` values (window starts computed as now minus hours, UTC-midnight start-of-today for logins_today). `since` input is re-normalized through `Date.parse` + `toISOString()` before binding, so offset or no-millisecond inputs cannot break lexicographic comparison. Stored values follow migration 0001's format (`strftime('%Y-%m-%dT%H:%M:%fZ','now')` defaults, app `toISOString()` writes) — same `YYYY-MM-DDTHH:mm:ss.sssZ` shape, so TEXT comparison is chronological. Nothing here compares against `CURRENT_TIMESTAMP` text.
- Bound parameters only: user_id, event, severity_min, since, before_id, search pattern, limit, hours-derived `since`, and device userId are all bound. The only interpolated SQL text is the validated owner fragments and fixed column/keyword constants.
- Error summary: groups by `substr(json_extract(detail,'$.message'),1,200)` guarded by `json_valid`, counts rows and distinct users, takes latest path/browser/os by `ROW_NUMBER() OVER (PARTITION BY message ORDER BY at DESC, id DESC)`, top 50 by count then last_at then message. Matches `ClientErrorSummary`.
- Stats: `alerts_open` reuses the abuse-flag computation at 24h and counts severity 2 (same logic as the endpoint, per contract); `devices_total` counts distinct device_id with owner devices excluded for council; `recent_logins` limited to 20 with `user_id` and nullable `device` (`DeviceInfo` or null when all device fields are null). Matches `PortalStats` / `RecentLogin`.

## Type-shape verification by route

- Abuse flags -> `AbuseFlag[]`: `user_id` (null for shared_device / unresolved failed logins), `email`, `full_name`, `flag`, `severity`, `count`, `window_hours`, `last_at`, `detail`. Exact, except the harness `kind` read noted above.
- Stats -> `PortalStats`: all counters plus `documents_by_kind {past_exam,mock_exam,guide,notes,other}`, `alerts_open`, `client_errors_24h`, `devices_total`, `recent_logins[]` with `full_name,email,role,logged_at,user_id,device`. Exact.
- Activity -> `ActivityEvent[]`: `id,at,user_id,email,full_name,role,event,doc_id,doc_title,path,session_id,severity,detail,device` where `device` is a full `DeviceInfo`. Unknown stored events fall back to `page`; severity coerced to 0|1|2; `detail` flattened to primitives. Exact.
- Devices -> `UserDeviceRow[]`: `user_id,device_id,first_seen,last_seen,login_count,last_ip,last_country,browser,os,device_type,screen,language,timezone`, ordered last_seen desc. Exact.
- Error summary -> `ClientErrorSummary[]`: `message,count,users,last_at,path,browser,os`. Exact.

## Cross-owner actions required

1. e2e owner (`scripts/e2e-cloudflare.mjs`, c09/n10): change the two `f.kind === "violations"` reads in the abuse-flags poll predicate and final check to `f.flag === "violations"`. Do not change the API or the type. Re-run the Cloudflare e2e after the fix; the violations check should then pass on `user_id` + `count >= 3` as already written.
2. validate owner (c02): confirm `likeEscape` escapes `\` before `%`/`_` (route depends on it for correct `ESCAPE '\'` behaviour).
3. Integrator: confirm `staffInsights` is registered in the router order from v5.10 and that `ownerHiddenSql` / `ownerHiddenActivitySql` remain exported from `functions/_lib/activity.ts` (they are, as read). No migration, env, or client change is needed for this file.

## Unverified

This was a headless reading review: no commands were run in this batch, so typecheck and the e2e suite are UNVERIFIED for the edited file. Integrator/CI must run the functions typecheck and, after the harness `kind` -> `flag` fix, `node scripts/e2e-cloudflare.mjs` against `wrangler pages dev` (especially: council stats hides owner, owner caller sees owner rows, abuse-flags violations after seeded track events, error-summary sees the tracked client error).
