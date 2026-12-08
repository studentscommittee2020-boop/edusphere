# k4_tracker audit — `src/lib/tracker.ts`

## Scope and verification status

Owned files changed by this task:

- `src/lib/tracker.ts`
- `docs/audit/k4_tracker.md` (this note)

The supplied `src/services/portalApi.ts`, `src/App.tsx` and
`src/pages/DocumentViewer.tsx` were read as context. No server
`/api/track` handler was supplied, and this is a headless batch with
no command execution, so runtime counts and typecheck/test results
are **UNVERIFIED** here; the cost figures below are a labelled model,
not measurements. No test was deleted or altered (tests are outside
the two owned files).

## What changed

| Area | Before | After |
| --- | --- | --- |
| `page` events | `trackPage(path)` sanitised and queued a `page` event on every route change | `trackPage(_path)` is a cheap no-op. Signature retained so existing callers compile. It installs no flush work and enqueues nothing. |
| `consent` events | A generic `track({ event: "consent", ... })` was queued/sent like any other event | `consent` is dropped at the generic `track()` boundary before `ensureCore()`/enqueue, so no caller can reintroduce it through `track()` |
| Generic `page` events | `track({ event: "page", ... })` was queued/sent | Also dropped at the same `track()` boundary, before any queue work |
| Kept events | `doc_open`, `doc_close`, `violation`, `client_error`, `logout` (and any other pre-existing generic event types) | Unchanged, apart from the flush/retry/offline rules below. Other generic event types were deliberately not whitelisted away, to avoid silently breaking existing callers that are not in the supplied context; only the instructed `page`/`consent` removal was made |
| `client_error` volume | At most 20 captured errors per page load | At most **5** per page load (`ERROR_CAP_PER_PAGE: 20 -> 5`) |
| `client_error` deduplication | Repeated `message\|source\|line` within 60s ignored; dedupe map capped/pruned as before | Unchanged |
| Periodic flush | Every 5s | Every **30s** (`FLUSH_INTERVAL_MS: 5000 -> 30000`) |
| Visibility/pagehide flush | `visibilitychange` to hidden and `pagehide` flushed promptly | Unchanged (still calls `flushTracker()`), subject to the empty/offline checks below |
| Empty queue | `flushTracker()` returned without calling `trackEvents` | Unchanged, and now explicitly part of the before/after cost (idle tabs already cost 0 requests) |
| Offline | Flush attempted `fetch` even when the device reported offline | `flushTracker()` checks `navigator.onLine` before every batch. While offline it sends nothing and retains the bounded queue for a later flush. This applies to interval, visibility, pagehide and `logout` flushes alike |
| Failed flush retry | A failed batch was requeued and retried on the next flush indefinitely (every 5s while the queue stayed non-empty) | Each queued event carries a `retryCount`. A failed batch is requeued with `retryCount + 1` only if `retryCount < 1`; i.e. one initial attempt plus **at most one retry on a later flush**, then the event is dropped. Successful batches continue to drain in batches of at most 25 |
| Signed-out sending | Tracker had no auth-state check; `page` tracking also ran on public/signed-out routes | See “Signed-out decision” below. Client-side bulk from signed-out/public routes is removed by the `page`/`consent` elimination and the lower `client_error` cap; zero D1 writes for anonymous callers additionally requires the server precondition stated there |
| Device/session identity | `clientInfoForFlush()` called `getClientInfo()` and passed the resulting device/session `ClientInfo` to `trackEvents` on each flush | Unchanged. Device-id/session-id cookie behaviour in `src/lib/device.ts` was not touched and no extra request is introduced to read it |

Intentionally unchanged, to avoid regressing honest students:

- Every previous export and signature: `TrackDetailValue`, `TrackDetail`,
  `flushTracker`, `track`, `trackPage`, `trackViolation`, `trackDocOpen`,
  `trackDocClose`, `initTracker`, `installViewerGuards`.
- Input sanitisation, control-character stripping, dangerous-key
  filtering, path/doc-id/detail length caps.
