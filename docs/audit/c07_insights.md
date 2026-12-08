# c07 staffInsights audit

## Scope owned

- functions/_lib/routes/staffInsights.ts: the five staff read routes. GET /api/staff/stats, GET /api/staff/activity, GET /api/staff/devices/:userId, GET /api/staff/abuse-flags, GET /api/staff/error-summary.
- This note. No writes, no R2 access, no session creation. Every route is read-only and calls requireCaller for council or owner before dispatch. A matching path with a non-GET method fails closed with 405 after the staff check. A non-matching path returns null so the router in functions/api/[[route]].ts can apply its 404 and 405 rules.

## What was ported

### PortalStats

Ported from migration 101 as narrowed by migrations 103 and 104, returned exactly as PortalStats in src/types/portal.ts:

- students_total, students_active and students_revoked from students.
- logins_today from the UTC start of the current day, logins_7d and views_7d from a rolling 7 day window, active_students_7d as distinct student user ids in login_events in that window.
- documents_total and documents_by_kind with all five kinds present even when a count is zero.
- alerts_open by running the same abuse flag computation used by the alerts route for 24 hours and counting severity 2 results. The badge and the tab therefore use one logic path.
- client_errors_24h from activity_events client_error rows in 24 hours, with owner subjects removed for council callers.
- devices_total as distinct non-blank user_devices device ids, with owner devices removed for council callers.
- recent_logins limited to 20, newest first. Each entry carries full_name, email, role, logged_at, user_id and device. Device is null only when every login_events device column is null. Otherwise it is a DeviceInfo object built from device_id, browser, os, device_type, ip, country, city, screen, language, timezone and user_agent. Invalid device_type values are normalised to null in TypeScript rather than leaking an off-enum string to the client.

Owner hiding in recent_logins follows migration 104: a council caller does not receive rows where the recorded role resolves to owner and does not receive rows whose user_id belongs to an owner in users. An owner caller receives the unfiltered list.

The aggregate scalar counts for logins_today, logins_7d, active_students_7d, documents and views keep the migration 104 semantics. They were not additionally owner-filtered, because the reference SQL filtered only recent_logins, client_errors_24h and devices_total. Individual owner rows and identity are still hidden from council in every list this file returns.

### Activity feed

GET /api/staff/activity implements ActivityQuery field by field:

- user_id: exact bound equality after isUuid validation.
- event: exact bound equality after validation against the ActivityEventType set.
- severity_min: numeric bound, accepted values 0, 1 and 2.
- since: parsed as a date, normalised to a UTC ISO string, then used as an inclusive lower bound.
- search: case-insensitive substring match over email, full_name, path and ip. The value is lowercased, passed through likeEscape, wrapped in percent signs in code, and bound as a parameter. The SQL uses LIKE with ESCAPE for a single backslash. User input is never concatenated into SQL text.
- before_id: keyset cursor, id smaller than the supplied value.
- limit: default 100, clamped to 1 through 500.

Rows are ordered by at descending and id descending. Detail is stored as JSON text in D1 and parsed defensively: malformed JSON, non-object JSON and nested values produce an empty object or dropped keys, non-finite numbers become null, and only string, number, boolean and null values reach the client shape. The device object is always present on ActivityEvent, with null fields when the event row has no device facts.

Owner hiding for council callers removes a row when its role column is owner, when its user_id belongs to an owner in users, or when its email matches an owner email in users. The email clause matters for login_failed rows, which can carry a submitted email with a null user_id.

### Devices for one user

GET /api/staff/devices/:userId validates the segment as a UUID and returns UserDeviceRow values ordered by last_seen descending. A secondary device_id ascending sort makes ties deterministic. City and user_agent exist on the table but are intentionally not selected, because UserDeviceRow does not include them. For a council caller, rows belonging to an owner are filtered in SQL, so requesting the owner id returns an empty array rather than owner device data.

### Abuse flags

GET /api/staff/abuse-flags defaults to 24 hours and clamps numeric hours to 1 through 720, matching the SQL functions. Non-numeric hours are a 400. The computation is set-based SQLite: one base CTE over activity_events in the window applies the owner filter once, then eight grouped branches are combined with UNION ALL and ordered by severity descending, last_at descending and flag ascending.

Rules ported with the reference thresholds and detail numbers:

