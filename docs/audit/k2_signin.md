# Audit note — k2_signin: bound the D1 write cost of POST /api/auth/signin

Scope of this change: `functions/_lib/routes/auth.ts` only, plus this
note. No other file was changed, no test was deleted or edited, and
the shared ledger helper in `functions/_lib/auth.ts` keeps its
existing boolean signature and call sites, so no caller outside this
route needs a change.

## What changed

1. **A 429 writes nothing.** All rate limits are now evaluated with
   read-only counts before the first ledger insert, in the order
   `ip|email`, then `ip`, then per-email failures. The checks
   short-circuit, so the common saturated case (one ip|email pair
   already over its limit) costs exactly one indexed count read and
   then returns 429. The catch block logs only 401 responses;
   previously every 429 also produced a `login_failed` activity row
   (plus, when the user id was not yet known, an extra user lookup),
   which let a flood write one activity row per rejected request
   forever.
2. **Two ledger keys instead of three.** Attempts are recorded only
   under `ip|email` (10/hour) and `ip` (30/hour), through the
   existing conditional-insert helper, which still inserts only
   while under the limit and is still attempted in order, stopping
   at the first refusal. The bare per-email ledger key is gone.
3. **Per-email protection moved to the activity table.** Before any
   credential is verified, one indexed count of `login_failed`
   activity rows for the email in the last hour refuses the request
   with 429 at 20 or more. A distributed attack on one known account
   therefore still hits a hard per-email ceiling, now without
   spending a ledger write on every probe.
4. **Fewer failure rows.** A `login_failed` activity row is written
   only when the email belongs to an existing user, and only for
   the first three attempts from an (ip, email) pair in the hour.
   The count comes from the `ip|email` precheck read already made
   for limiting, reused as the cap counter, so the normal failure
   path needs no second query. When the main lookup already proved
   the email unknown, the failure path also skips its former repeat
   lookup. Pre-ledger bot_check failures (Turnstile configured,
   token rejected before the ledger runs) fall back to counting the
   `login_failed` rows already stored for that email and device IP
   (or the ledger count when the device carried no IP).
5. **Validation stays first.** Body size cap, JSON shape, email and
   secret validation still run before the first D1 call, as before.
   The Turnstile pre-read that bounds outbound verify calls is
   unchanged; only its 429 now stops making an activity write.

Unchanged, deliberately: every status code and message (generic 401,
generic 429, 403 device_limit, 500 on configuration or ledger
failure), Turnstile fail-closed verification including the hostname
check, the dummy PBKDF2 timing equalization on 401, staff password
verification, access-code-before-name ordering, the superseded-code
rule, all account re-derivations after writes, device policy,
session minting and cleanup, and the success responses and cookies
for students and staff. All SQL continues to use bound parameters
only; the three new counts are single-table SELECT statements.

## Cost model

Counts below are D1 rows written by the sign-in guard itself
(ledger inserts and `login_failed` activity inserts), per request.
Writes made only after valid credentials (session, login device,
student touch) are identical before and after and are noted apart.
Reads are guard statements; re-derivation reads common to both
versions are excluded. Each attempt is always one Worker request —
that quota is spent by request count whatever the handler does.

| Scenario | Before: writes / request | After: writes / request | Guard reads after |
| --- | --- | --- | --- |
| Malformed or oversize body, bad email/secret shape | 0 | 0 | 0 (validation precedes D1, as before) |
| Turnstile configured, IP bucket already exhausted (429) | 1 activity row, indefinitely | 0 | 1 count read |
| Flood from one saturated ip\|email pair (429) | 1 activity row per request, indefinitely, plus a user lookup read | 0 | 1 indexed count read |
| Flood rotating emails from one saturated IP (429) | 2 (new ip\|email ledger row + activity row) per request | 0 | 2 count reads |
| One email at 20 logged failures in the hour, any source IPs (429) | 3 (two ledger rows + activity row) per request once the first two keys passed | 0 | up to 3 count reads (fewer when an earlier key already refuses) |
| Wrong credentials, known user, attempts 1–3 from this ip\|email | 4 (3 ledger + 1 activity) | 3 (2 ledger + 1 activity) | 3 precheck counts, then the usual auth reads |
| Wrong credentials, known user, attempts 4–10 from this ip\|email | 4 | 2 (ledger only) | 3 precheck counts; no activity write |
| Wrong credentials, unknown email (probing) | 4 (3 ledger + 1 anonymous activity row) | 2 (ledger only) | 3 precheck counts; no activity row and no repeat lookup |
| Staff wrong password | 4, then 1 per later flooded request via the 429 log | 3 for attempts 1–3, 2 after, 0 once limited | as above |
| Successful sign-in (student or staff) | 3 ledger writes + unchanged success writes | 2 ledger writes + unchanged success writes | 3 precheck counts before verification |