- Email/bearer-token scrubbing of captured error messages/stacks.
- Violation rate limiting (same kind at most once per 10s, map capped as before).
- Viewer guards and their `violation` reporting.
- `logout` still attempts an immediate flush when queued (subject to the
  new offline rule), because it must be sent while the session it reports
  is still valid.
- Batch size (25), flush timeout (10s), queue bound (200) and the
  `keepalive` behaviour inside `portalApi.trackEvents`.

## Signed-out decision

The tracker module cannot reliably know that the user is signed out:

- It imports only `getClientInfo` and `trackEvents`. Auth state lives in
  `AuthContext`; no supplied code exposes a JS-readable signed-in flag to
  this module (`App.tsx` uses `sessionStorage` only for the device-limit
  warning).
- `portalApi` documents `es_session` as a same-origin cookie credential
  sent by `fetch(..., { credentials: "same-origin" })`; the tracker never
  reads it. A `document.cookie` probe was rejected: a session cookie may
  not be script-readable, and after a reload with a still-valid session
  such a probe would look the same as a signed-out load, so gating on it
  would either do nothing useful or suppress legitimate signed-in
  `doc_open`/`violation`/`client_error` events.
- The remaining client-side signed-out surface is bounded rather than
  eliminated: `page` and `consent` (the events generated by ordinary
  public-route visits) are never queued, `client_error` is capped at 5
  distinct events per page load, and `doc_open`/`doc_close`/`violation`
  are only produced by the authenticated viewer/guards in the supplied
  `DocumentViewer`.

**Server precondition (outside this file, UNVERIFIED):** for anonymous
cost to be exactly zero D1 writes, `/api/track` must reject or ignore
requests without a valid session *before* any D1 insert, and should
rate-limit the endpoint itself. Client-side caps cannot secure the
endpoint against a direct caller, and `portalApi.trackEvents` does not
itself check authentication. If the server accepted anonymous events,
the residual client bound after this change is at most 5 accepted
`client_error` rows per page load (plus any non-`page`/`consent` generic
events a caller explicitly queued), instead of the former route-by-route
`page` volume plus up to 20 errors per load.

## Cost model

Definitions and assumptions:

- One request = one `POST /api/track` batch. `tracker.ts` batches at most
  25 events; `portalApi.trackEvents` may split further if a batch would
  exceed its body-size limit, so request counts are given as a range
  where timing matters.
- D1 writes are modelled as **one activity row per accepted event**.
  The server handler was not supplied, so this is an assumption to
  verify, not a measured fact. A retry after a timeout whose first
  attempt actually reached the server could duplicate a row (see Risks).
- Batches already cost 0 requests when the queue is empty, both before
  and after; the savings are in event volume, coalescing (5s -> 30s)
  and retry/offline attempts, not in idle tabs.

### Scenario A — typical signed-in study session

Assumptions per session: 12 route/`page` events, 1 `consent`, 5 documents
opened and closed (5 `doc_open` + 5 `doc_close`), 1 `violation`,
1 distinct `client_error`.

| Metric | Before | After |
| --- | --- | --- |
| Events queued | 25 (12 page + 1 consent + 10 doc + 1 violation + 1 error) | 12 (10 doc + 1 violation + 1 error) |
| Modelled D1 writes | 25 rows | 12 rows (**-52%**) |
| Requests, perfect coalescing floor | 1 (`ceil(25/25)`) | 1 (`ceil(12/25)`) |
| Requests, spaced-action upper model (each burst isolated by more than the flush interval) | up to 25 | up to 12 |

The floor is unchanged for a single short session because both totals fit
in one 25-event batch; the real saving depends on burst spacing. Events
occurring 5–30s apart are flushed separately under the old interval but
coalesce under the new one, and the 13 removed `page`/`consent` events can
never become rows at all.

### Scenario B — 2,000 such sessions (peak-cohort scale illustration)

Scaling Scenario A by 2,000 sessions (an illustration of order of
magnitude against the shared 100,000 requests/day and 100,000 D1
writes/day free-plan quotas, not a forecast):

| Metric | Before | After |
| --- | --- | --- |
| Modelled D1 writes/day from tracker | 50,000 rows | 24,000 rows (**26,000 fewer, -52%**) |
| Requests/day, perfect-coalescing floor | 2,000 | 2,000 |
| Requests/day, spaced-action upper model | up to 50,000 | up to 24,000 |

