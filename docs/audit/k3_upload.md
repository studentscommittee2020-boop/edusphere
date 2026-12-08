# k3_upload — Staff upload budgets (staffDocuments.ts)

Scope: `functions/_lib/routes/staffDocuments.ts` only. No schema,
migration, test, or other route changes. The export surface
(`handle`) and every existing response shape for under-budget
requests are unchanged.

## What changed

1. **Pre-body size gate made explicit at 52 MiB.**
   `MAX_UPLOAD_REQUEST_BYTES` is now written as `52 * 1024 * 1024`
   (the previous derived value, 50 MiB file cap + 2 MiB multipart
   slack, was numerically identical). The check itself is unchanged
   in position and message: after `requireCaller`/`assertSameSiteWrite`,
   **before** `req.formData()`, a finite declared `Content-Length`
   above 52 MiB returns `413 { error: 'That file is too large. The limit is 50 MB.' }`
   without reading the body. A missing/non-numeric header is treated
   as "no declared length" (NaN) and falls through to the existing
   post-parse size checks.

2. **Per-caller rolling 24-hour upload budget, checked before any R2 work.**
   After the file-size, metadata, `%PDF-` magic and `%%EOF` checks
   pass (so junk never spends the extra query), but before the
   SHA-256 digest, the duplicate lookup and any `LIB.put`, the route
   runs exactly **one** indexed D1 query:

   ```sql
   SELECT COUNT(*) AS doc_count, COALESCE(SUM(file_size), 0) AS total_bytes
   FROM documents
   WHERE uploaded_by = ? AND created_at > ?
   ```

   Bound parameters only (`caller.userId`, cutoff =
   `now - 24h` as an ISO string, the same format this route writes
   into `created_at`). The query uses the existing
   `idx_documents_uploaded_by` index. Limits by role
   (`caller.role`, re-derived from the session on every request):

   | Caller | Max files / 24 h | Max bytes / 24 h |
   |---|---|---|
   | council | 400 | 3 GiB = 3,221,225,472 |
   | owner | 1,200 | 9 GiB = 9,663,676,416 |

   The incoming file counts against the byte budget:
   reject when `count >= maxFiles` **or**
   `totalBytes + incomingBytes > maxBytes` (authoritative
   `bytes.byteLength`, not the client-supplied `File.size`).
   Rejection is `429 { error: 'Daily upload limit reached. Try again tomorrow.' }`
   with **no R2 call, no D1 write, and no activity log**. If the
   budget query itself fails, the route fails closed:
   `500` with the existing upload error message and no R2 put
   (same posture as the pre-existing duplicate-lookup failure).

   Ordering note: because the budget runs before the duplicate
   lookup, an over-budget re-upload of an existing file now returns
   429 rather than 409. Both are pure rejections (no writes, no R2);
   under-budget duplicates still return 409 exactly as before.

3. **Everything else preserved.** Single-part `LIB.put` (never
   multipart), `%PDF-` magic + EOF check, 409 on duplicate
   (including the concurrent-insert rollback guard), rollback of the
   R2 object when the row insert fails, activity logging on success,
   and the delete path (safe-path check, replacement re-check,
   orphan logging) are byte-for-byte the previous behaviour. Delete
   is not budgeted by this task.

The existing e2e uploads (a handful of small files) are far under
both caps, so their flow is unchanged except for the one extra
budget read on the success path.

## Expected cost per scenario (free-plan quotas)

Free-plan context: Workers 100,000 requests/day shared across all
`/api` calls; D1 100,000 row writes and 5,000,000 row reads/day;
R2 10 GB storage, 1M Class A writes, 10M Class B reads/month.
On the free plan, exceeding the Workers/D1 quotas is an outage, not
a bill; only R2 excess can ever bill. "Reads" below counts logical
queries (auth = session+user join in `requireCaller`); row counts
depend on index scans as noted.

| Scenario | Workers requests | D1 reads | D1 writes | R2 |
|---|---|---|---|---|
| **Honest upload, under budget (success)** | Before: 1. After: 1 (unchanged) | Before: auth + duplicate `SELECT` + activity-log lookups (user exists, identity, doc exists). After: **+1 budget `SELECT`** using `idx_documents_uploaded_by`; scanned rows are bounded by that one staff member's document history (hundreds for council), filtered to the 24 h window in SQL. | Before: 1 `documents` INSERT + 1 `activity_events` INSERT (batch) = 2 row writes (plus an occasional sliding-session UPDATE in auth). After: **unchanged, 2**. | Before: 1 Class A PUT, storage += file size. After: **unchanged**. |
| **Over-budget attempt (valid PDF, unique file)** | Before: 1 per attempt, unlimited attempts. After: 1 per attempt (the request itself still counts against the shared 100k/day — see Risks). | Before: auth + duplicate `SELECT` + activity lookups, per attempt. After: auth + **1 budget `SELECT`**; no duplicate lookup, no activity lookups. | Before: 2 row writes per attempt (documents + activity) — a looping compromised account could burn the 100k/day write quota and grow a permanent activity trail. After: **0 writes**. | Before: 1 Class A PUT + up to 50 MiB storage per attempt, unbounded — the R2 bill/outage vector. After: **0 R2 calls, 0 storage**, response 429. |
| **Declared `Content-Length` > 52 MiB** | 1 (unchanged) | Auth only (no session cookie ⇒ `getCaller` returns null with no DB read; a bogus cookie costs one session lookup). No form parsing. | 0 (unchanged, except the pre-existing occasional sliding-session refresh inside auth when a valid old session is presented). | 0 (unchanged). Body is never buffered by this code. |
| **Duplicate file, under budget** | 1 (unchanged) | Before: auth + duplicate `SELECT` (+ activity lookups only on the old 201 path, not taken). After: auth + budget `SELECT` + duplicate `SELECT` = **+1 read**. | 0 (unchanged). | 0 PUTs (unchanged); 409 as before. |
| **Duplicate file, over budget** | 1 | After: auth + budget `SELECT` only (duplicate lookup skipped). | 0 | 0; **429 instead of 409** (intentional cheap-reject precedence, see above). |
| **Invalid file/meta (bad magic, no EOF, oversize part, bad meta)** | 1 (unchanged) | Auth + (for oversize parts) no DB at all. **No budget query**: size/meta/magic checks run first, so invalid junk does not spend the extra read. | 0 (unchanged). | 0 (unchanged). |
| **Delete (unchanged)** | 1 | Row lookup + replacement re-check. | 1 `documents` DELETE + 1 activity INSERT. | 1 Class A DELETE unless replacement exists or path unsafe (then skipped + logged). |