- many_devices: distinct device_id per user, severity 1 at 3 and severity 2 at 5.
- many_ips: distinct ip per user, severity 1 at 4 and severity 2 at 8.
- many_countries: distinct country per user, severity 2 at 2.
- heavy_viewing: doc_view count per user, severity 1 at 60 and severity 2 at 100.
- many_documents: distinct doc_id on doc_view rows per user, severity 1 at 25 and severity 2 at 40.
- violations: violation event count per user, severity 1 at 3 and severity 2 at 10. Because the rule keys on the event, v4 device_limit and velocity violations count here too. No separate flag kind is created, matching v4.2.
- failed_logins: login_failed rows grouped by lowercased email, severity 1 at 5 and severity 2 at 15. The representative user_id is taken from the newest row in the email group using a ROW_NUMBER window ordered by at descending and id descending.
- shared_device: one device_id used by at least 3 distinct students, severity 2. Student membership is accepted from the row role or from a students row for that user_id. The returned user_id is null and the device id is preserved inside detail as device_id together with users, students and count numbers.

Each AbuseFlag includes window_hours filled with the clamped requested window. The Supabase RPC did not return that field and the service layer filled it in. Returning it directly here keeps the Cloudflare API shape identical to the client type without depending on a client-side repair step.

Per-user email and full_name resolution mirrors the reference: values aggregated from the triggering rows first, then students, then users, then an empty string. full_name falls back to the users email before the empty string.

### Error summary

GET /api/staff/error-summary defaults to 168 hours and clamps numeric hours to 1 through 720. Client error rows are grouped in SQL by the first 200 characters of detail message. Each group returns message, count, distinct users, last_at and the path, browser and os from the newest row in the group. The newest-row pick uses ROW_NUMBER partitioned by the grouped message and ordered by at descending and id descending. Results are limited to 50 and ordered by count descending, last_at descending and message ascending.

JSON access uses json_valid and json_extract with a substr bound in SQL, so a malformed detail value groups under an empty message instead of aborting the query where SQLite evaluates the guard as written. See the deviation note on empty messages below.

## Edge cases handled

- Empty tables produce zero counts, a fully keyed documents_by_kind object and empty arrays, not nulls.
- Missing or blank device, ip and country values do not count toward distinct-value abuse rules because trim checks exclude blank strings after null checks.
- A known sampling issue in the reference is preserved intentionally: aggregate identity fields on abuse flags use MAX over row values, which is deterministic enough for display fields but is not a latest-row pick. The newest-row logic is used where identity affects behaviour: failed_logins representative user, error summary latest fields and recent logins ordering.
- Keyset pagination uses id as the cursor and also orders by time first. Clients must pass the last returned id as before_id for the next page, as described by ActivityQuery.
- Search text is trimmed and truncated to 200 characters before escaping. Ampersand and percent signs typed by a user remain literal search text.
- Date bounds are compared as ISO-8601 UTC text. The since parameter is normalised through Date parsing and toISOString, so offsets are converted before comparison. Stored timestamps must therefore keep the toISOString format used across the v5 code. Lexicographic SQLite text comparison matches chronological order when that format is uniform.
- SQLite lower() is ASCII-oriented. Email, path and ip search are ASCII in practice. Non-ASCII full_name search should be treated as best effort until a locale-aware collation is added deliberately.
- Segments are normalised defensively: empty segments are dropped, percent-encoding is decoded when possible and a leading api segment is removed. The documented router behaviour of passing the path after /api remains authoritative.
- Staff authorisation is enforced before method handling for recognised insights paths. Students receive the requireCaller failure for staff routes, and unauthenticated callers receive its 401 path.

## Deviations from the Supabase reference and why

1. Postgres jsonb_build_object and array aggregation became SQLite grouped branches plus TypeScript mapping. This is required by D1 and lets the file return the exact client types, including window_hours and a sanitised detail record, instead of a raw RPC payload.
2. The failed_logins representative user uses ROW_NUMBER ordered by at and id. The reference used an ordered array aggregate by at only. The window version is deterministic on timestamp ties and otherwise semantically equivalent.
3. Error summary latest path, browser and os use a ROW_NUMBER pick. The reference used a lateral latest-row pick. The result is the same, with an explicit id tie-break.
4. Missing or blank client error messages group under an empty string, following the SQL RPC. The in-memory mock substitutes Unknown error. The real backend reference was kept here. c08 or the UI owner should decide whether to display a placeholder for an empty message. Changing the server to Unknown error would be a one-line grouping change, but it would no longer be a faithful port of the RPC.
5. auth.users raw_user_meta_data name resolution became users.full_name. Cloudflare users have no Supabase metadata blob. Staff display names therefore depend on the users table carrying full_name. See the cross-owner notes.
6. Recent logins additionally require that the login_events user_id is not an owner in users for council callers. Migration 104 already added this ownership check on top of migration 103, so this is a port, not a new rule. It protects against a mis-recorded role value on an owner sign-in.
7. The shared activity.ts ownerHiddenSql helper is not used. Its contract returns one fragment for a table alias, but these three tables expose different subject columns: activity_events has role and email, login_events has role without email, and user_devices has neither role nor email. Explicit per-table fragments in this file keep each query correct and reviewable. If c03 later provides per-table helpers with the same semantics, they can replace these fragments mechanically.
8. Stats alerts_open re-runs the abuse computation rather than issuing a separate severity count query. This costs one extra grouped pass over 24 hours of activity, which is small at the stated scale, and guarantees the badge count cannot drift from the Alerts tab logic.
9. Devices listing adds device_id as a secondary sort. The reference specified last_seen descending only. The added tie-break does not change the primary order.
10. Search values longer than 200 characters are truncated rather than rejected. This avoids breaking the existing UI search box while bounding LIKE pattern size.