Net effect on an honest failed attempt: one fewer ledger write
(the dropped bare-email key), and one fewer activity write from
the fourth attempt on. Net effect on a flood: writes drop to zero
regardless of which limit refuses, and stay zero for the rest of
the hour instead of scaling with request volume. The price is up
to three extra indexed count reads per allowed attempt (the
prechecks duplicate the counts that the conditional ledger inserts
perform internally). Reads are the comparatively plentiful quota
(5,000,000 rows/day against 100,000 written rows/day, and each
count scans only index entries inside a one-hour window capped at
10, 30, or 20-plus rows), so trading one write for a few bounded
reads is the right direction on the free plan.

Because the per-email ceiling now counts logged failures and
logging is capped at three per (ip, email), reaching 20 requires
at least seven distinct source IPs for a known account — a single
IP is already stopped by the stricter 10/hour ip|email limit, and
unknown-email probing never creates the failures that would count
here, while remaining capped by both ledger keys.

## Risks and residual exposure

- **Index dependence (verify before relying on the read cost).**
  The counts assume usable indexes on
  `login_attempts(key, attempted_at)` and on the activity table by
  email (ideally `(email, event, at)`). The schema lives outside
  this change, so this is UNVERIFIED here: run EXPLAIN QUERY PLAN
  for the three count statements on staging. Without those indexes
  the per-email count degrades to a scan and reads, not writes,
  become the problem.
- **Email casing in stored activity rows.** The per-email count
  matches the normalized (lowercased) submitted email against the
  stored activity email with plain equality so the index can be
  used. Rows are written with the resolved account email, so this
  holds when account emails are stored lowercased, as sign-in
  creates them. Legacy rows stored with mixed case would be
  undercounted, weakening only the per-email ceiling; the two
  ledger limits still apply. Using `lower(email)` instead would
  need an expression index to stay cheap.
- **Narrow race between precheck and ledger insert.** Two
  concurrent requests can both pass the read-only prechecks. The
  conditional inserts then act as the atomic guard: the first key
  refuses without writing, but if the *second* key refuses after
  the first inserted, that one request returns 429 having written
  one ledger row. Counts still cannot exceed the limits by more
  than the racing surplus, and the following requests refuse on
  the first read with no writes.
- **Visibility trade-off.** Attempts 4–10 from one ip|email and
  every unknown-email attempt no longer appear in the Activity
  tab; they exist only as ledger rows keyed by ip|email. Staff
  investigating a slow distributed probe lose per-attempt rows by
  design — that row volume was exactly the write cost being
  removed.
- **Shared-IP ceiling retained.** The 30/hour ip limit counts
  successes as well as failures and is unchanged, as specified.
  Students behind one carrier NAT or a shared device pool during
  an exam-start spike can still reach it; the dropped per-email
  ledger key does help here, since successful sign-ins no longer
  consume a per-email attempts budget, only the failure count
  matters for that ceiling.
- **bot_check logging.** When Turnstile is configured, token
  failures never reach the ledger, so their cap relies on counting
  already-stored failure rows for the same email and device IP.
  Repeated tokenless requests still cost one local reject each
  (no outbound call is made for a missing token), and token-bearing
  probes remain bounded by the IP bucket read — but that bucket
  only fills from ledger-recorded attempts, a pre-existing
  property of the unchanged Turnstile ordering.
- **Request quota is not solved by this change.** A flood still
  spends one Worker invocation per request until the daily
  free-plan request cap, and each refusal still spends one to
  three indexed reads. Stopping request-volume exhaustion needs
  an edge rule (WAF/rate-limiting rule in front of `/api/auth/*`)
  outside this file.
- **Retention must cover the window.** The per-email ceiling sees
  only rows retained for the last hour. Ledger rows are purged on
  a 24-hour horizon in the shared auth module; activity retention
  was not verified here (UNVERIFIED). If activity rows were pruned
  faster than one hour, the ceiling would undercount.
- **Configuration failure behaviour.** If a precheck count itself
  fails (storage error), sign-in fails closed with the existing
  generic 500, matching how ledger failures were already handled;
  limits are never silently skipped.

## Verification

UNVERIFIED: typecheck and test execution. This batch runs without
command execution, so no compiler or test output was captured for
this change; no pass is claimed. The expected checks when the suite
runs are: a saturated ip|email request returns 429 with zero
recorded writes; the fourth failure from one ip|email writes no
activity row; an unknown email writes no activity row; 20 seeded
recent failures for an email return 429 before verification with
no writes; and a correct student and staff sign-in behave exactly
as before.