Under the spaced-action model the tracker alone could have consumed
about half the shared daily request quota before, and about a quarter
after — before counting sign-in, library, document and staff calls.
Actual usage will sit between the floor and upper model depending on
dwell time, navigation speed and phone visibility changes; the 30s
interval and removal of `page` events move it toward the lower end.

### Scenario C — idle signed-in tab, 30 minutes, no navigation/errors/documents

| Metric | Before | After |
| --- | --- | --- |
| Requests | 0 (empty-queue guard) | 0 (empty-queue guard) |
| D1 writes | 0 | 0 |
| Local timer wakeups only | 360 | 60 |

No network saving is claimed here; the old code already avoided sending
empty batches.

### Scenario D — signed-out/public page load (`/login`, `/privacy`)

| Metric | Before | After |
| --- | --- | --- |
| Queueable events on a plain load with no errors | 1 `page` per route (+1 `consent` if emitted) | 0 |
| Queueable events with an error storm | up to `page`/`consent` + 20 distinct `client_error` | up to 5 distinct `client_error` |
| Requests on a plain load | 1 batch on interval/visibility/pagehide flush | 0 |
| D1 writes | Server-dependent (see Signed-out decision) | 0 only if `/api/track` rejects anonymous before insert; otherwise at most the ≤5 residual error rows per load |

Repeated anonymous loads are the endpoint-abuse case: the client bound
is per page load, so server authentication-before-write and server-side
rate limiting remain mandatory and are not claimed as done by this file.

### Scenario E — error storm on a signed-in page

Deduplication is unchanged: repeats of the same
message/source/line within 60s are neither queued nor counted toward
the per-load cap.

| Metric | Before | After |
| --- | --- | --- |
| Distinct `client_error` events queued per page load | at most 20 | at most 5 |
| Queued events | ≤20 | ≤5 |
| Requests if all queued events flush together | 1 batch by count (size splits still possible in `portalApi`) | 1 batch by count (size splits still possible) |
| Attempts under a persistent failure | retried every 5s indefinitely while queued (≈720 interval attempts in an hour, plus visibility/pagehide attempts) | initial attempt + at most 1 retry per event, then dropped (≤2 attempts/event; ≤5 events in this scenario) |
| Modelled D1 writes if accepted once | ≤20 rows | ≤5 rows |

### Scenario F — one-hour outage / weak connection

| Metric | Before | After |
| --- | --- | --- |
| Online, server keeps failing/timing out | Failed batch requeued forever; interval attempts every 5s, i.e. up to ≈720 attempts/hour for a non-empty queue, plus visibility/pagehide attempts | Each event attempted at most twice (initial + one later retry), then dropped; subsequent intervals send nothing for that batch |
| Device offline (`navigator.onLine === false`) | `fetch` attempted on every flush (wasting phone radio/battery even if it never reaches the edge) | 0 send attempts while offline; queue retained up to the 200-event bound for the next online flush |
| D1 writes | 0 if the server fails before writing; duplicates possible if an attempt timed out after the server had already written, repeated without bound | Same duplicate caveat, but bounded by the single retry |

### Scenario G — document viewing (the events that are kept)

Assumptions: 5 documents opened/closed, no violations/errors, plus the
route changes needed to reach them counted in Scenario A are excluded
here to isolate viewer telemetry.

| Metric | Before | After |
| --- | --- | --- |
| Events | 5 `doc_open` + 5 `doc_close` = 10 | 10 (unchanged) |
| Modelled D1 writes | 10 rows | 10 rows |
| Requests | Bound by the 5s interval (open/close usually in separate windows → up to 10 small batches) | Bound by the 30s interval plus the retained visibility/pagehide flush (tab switch/close still flushes promptly; otherwise up to 10 small batches if actions are minutes apart) |

This scenario is intentionally not “saved” by deleting viewer telemetry:
`doc_open`/`doc_close` remain the abuse/activity signal for the library.

## Risks and follow-ups

