# Audit note — k1_track: harden POST /api/track

Scope: `functions/_lib/routes/track.ts`, `functions/_lib/env.ts` (this note).

## Why

On the Cloudflare free plan the binding limits are request/D1 quotas, not
money: 100,000 Worker requests/day shared by every `/api` call, and D1
100,000 rows written / 5,000,000 rows read per day. Each POST /api/track
used to spend D1 writes before it stored anything (a D1-backed IP attempt
row on every request, a second one per authenticated request), and
anonymous callers could store `page` / `client_error` / `consent` rows.
An unauthenticated flood therefore burned the shared daily D1-write quota
even though telemetry is the least important data on the site. This change
makes anonymous traffic write-free, makes rate limiting write-free, and
puts every cheap rejection in front of the first DB access.

## Behaviour contract (after)

Order inside the handler — everything before step 7 touches no DB:

1. Route segment and method: non-`track` → `null` (fallthrough, unchanged);
   non-POST → `405 { error: 'Method not allowed' }` (unchanged).
2. Kill switch: `env.TRACK_ENABLED === '0'` → `200 { ok: true, accepted: 0 }`
   immediately, no CSRF/body handling, no DB access, no budget spend.
   Only the exact string `'0'` disables; unset/any other value is on.
3. CSRF same-site rule (`assertSameSiteWrite`, unchanged): failures are
   `403`, as before.
4. Body cap 16 KB (was 32 KB): declared `Content-Length` over the cap →
   `413` with the existing `payload_too_large` code; `readJson` enforces
   the same 16 KB cap on streamed bytes, so chunked bodies cannot bypass it.
5. JSON parse (object only) and events-shape validation:
   `events` must be an array of at most 25 → otherwise `400`, as before.
   Steps 3–5 reject without consuming rate budget and without any DB call.
6. Per-IP in-memory budget: 600 validated requests/hour/key, consumed
   before the first DB access. Over budget → `429` with the existing
   `RATE_LIMIT_ERROR` message, having spent zero DB reads or writes.
7. Session re-derivation (`getCaller`, unchanged semantics: valid session,
   user, student status and access code re-checked every request).
   - No caller (no cookie, invalid, revoked, disabled, expired code) →
     `200 { ok: true, accepted: 0 }`. Nothing is stored; no document
     lookup, no activity write, no per-user budget spend — and no error
     is returned just for being anonymous.
   - Caller present → per-user in-memory budget: 60 requests/hour.
     Over budget → `429` (session reads already spent, nothing else).
8. Filtering: only `doc_open`, `doc_close`, `violation`, `client_error`,
   `logout` are candidates. `page` and `consent` (and unknown event names,
   non-object events) are dropped and counted in no row. Severity remains
   server-side (`violation` = 1, else 0); paths/details/device facts are
   cleaned by the existing helpers; document ids are kept only when the
   document exists (one bound-parameter `IN` query over the distinct ids
   of kept candidates only, skipped entirely when there are none).
9. Storage: at most one `logActivity` call — i.e. one `DB.batch` — per
   request, at most 25 rows. Response is the unchanged
   `200 { ok: true, accepted: <stored rows> }`.

Compatibility notes:

- All response shapes/codes the client and the 155-check script rely on are
  preserved for authenticated callers: `405`, CSRF `403`, body `413`,
  shape/JSON `400`, over-limit `429`, success `accepted` counts of stored
  events. Two intentional count changes: anonymous stored rows are no
  longer counted (always `accepted: 0`), and authenticated `page`/`consent`
  events are no longer counted. Unknown/skipped events behave as before.
- The `handle` export is unchanged; `Env` only gains the optional
  `TRACK_ENABLED?: string` (backwards compatible). No other file changes:
  the session loader already returns null before querying when no cookie
  is present, and `logActivity` already batches.
- The old D1-backed attempt recorder is no longer imported or called from
  this route, in any path.

## Cost per scenario — before vs after

Unit notes: every HTTP request that reaches the Function costs 1 Worker
request before and after (the 100k/day free quota is spent at the edge;
no handler can refund it). The difference is downstream amplification:
D1 writes (rows written ≈ attempt-recorder inserts + activity rows),
D1 reads (queries/rows for session, document and activity internals),
and CPU. This route touches no R2 before or after. `getCaller` reads are
identical in both columns: 0 queries with no cookie; 1 session-join query
for a bad/revoked cookie; up to 3 queries for a valid student; plus its
pre-existing occasional sliding-session `UPDATE` (only for a fully valid
caller, unchanged by this task, so "zero writes" below refers to all
tracking/rate-limit work this route performs).

| Scenario (1 request) | Before: D1 writes | After: D1 writes | Before: D1 reads | After: D1 reads |
| --- | --- | --- | --- | --- |
| Kill switch on (new) | n/a (no switch) | 0 | n/a | 0 |
| Method/CSRF reject | 0 | 0 | 0 | 0 |
| Oversize / bad JSON / bad shape | 1 (IP attempt row, written before body read) | 0 | 0 | 0 |
| Anonymous, no cookie, valid batch | 1 + up to 25 activity rows | 0 | doc-title query if doc ids present; doc-exists checks inside logging | 0 |
| Anonymous, invalid/revoked cookie | 1 + up to 25 activity rows | 0 | session reads + as above | session reads only |
| Authenticated, `page`/`consent` only | 2 + N dropped-type rows stored | 0 | session + doc-title query + logging checks | session only |
| Authenticated, K kept events (K ≤ 25, P page/consent dropped) | 2 + (K+P) rows in 1 batch | K rows in 1 batch | session + doc title + logging checks (user/doc existence, identity) | session + doc title (kept ids only) + same logging checks for K rows |
| Over per-IP budget | 1 attempt statement per check until 600/hr | 0 | attempt count subqueries | 0 (rejected pre-DB) |
| Over per-user budget | 1500/hr D1-backed | 0 | session reads | session reads only |