Net effect for honest traffic: one extra indexed read per upload
attempt that reaches the budget check — negligible against the
5M reads/day quota and staff upload volumes (a full council day at
the cap is 400 files). Net effect for a compromised account looping
uploads: D1 writes and R2 operations/storage growth drop to zero
once the daily budget is exhausted; only Workers requests (shared
100k/day cap) and D1 *reads* (auth + budget) are still consumed.

## Risks and known limitations

- **Check-then-act race.** The budget check and the insert are not
  atomic (D1 and R2 cannot transact together, and a reservation row
  would itself burn a D1 write per attempt). Parallel uploads from
  the same account can all pass the check before any insert commits,
  overshooting the cap by roughly (concurrency × 50 MiB / 1 file).
  Honest single-user browsers are unaffected; a deliberate loop can
  exceed the nominal cap somewhat, but each *sequential* attempt
  after inserts land is rejected. Fully closing this needs a
  reservation/counter write in a separate hardening step.
- **Delete refunds the budget.** The specified query counts live
  `documents` rows, so upload → delete → upload cycles reset the
  count/bytes (net storage stays bounded, but each cycle still
  spends one documents INSERT + one DELETE + two activity INSERTs
  and one R2 PUT/DELETE pair). Counting past uploads from
  `activity_events` (`staff_action` with detail action `upload`)
  would close this, at the cost of a second query/table; not done
  here because the task specifies the `documents.uploaded_by`
  query. Worth a follow-up if staff-account abuse is observed.
- **Per-account, not global.** Each council account gets
  400 files / 3 GiB per 24 h and the owner 1,200 / 9 GiB, so a team
  of N compromised council accounts multiplies the aggregate.
  This matches the task per-caller requirement.
- **No Content-Length (chunked) bypass of the pre-body gate.**
  The 52 MiB header check only fires when a length is declared.
  Chunked bodies are still bounded after parsing by `File.size`
  and by the authoritative `bytes.byteLength > 50 MiB` check, but
  the platform multipart parser has already buffered the body by
  then. Residual exposure is bounded by the CPU/memory the platform
  allows per request, which is outside this file's control.
- **Request-flood residual.** Rejecting over-budget attempts still
  costs one Workers request and at least the auth/budget reads, so
  a compromised account can still help burn the shared 100k/day
  request quota with pure 429 traffic. Stopping that needs
  edge-level throttling (WAF/rate-limit rules) or a write-backed
  attempt counter — the latter would itself consume D1 writes and
  was deliberately not introduced here.
- **Index shape.** The query uses the existing single-column
  `idx_documents_uploaded_by`; `created_at` filtering and
  `SUM(file_size)` happen over that caller's index entries/rows.
  A composite `(uploaded_by, created_at)` covering index would
  reduce rows read but is a schema change owned elsewhere and out
  of scope for this file. At staff scale (≤ ~1,200 uploads/day per
  account) the scan is trivial.
- **Fail-closed on budget-query error.** A transient D1 read error
  turns uploads into 500s (with the generic existing message)
  instead of silently allowing unbounded uploads. Reads are the
  most plentiful quota, so this should be rare.
- **Timestamp comparability.** The cutoff is bound as an ISO-8601
  string from `toISOString()`, matching what this route writes to
  `created_at` and the `strftime` defaults in the migration, so
  lexicographic `>` comparison is chronological. Rows with
  malformed timestamps would not match `> cutoff` and would not
  count toward the budget.
- **Boundary semantics.** A file that lands exactly on the byte cap
  (`total + incoming == maxBytes`) is allowed; the next file is
  rejected. The file-count cap rejects when the count *already*
  equals the limit, so the maximum files accepted in a window is
  exactly 400 / 1,200 (subject to the race above).

## Verification

UNVERIFIED: typecheck and e2e were not executed in this headless
batch (no command execution available). By construction the
existing e2e path — a handful of small valid PDFs from a staff
account with no recent uploads — passes the budget (`doc_count`
far below 400/1,200, byte total far below 3/9 GiB) and proceeds
through the unchanged digest → duplicate-check → single PUT →
INSERT → activity-log flow. The new behaviours to cover when tests
run: 413 for declared length > 52 MiB with no body read, 429 with
zero `LIB.put` calls once either cap is reached (council and
owner), and unchanged 201/409/rollback behaviour under budget.