- **Lost page/consent telemetry (product/legal, needs owner awareness).**
  The activity timeline will no longer receive `page` or `consent` events
  from the browser tracker. Navigation funnels must not be built on this
  endpoint. If `consent` was the legal record of banner/terms choices,
  that record must exist server-side on the actual accept action; the
  tracker was never a reliable consent record in any case. Verify where
  consent is persisted before relying on its absence.
- **Server precondition for anonymous D1 writes.** As detailed above,
  zero anonymous D1 writes depends on `/api/track` authenticating before
  insert, which is outside the owned files and **UNVERIFIED** in this
  note. This is the main residual abuse path: a direct caller bypasses
  every client cap.
- **Telemetry delay/loss window grows from 5s to 30s.** While the tab
  stays visible, events can now wait up to ~30s. Visibility/pagehide
  flushes still cover tab switches and closes. A hard kill of the tab or
  browser before `pagehide` can lose up to that window of queued
  telemetry (previously up to ~5s). `doc_close` from an in-app navigation
  is not flushed immediately (only `logout` is), so it may wait for the
  interval unless the tab is hidden/closed.
- **Retry-once can drop real abuse signal during an outage.** A
  `violation`/`doc_close` queued during an outage longer than one
  subsequent flush will be discarded after its second failed attempt
  instead of being delivered when connectivity returns. This is the
  deliberate quota-protection trade-off; the 200-event queue bound also
  drops oldest events first under a large offline backlog.
- **Offline + unload interaction.** The rule “never send when offline”
  overrides the pagehide flush: events queued while offline and then
  unloaded are lost. `navigator.onLine` can also report false positives
  on some networks/browsers; affected events are delayed, not dropped,
  unless the page unloads first or the retry bound is exhausted after
  coming back online.
- **Possible duplicate after timeout.** The 10s flush timeout cannot
  tell “server never received it” from “server wrote it, response was
  lost”. The single retry can therefore duplicate an accepted event if
  the server has no idempotency/dedupe for tracker batches. The bound
  is now at most two attempts per event, down from unbounded, but
  server-side dedupe is **UNVERIFIED**.
- **`trackEvents` swallow behaviour limits retry detection.**
  `portalApi.trackEvents` catches fetch errors internally and does not
  surface HTTP status to the tracker, so in production a retry is
  triggered mainly by a throw/timeout from that layer, not by a 401/429/5xx
  response body. The retry bound still caps attempts, but server-side
  rejection of anonymous/over-quota batches will look like “success” to
  this module and simply stop being requeued — which is the desired
  cost outcome.
- **Generic `track()` remains pass-through for other event types.** Only
  `page`/`consent` are filtered, per the task. If the owner later decides
  the endpoint should accept exactly
  `doc_open, doc_close, violation, client_error, logout`, that whitelist
  should be applied deliberately (and in step with the server), not
  assumed here.
- **Shared-device behaviour.** No auth or identity state is stored by
  this module beyond the existing device/session `ClientInfo` read via
  `getClientInfo()` at flush time; the removed events carried no
  per-student data beyond what the kept events already carry. Removing
  `page` events reduces cross-student contamination of the activity
  timeline on shared phones.

## Suggested verification (not run in this batch — UNVERIFIED)

- Typecheck/build the app; confirm `trackPage("/x")` and
  `track({ event: "page" })` / `track({ event: "consent" })` produce zero
  `trackEvents` calls even after timers advance and `flushTracker()` runs.
- Fake-timer check: no flush at 5s with a queued kept event; flush at 30s;
  visibility-hidden/pagehide still flush early.
- Offline check: with `navigator.onLine === false`, interval/manual flush
  makes no `trackEvents` call and retains the queue; back online, the next
  flush delivers it once.
- Retry check: `trackEvents` rejecting twice → exactly two attempts for a
  batch, then a third flush sends nothing for it; rejecting once then
  succeeding → delivered on the retry flush.
- Error-cap check: six distinct errors in one page load queue at most
  five; a repeated identical error inside 60s is deduplicated as before.
- Confirm on the server (separate task) that unauthenticated
  `POST /api/track` performs no D1 write and is rate-limited.
