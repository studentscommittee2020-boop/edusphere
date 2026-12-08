# p2_core audit — core helpers, sign-in, terms, track

Status: done + UNVERIFIED. This was a headless batch (no commands could be run), so no unit test, typecheck or e2e output was captured; every behaviour claim below is by reading the supplied sources and tests, and the integrator must run the checks listed under Risks.

## Changed

1. functions/_lib/http.ts — compressed the bounded body reader and handleError while keeping the streaming byte cap, statuses, codes and messages identical.
2. functions/_lib/validate.ts — tightened normalizeEmail/cleanString/intInRange/oneOf to the same checks in fewer lines, preserving every test-pinned rejection.
3. functions/_lib/crypto.ts — merged the two base64 decoders into one and compressed verifyPassword/hashPassword, keeping PBKDF2 parameters, code alphabets and the timingSafeEqual loop unchanged.
4. functions/_lib/routes/auth.ts — deduplicated the existing/raced-user evaluation into evaluateForSignin, inlined the impossible empty-lookup branch, and added the one allowed behaviour change: a group code (max_students null or > 1) is refused with the generic 401 and a login_failed row with detail.reason 'superseded_code' when a different active, unexpired personal code (max_students = 1) is bound to the same email; deactivated/expired personal codes do not block.
5. functions/_lib/routes/terms.ts — deleted the local cleanField copy and reused device.ts cleanText for device/ip fields, with identical strip/trim/surrogate/truncate semantics at the 500-char cap.
6. functions/_lib/routes/track.ts — deleted the local cleanTextLocal/cleanDetailLocal/hasLoneSurrogate copies in favour of device.ts cleanText/cleanDetail and shared the two rate-limit checks through one fail-closed helper.
7. docs/audit/p2_core.md — this note.

## Deliberately left alone

- Every export name, route, HTTP status, error message/code, SQL column and guarded write in auth.ts (atomic capacity binds, pre/post-write and post-mint re-derivations, session destruction on failure) — these are race/security behaviour pinned by the e2e script, not bloat.
- The streaming byte cap in http.ts instead of a plain req.text() read — a chunked flood without Content-Length must still be cut at the cap; only surplus try/catch and decode plumbing was removed.
- PBKDF2 iteration/salt/key parameters, the HMAC lookup construction, rejection sampling and the full-length timingSafeEqual loop — weakening any of them to save lines would be a security change.
- The strict email rules in validate.ts (label/TLD/dot rules) — ugly but pinned by core.test.ts invalid-address cases; a standard regex would change accept/reject behaviour.
- Staff path, Turnstile fail-closed verification, the three sign-in rate limits and device_policy result validation in auth.ts — auth and abuse controls intentionally retained even where device.ts is trusted, because the result crosses a policy decision.
- safeDeviceFacts fallback copies in auth.ts and track.ts — device.ts is not owned by this task, so a shared helper could not be added there without touching an unowned file.
- Terms/track route shapes, set memberships, limits (600/IP, 1500/user, 25 events) and response bodies — only their internal text-cleaning implementations were deduplicated.

## Risks for the integrator

- UNVERIFIED: run the core unit tests (functions/_lib/__tests__/core.test.ts) and the 132-check e2e script before merging; in particular confirm the check 'former group-code student can no longer sign in with the group code' passes and that the activity row it writes has detail.reason 'superseded_code' with the generic 401 body.
- The superseded_code refusal costs one extra indexed-by-scan query only on group-code student sign-ins; it keys on lower(bound_email) = normalized email, so a personal code stored with an unbound (null) bound_email does not block the group code — intended by the spec (binding is required), but worth confirming the council UI always sets bound_email when issuing personal codes.
- Removing auth.ts devicePolicy shape revalidation down to a single compact check still validates level/devices/isNew; if a future device.ts returns extra states, sign-in fails closed with a generic 500 rather than silently allowing — intended.
- terms.ts and track.ts now inherit any future semantic change to device.ts cleanText/cleanDetail (truncation unit, control stripping, detail caps); that coupling is deliberate deduplication, but a device.ts change is no longer behaviour-neutral for these routes.
- crypto.ts decodeBase64 now returns an empty array for empty input where the old password-path decoder returned null; both callers preserve observable behaviour (verifyPassword rejects zero-length salt/hash, fromB64url('') must yield empty bytes per core.test.ts) — confirm with the crypto tests.
- http.ts buffers up to the byte cap before decoding (as before); a single oversized stream chunk from the runtime is still read once before the cap trips, so do not raise the 32 KB default without revisiting front-edge limits.