Flood arithmetic (illustrative bounds, not measurements):

- 100,000 anonymous no-cookie requests in a day: before, ≥100,000
  attempt-row writes — the entire daily D1-write quota, before counting
  any activity rows (up to 25/request), so legitimate D1 writes site-wide
  would start failing. After: 0 D1 reads and 0 D1 writes from this route;
  the cost is the unavoidable 100,000 Worker requests themselves, capped
  per IP at 600 validated requests/hour before pre-DB `429`s.
- One authenticated account looping kept events: before, 2 attempt writes
  per request up to the old 1500/hr user cap, plus up to 25 activity rows
  per admitted request. After: at most 60 admitted batches/hour for the
  account (≤1,500 stored rows/hour at the 25-event cap); every further
  request is a `429` whose only DB cost is the session re-derivation reads.
- Honest peak bound: 2,000 students × 60 requests/hour is the per-user
  ceiling (120,000/hour), but the shared 100,000 Worker requests/day
  across all API routes binds long before that; stored rows per admitted
  request remain capped at 25, and the typical tracker batch is far
  smaller and coalesced over its 5-second flush.

## Risks and residual exposure

- In-memory budgets are best-effort per isolate. Pages Functions run many
  isolates/versions; counters do not merge across them and reset when an
  isolate is recycled. An attacker distributed across isolates can exceed
  the nominal 60/600 per hour. This is accepted by design: the hard
  guarantees are "anonymous = zero writes" and "limiting costs no D1
  write", not exact global rate enforcement.
- The map is bounded at 10,000 buckets with periodic (≤60 s) expiry
  cleanup and oldest-first eviction. Under a many-IP flood, eviction can
  reset a live bucket early — an attacker rotating IPs mostly spends their
  own freshness, but co-NAT honest users sharing an evicted bucket also
  regain budget sooner. Memory safety was prioritised over exactness.
- Fixed windows start at each key's first counted request, so up to
  2× the nominal limit can pass across a window boundary (e.g. 60 at the
  end of one hour + 60 at the start of the next). Fine for telemetry.
- Honest-use tightness: the 60/hour per-user budget counts every
  validated authenticated request, including `page`-only flushes that
  store nothing (plain "60 requests per hour" reading of the requirement).
  A page-heavy student session could exhaust it and lose telemetry —
  portal/exam access is unaffected, since only this route returns `429`.
  If telemetry gaps appear, the follow-up owner decision is to count only
  storing requests or raise the limit; this change follows the stated
  numbers exactly. Similarly, >600 validated tracking requests/hour from
  one shared campus NAT IP will `429` tracking for the rest of that
  window (telemetry-only impact), and requests with no usable
  cf-connecting-ip share the single `unknown` bucket, as before.
- 16 KB is half the previous cap. Real tracker batches (≤25 events,
  client-side detail truncation) should fit, but a pathological batch of
  25 maximum-size error events could now `413` where it previously
  passed. Monitor `413`s on this route; remedy would be a client-side
  batch split or a cap revisit, not a silent raise here.
- Telemetry loss is intentional but real: anonymous `client_error`s on
  pre-login pages, and all `page`/`consent` activity rows (authenticated
  too), are no longer recorded. Staff activity views lose those signals;
  `doc_open`/`doc_close`/`violation`/`client_error`/`logout` remain.
- Kill-switch placement is a deliberate decision: with
  `TRACK_ENABLED='0'` the route answers `200/0` before the CSRF rule and
  before reading the body. That is safe only because the response stores
  nothing and touches no DB; operators must set the exact value `0` in
  the Pages environment for the affected environment. Any other value
  (including empty) leaves intake on.
- Remaining per-request costs after hardening: a cookie-bearing request
  always pays session re-derivation reads, and stored batches still pay
  `logActivity`'s internal existence/identity reads (cached per distinct
  user/document within the call) in addition to the document-title query.
  Reducing those duplicates would require changing the shared logging
  contract used elsewhere; out of scope here.
- Malformed floods no longer consume IP budget (they are rejected by the
  cheap checks first, unlike the old pre-body D1 accounting). They still
  cost one Worker request and up to 16 KB of parse CPU each, but no DB
  work and no quota that matters.

## Verification

UNVERIFIED: this note was produced in a headless batch with no command
execution, so no typecheck, unit test, or end-to-end run is claimed.
Before deploy, run the project typecheck and tests, the 155-check
script, and confirm against a stubbed DB: (a) anonymous valid and
cookie-bearing invalid requests return `200 {ok:true,accepted:0}` with
zero INSERT/UPDATE statements and no activity rows; (b) authenticated
`page`/`consent` batches return `accepted:0` and write nothing;
(c) authenticated kept batches return the stored count with exactly one
batch write; (d) the 61st authenticated request in an hour and the
601st validated request per IP in an hour return `429`; (e)
`TRACK_ENABLED=0` returns `200/0` with zero DB calls; (f) a body over
16 KB returns `413` with zero DB calls.