## Assumptions another owner must confirm

### c01 schema owner

- users must expose at least id, email, full_name and role. This file references u.full_name in recent logins and abuse flag identity resolution. If the column is named differently, those coalesce expressions are the only places to change.
- students must expose user_id, full_name, email and status.
- login_events must expose id, user_id, role, logged_at and the eleven device columns named in v3.2. Ordering by id desc assumes an autoincrement integer id, as in the Postgres bigserial design. If login_events uses a text uuid id, newest-first by logged_at still works and only same-timestamp tie order changes.
- activity_events must expose the columns listed in v3.2, with detail as JSON text and severity as an integer.
- user_devices must expose user_id, device_id, first_seen, last_seen, login_count, last_ip, last_country, browser, os, device_type, screen, language and timezone.
- Indexes needed by these queries: activity_events on at, on user_id with at, on event with at, on device_id, on ip and on id; login_events on logged_at and on user_id with logged_at; user_devices on user_id with last_seen; document_views on viewed_at; documents on kind is optional at this scale but helps documents_by_kind.

### c02 shared http and validate owner

- json(status, body) must add Cache-Control no-store as contracted. This file relies on it for every success response.
- fail(status, message) must throw an HttpError that the router converts through handleError. Validation failures in this file use fail for 400 and 405 responses.
- isUuid must accept the canonical hyphenated UUID form used in path and query parameters.
- likeEscape must escape backslash first, then percent and underscore, for use with ESCAPE single backslash in SQLite. If it escapes in a different order, search patterns containing backslash, percent or underscore will mismatch.

### c03 auth and activity owner

- requireCaller(env, req, roles) must throw 401 when signed out and 403 when the role is not council or owner, and must re-derive role and access on every request per v5.2. This file trusts caller.role for the owner-hiding decision and performs no session or cookie handling itself.
- logActivity and recordLoginDevice writers owned elsewhere must keep storing detail as valid JSON text, timestamps as UTC ISO strings, and role values normalised to student, council or owner. The owner filters in this file depend on those invariants, with the users table membership check as the backstop.

### c04 router owner

- Route modules must be tried in the contracted order and handle must be imported by name. This module returns null for non-insights paths and throws through fail for recognised paths with a wrong method or invalid parameters, relying on the router top-level error handling.
- Segments should be the path after /api split on slash. The defensive normalisation here also tolerates empty segments and a leading api segment during integration.

### c08 client service owner

- portalApi listActivity must send snake_case ActivityQuery parameter names: user_id, event, severity_min, since, search, before_id and limit.
- getAbuseFlags and getErrorSummary must send hours as a plain integer string. Numeric values outside 1 through 720 are clamped server-side and reflected in window_hours for abuse flags.
- The client may pass through PortalStats, ActivityEvent, UserDeviceRow, AbuseFlag and ClientErrorSummary bodies unchanged. No client repair step is required for window_hours, device objects or shared_device device_id, because those are already shaped by this file.

### c09 test owner

- Seed timestamps in e2e fixtures must be uniform UTC ISO strings ending in Z, matching toISOString output. Mixed offsets or space-separated timestamps would break lexicographic window comparisons in D1.
- Seed activity detail values must be valid JSON text. The error summary guard handles malformed rows, but fixtures should still exercise one malformed detail row if that path is tested.
- Verify in D1 that json_valid, json_extract and ROW_NUMBER window functions are available in the deployed SQLite build. They are standard in modern SQLite and expected in D1. If a local wrangler build rejects json_extract on a guarded malformed value, remove the one malformed seed or replace the grouping expression with the same CASE guard already used for null detail.

## Verification status

UNVERIFIED in this headless authoring pass: TypeScript compilation against the parallel c01 through c04 modules, wrangler pages dev behaviour and end-to-end HTTP checks were not run here because the batch environment cannot execute commands or read sibling files. The integrating owner should run the project typecheck, unit tests for shared helpers, and the c09 e2e suite covering staff-only access, student rejection, council owner hiding, activity filters and pagination, device listing, abuse thresholds at each boundary, repeated violation kinds from v4, error summary grouping and the stats fields including alerts_open agreement with the abuse flags route.
