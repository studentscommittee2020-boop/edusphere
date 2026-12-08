# EduSphere student exam portal — backend security review

Static review of the supplied SQL migration and Supabase Edge Functions against the portal contract. Findings quote only lines present in the supplied material.

## Scope and limitations

Audited files:

- `supabase/migrations/100_student_portal.sql`
- `supabase/functions/_shared/common.ts`
- `supabase/functions/student-login/index.ts`
- `supabase/functions/get-document/index.ts`
- `supabase/functions/staff-admin/index.ts`

The supplied SQL excerpt ends in the middle of the comment for `access_codes_public`, and the supplied `staff-admin` excerpt ends in the middle of the `create_council` cleanup. Therefore the following were **not present to verify** and are not passed by this review: the RLS `ENABLE`/`GRANT`/`CREATE POLICY` statements after the view, storage bucket creation and storage-object policies, `remove_council`, and `list_council`. Re-audit the complete files before deployment.

## Findings

### 1. Critical — service-role-only SECURITY DEFINER functions are not revoked from `authenticated`

**Files:** `supabase/migrations/100_student_portal.sql`

**Evidence:**

```sql
revoke all on function public.verify_access_code(text) from public, anon;
grant execute on function public.verify_access_code(text) to service_role;
```

```sql
revoke all on function public.find_user_id_by_email(text) from public, anon;
grant execute on function public.find_user_id_by_email(text) to service_role;
```

```sql
revoke all on function public.touch_student_login(uuid) from public, anon;
grant execute on function public.touch_student_login(uuid) to service_role;
```

**Why exploitable:** Revoking from `PUBLIC` does not remove a direct grant to `authenticated`, and standard Supabase default privileges grant `EXECUTE` on `public` functions directly to `authenticated`/`anon`. Any signed-in student can therefore call `verify_access_code` directly through PostgREST, bypassing `login_attempts` entirely while guessing access codes, and can call `find_user_id_by_email` as an oracle for whether arbitrary addresses (including staff addresses) have Auth accounts.

**Fix:** Add `authenticated` to every service-role-only revoke:

```sql
revoke all on function public.verify_access_code(text) from public, anon, authenticated;
grant execute on function public.verify_access_code(text) to service_role;

revoke all on function public.find_user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.find_user_id_by_email(text) to service_role;

revoke all on function public.touch_student_login(uuid) from public, anon, authenticated;
grant execute on function public.touch_student_login(uuid) to service_role;
```

Verify after migration with `information_schema.routine_privileges` (or `\df+`) that no `authenticated` row remains for these three functions.

### 2. High — race lets a student claim a pending council/owner Auth account

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
  const { data: studentData, error: studentError } = await admin
    .from("students")
    .select("status")
    .eq("user_id", userId)
    .maybeSingle();

  if (studentError) {
    console.error("student_login_student_lookup_failed", {
      code: errorCode(studentError),
    });
    return "error";
  }

  if (studentData?.status === "revoked") {
    return "revoked";
  }

  return "ok";
```

```ts
  const { error: updateError } = await admin.auth.admin.updateUserById(userId, {
    password: derivedPassword,
    email_confirm: true,
    user_metadata: { full_name: input.fullName },
  });
```

**Why exploitable:** An existing Auth user with neither a `user_roles` row nor a `students` row is treated as `"ok"` and claimed: its password is reset to the derived student password and a session is issued. `create_council` creates the Auth user and the `user_roles` row in two separate calls, so an attacker holding any valid shared access code who polls `student-login` for the anticipated council email can claim the account in that window; when the owner inserts the role row, the attacker's already-issued JWT subject resolves to `council` in `getRole()` and can call `staff-admin`. The same applies to a manually bootstrapped owner account created before its role row is inserted.

**Fix:** Treat an existing Auth user with no student row as unprovisioned and refuse generically. Change the type and the tail of `existingAccountState`:

```ts
type ExistingAccountState = "ok" | "staff" | "revoked" | "unprovisioned" | "error";
```

```ts
  if (!studentData) {
    return "unprovisioned";
  }

  if (studentData?.status === "revoked") {
    return "revoked";
  }
```

And map it to the generic error in both the initial and raced-account checks (next to the existing `"staff"` mapping):

```ts
    if (accountState === "unprovisioned") {
      return json(401, { error: GENERIC_AUTH_ERROR });
    }
```

Legitimate first-time students are unaffected: they have no existing Auth user and take the create-user branch.

### 3. High — anyone with the shared code can impersonate any student; email ownership is never proven and the stored name is overwritten

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
    const { data: createdData, error: createError } = await admin.auth.admin.createUser({
      email: input.email,
      password: derivedPassword,
      email_confirm: true,
      user_metadata: { full_name: input.fullName },
    });
```

```ts
  const { error: upsertError } = await admin.from("students").upsert(
    {
      user_id: userId,
      full_name: input.fullName,
      email: input.email,
      access_code_id: accessCodeId,
    },
    { onConflict: "user_id" },
  );
```

**Why exploitable:** Every enrolled student knows a valid shared access code, so any student can log in as any other student by submitting that student's email with the code — no mailbox control is proven (`email_confirm: true` on an unverified address), and the upsert overwrites the stored `full_name`, falsifying the victim's watermark identity and council listing; the same flow lets an attacker pre-claim a fresh email (e.g. a future council member's) and squat it so `create_council` later fails with "email exists".

**Fix:** Two parts. (a) Never overwrite an existing student's name: fetch the row when `existingUserId` is set, require a normalized match, and write back the stored name:

```ts
  let existingStudentName: string | null = null;
  if (existingUserId) {
    const { data: existingStudent, error: existingStudentError } = await admin
      .from("students")
      .select("full_name, status")
      .eq("user_id", existingUserId)
      .maybeSingle();
    if (existingStudentError) {
      return json(500, { error: GENERIC_FAILURE_ERROR });
    }
    if (
      existingStudent &&
      existingStudent.full_name.trim().toLowerCase() !== input.fullName.toLowerCase()
    ) {
      return json(401, { error: GENERIC_AUTH_ERROR });
    }
    existingStudentName = existingStudent?.full_name ?? null;
  }
```

```ts
      full_name: existingStudentName ?? input.fullName,
```

(b) Product-level: prove mailbox control before linking an email to a student account — create the user with `email_confirm: false`, deliver a magic-link/OTP to the entered email, and only upsert the `students` row and issue a session after the token delivered to that mailbox is verified. Without (b), the shared code plus a known email remains a full impersonation credential for cohort members.

### 4. High — rate limiting trusts client-supplied IP headers, so both limits can be rotated away

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
function clientIp(headers: Headers): string {
  const cfConnectingIp = headers.get("cf-connecting-ip")?.trim() ?? "";
  if (cfConnectingIp) {
    return cfConnectingIp;
  }

  const forwardedFor = headers.get("x-forwarded-for") ?? "";
  const firstForwardedFor = forwardedFor.split(",")[0]?.trim() ?? "";
  if (firstForwardedFor) {
    return firstForwardedFor;
  }

  const realIp = headers.get("x-real-ip")?.trim() ?? "";
  if (realIp) {
    return realIp;
  }

  return "unknown";
}
```

**Why exploitable:** The first `X-Forwarded-For` entry (and `x-real-ip`) is client-chosen on any path that is not stripped/overwritten by a trusted proxy, and the per-email key is `` `${ip}|${input.email}` `` — so rotating a spoofed header value per request resets both the 10/hour `ip|email` budget and the 30/hour per-IP budget, giving unlimited access-code guesses against the database.

**Fix:** Trust only the platform-set `cf-connecting-ip`, fail safe to a shared `"unknown"` bucket, and stop exempting `"unknown"` from the per-IP check:

```ts
function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip")?.trim() || "unknown";
}
```

```ts
  const perIpCount = await countAttempts(admin, ip, sinceIso);
  if (perIpCount === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR });
  }
```

```ts
  const keysToRecord = [ipEmailKey, ip];
```

Additionally record a third, IP-independent key `` `email|${input.email}` `` with the 10/hour limit so rotating source IPs cannot reset the per-target budget.

### 5. High — generated access codes have only ~27 bits of entropy and supplied codes may be 4 characters

**File:** `supabase/functions/staff-admin/index.ts`

**Evidence:**

```ts
const ACCESS_CODE_PATTERN = /^[\x21-\x7E]{4,72}$/;
```

```ts
function generateAccessCode(): string {
  const firstWord = pickAccessCodeWord();
  let secondWord = pickAccessCodeWord();
  while (secondWord === firstWord) {
    secondWord = pickAccessCodeWord();
  }

  const digits = String(randomInt(10000)).padStart(4, "0");
  return `${firstWord}-${digits}-${secondWord}`;
}
```

**Why exploitable:** The word list has 120 entries, so the generated space is `120 × 119 × 10,000 ≈ 1.4 × 10^8` (~27 bits) in a format fully known from source; combined with finding 4 (or a modest botnet), an attacker can guess codes with invented emails — success creates an account, so no victim account is needed — and a council-supplied code can be as short as `AAAA`.

**Fix:** Generate ~100-bit codes and raise the supplied-code floor; rotate/reissue all existing codes on deploy:

```ts
const ACCESS_CODE_PATTERN = /^[\x21-\x7E]{16,72}$/;
```

```ts
function generateAccessCode(): string {
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 20; i += 1) {
    code += alphabet[randomInt(alphabet.length)] ?? "A";
  }
  return `${code.slice(0, 5)}-${code.slice(5, 10)}-${code.slice(10, 15)}-${code.slice(15, 20)}`;
}
```

Update the validation message to `"Access code must be 16 to 72 printable characters."` and add server-side bot protection (e.g. Turnstile verified in `student-login`) so distributed guessing stays expensive.

### 6. High — deterministic derived student passwords: one pepper leak impersonates every student, bypassing the access code

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
async function deriveStudentPassword(
  pepper: string,
  emailLower: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(emailLower),
  );
  return bytesToBase64Url(new Uint8Array(signature));
}
```

**Why exploitable:** The student's Auth password is a deterministic function of the widely knowable email and the single `STUDENT_PASSWORD_PEPPER` secret; anyone who obtains the pepper (environment dump, insider with Edge Function access, compromised dashboard) can derive every student's password offline and sign in directly against the Auth API, bypassing access-code verification, rate limits, and revocation-by-status checks for every active student — and the credential cannot be rotated per user.

**Fix:** Stop using a reusable derived password. Create users with a random, unknown password and mint sessions server-side via a magic-link token exchange; never call `updateUserById` with a password on login:

```ts
    const initialPassword = bytesToBase64Url(
      crypto.getRandomValues(new Uint8Array(32)),
    );
    const { data: createdData, error: createError } = await admin.auth.admin.createUser({
      email: input.email,
      password: initialPassword,
      email_confirm: true,
      user_metadata: { full_name: input.fullName },
    });
```

Replace the `signInWithPassword` block with:

```ts
  const { data: linkData, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email: input.email,
  });
  if (linkError || !linkData.properties?.hashed_token) {
    console.error("student_login_link_failed", { code: errorCode(linkError) });
    return json(500, { error: GENERIC_FAILURE_ERROR });
  }

  const { data: verifyData, error: verifyError } = await anonClient().auth.verifyOtp({
    token_hash: linkData.properties.hashed_token,
    type: "magiclink",
  });
  const session = verifyData.session;
  const signedInUser = verifyData.user;

  if (verifyError || !session || !signedInUser) {
    console.error("student_login_sign_in_failed", {
      code: errorCode(verifyError),
    });
    return json(401, { error: GENERIC_AUTH_ERROR });
  }
```

Delete `deriveStudentPassword`, the unconditional `updateUserById(..., { password })` call, and the `STUDENT_PASSWORD_PEPPER` requirement. If the pepper has ever been exposed, treat all existing student passwords as compromised: reset them and revoke sessions regardless.

### 7. Medium — deactivating or expiring an access code does not end existing student access (refresh-token bypass)

**Files:** `supabase/migrations/100_student_portal.sql`, `supabase/functions/_shared/common.ts`

**Evidence:**

```sql
  select exists (
    select 1
    from public.students s
    where s.user_id = auth.uid()
      and s.status = 'active'
  );
```

```ts
    const { data: studentData, error: studentError } = await admin
      .from("students")
      .select("status")
      .eq("user_id", userId)
      .eq("status", "active")
      .maybeSingle();

    if (!studentError && studentData) {
      return "student";
    }
```

**Why exploitable:** Both `is_active_student()` and `getRole()` check only `students.status`, never the linked access code's `active`/`expires_at`; a student who logged in once keeps a Supabase refresh token and can mint fresh access tokens directly against the Auth API forever, so council deactivating/expiring the cohort code does not cut off already-provisioned students (only per-student revocation does).

**Fix:** Require the linked code to be active and unexpired in both places:

```sql
  select exists (
    select 1
    from public.students s
    join public.access_codes ac on ac.id = s.access_code_id
    where s.user_id = auth.uid()
      and s.status = 'active'
      and ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
  );
```

```ts
    const { data: studentData, error: studentError } = await admin
      .from("students")
      .select("status, access_code_id")
      .eq("user_id", userId)
      .eq("status", "active")
      .maybeSingle();

    if (!studentError && studentData?.access_code_id) {
      const { data: codeData, error: codeError } = await admin
        .from("access_codes")
        .select("active, expires_at")
        .eq("id", studentData.access_code_id)
        .maybeSingle();
      if (
        !codeError &&
        codeData?.active === true &&
        (codeData.expires_at === null ||
          new Date(codeData.expires_at).getTime() > Date.now())
      ) {
        return "student";
      }
    }
```

### 8. Medium — rate-limit check is non-atomic (count-then-record race)

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
  const perIpEmailCount = await countAttempts(admin, ipEmailKey, sinceIso);
  if (perIpEmailCount === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR });
  }

  let perIpCount = 0;
  if (ip !== "unknown") {
    const countedPerIp = await countAttempts(admin, ip, sinceIso);
    if (countedPerIp === null) {
      return json(500, { error: GENERIC_FAILURE_ERROR });
    }
    perIpCount = countedPerIp;
  }

  if (
    perIpEmailCount >= MAX_ATTEMPTS_PER_IP_EMAIL ||
    perIpCount >= MAX_ATTEMPTS_PER_IP
  ) {
    return json(429, { error: RATE_LIMIT_ERROR });
  }

  const keysToRecord =
    ip === "unknown" ? [ipEmailKey] : [ipEmailKey, ip];
  if (!(await recordAttempts(admin, keysToRecord))) {
    return json(500, { error: GENERIC_FAILURE_ERROR });
  }
```

**Why exploitable:** Counting and recording are separate round-trips, so a burst of ~50 concurrent requests all read a count below the limit before any of them records an attempt, multiplying the intended guess budget per burst (and amplifying finding 9's bcrypt cost).

**Fix:** Make check-and-record atomic in one transaction. Add a service-role-only function that takes a per-key advisory lock, counts, and inserts only if under the limit, then call it once per attempt with all keys:

```sql
create or replace function public.try_record_login_attempts(
  p_keys text[], p_limits int[], p_window interval default interval '1 hour'
) returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  i int;
  v_count int;
begin
  for i in 1 .. array_length(p_keys, 1) loop
    perform pg_advisory_xact_lock(hashtextextended(p_keys[i], 0));
    select count(*) into v_count
      from public.login_attempts
     where key = p_keys[i] and attempted_at > now() - p_window;
    if v_count >= p_limits[i] then
      return false;
    end if;
  end loop;
  insert into public.login_attempts (key)
  select unnest(p_keys);
  return true;
end;
$$;
revoke all on function public.try_record_login_attempts(text[], int[], interval)
  from public, anon, authenticated;
grant execute on function public.try_record_login_attempts(text[], int[], interval)
  to service_role;
```

```ts
  const { data: allowed, error: limitError } = await admin.rpc(
    "try_record_login_attempts",
    {
      p_keys: [ipEmailKey, ip],
      p_limits: [MAX_ATTEMPTS_PER_IP_EMAIL, MAX_ATTEMPTS_PER_IP],
    },
  );
  if (limitError || typeof allowed !== "boolean") {
    return json(500, { error: GENERIC_FAILURE_ERROR });
  }
  if (!allowed) {
    return json(429, { error: RATE_LIMIT_ERROR });
  }
```

### 9. Medium — `verify_access_code` runs a cost-12 bcrypt for every active code on every guess (CPU DoS + timing)

**Files:** `supabase/migrations/100_student_portal.sql`, `supabase/functions/staff-admin/index.ts`

**Evidence:**

```sql
  select ac.id
  into v_id
  from public.access_codes ac
  where ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_hash = crypt(p_code, ac.code_hash)
  order by ac.created_at desc
  limit 1;
```

```ts
const BCRYPT_ROUNDS = 12;
```

**Why exploitable:** The `ORDER BY ... LIMIT 1` cannot avoid evaluating `crypt()` (a ~250 ms bcrypt at cost 12) for every active, unexpired row to find matches, so each unauthenticated guess costs the database one bcrypt per active code — an attacker looping invalid codes saturates Postgres CPU and times out legitimate logins, and match position also leaks through response timing.

**Fix:** Add a keyed blind index so verification touches exactly one row. Add a `code_lookup` column holding `base64url(HMAC-SHA256(STUDENT_PASSWORD_PEPPER, "access-code-lookup-v1\0" || code))`, computed in `staff-admin` at creation (and in `student-login` when verifying), with a partial unique index on active rows (`... where active and code_lookup is not null`); replace the function body with:

```sql
  select ac.id
  into v_id
  from public.access_codes ac
  where ac.code_lookup = p_lookup
    and ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_hash = extensions.crypt(p_code, ac.code_hash)
  limit 1;
```

and change the signature to `verify_access_code(p_code text, p_lookup text)`, updating both callers in the same deploy. Existing codes cannot be backfilled (their plaintext is unrecoverable), so rotate all active codes at deploy — which finding 5 requires anyway.

### 10. Medium — CORS falls back to `*` when `ALLOWED_ORIGIN` is unset

**File:** `supabase/functions/_shared/common.ts`

**Evidence:**

```ts
export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
```

**Why exploitable:** A missing environment variable silently becomes a wildcard: any website can drive credential-guessing requests to `student-login` from visitors' browsers (distributing source IPs around rate limits) and can call the bearer APIs from any origin if a token is ever obtained.

**Fix:** Fail closed at startup instead of defaulting to `*`:

```ts
const allowedOrigin = Deno.env.get("ALLOWED_ORIGIN")?.trim() ?? "";
if (!allowedOrigin || allowedOrigin === "*") {
  throw new Error("ALLOWED_ORIGIN must be set to an explicit portal origin");
}

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": allowedOrigin,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
```

### 11. Medium — `get-document` mints unlimited signed URLs; any student can bulk-download the unwatermarked library

**File:** `supabase/functions/get-document/index.ts`

**Evidence:**

```ts
const SIGNED_URL_TTL_SECONDS = 60;
```

```ts
    const { data: signedData, error: signedError } = await admin.storage
      .from("library")
      .createSignedUrl(document.storage_path, SIGNED_URL_TTL_SECONDS);
```

**Why exploitable:** There is no per-user limit on minting, and a signed URL is a bearer capability usable from anywhere for 60 seconds, so a scripted student can enumerate the library, mint a URL per document, and `curl` each original PDF (no watermark is burned into the file) to build a permanent, shareable copy of the whole collection in minutes.

**Fix:** Cap mints per user using the existing audit table before signing (tune the number to legitimate use, e.g. 60/hour, and alert on breaches):

```ts
    const viewWindowStart = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count: viewsLastHour, error: viewsError } = await admin
      .from("document_views")
      .select("id", { count: "exact", head: true })
      .eq("user_id", caller.userId)
      .gte("viewed_at", viewWindowStart);

    if (viewsError) {
      console.error("get_document_view_count_failed", {
        code: viewsError.code ?? "unknown",
      });
      return json(500, { error: "Could not prepare that document. Try again." });
    }
    if ((viewsLastHour ?? 0) >= 60) {
      return json(429, { error: "Too many documents opened. Try again later." });
    }
```

Place this immediately before the `createSignedUrl` call. This does not make signed URLs user-bound (Supabase cannot do that); it bounds harvesting speed — see Residual risks.

### 12. Medium — `set_student_status` can ban staff accounts that also have a student row; banned tokens are not rejected by `getCaller`

**Files:** `supabase/functions/staff-admin/index.ts`, `supabase/functions/_shared/common.ts`

**Evidence:**

```ts
        const { data: existingData, error: existingError } = await admin
          .from("students")
          .select("user_id, status")
          .eq("user_id", userId)
          .maybeSingle();
```

```ts
        const { error: banError } = await admin.auth.admin.updateUserById(
          userId,
          {
            ban_duration: status === "revoked" ? "876000h" : "none",
          },
        );
```

```ts
    const { data, error } = await adminClient().auth.getUser(token);
    if (error || !data.user) {
      return null;
    }
```

**Why exploitable:** The action loads a `students` row and bans that Auth user without ever checking `user_roles`, so a dual-row account (reachable via finding 2's race or a stray manual row) lets council ban an owner/council account and lock them out of password sign-in; meanwhile `getCaller` discards ban state, so the banned staff user's existing JWT keeps passing `getRole()` (which returns the staff role) until expiry — the ban both over- and under-enforces.

**Fix:** Refuse staff targets in `set_student_status` before updating:

```ts
        const { data: roleRow, error: roleLookupError } = await admin
          .from("user_roles")
          .select("user_id")
          .eq("user_id", userId)
          .maybeSingle();

        if (roleLookupError) {
          console.error("staff_admin_student_role_lookup_failed", {
            code: roleLookupError.code ?? "unknown",
          });
          return json(500, {
            error: "Could not update that student. Try again.",
          });
        }
        if (roleRow) {
          return json(403, { error: "Staff accounts cannot be changed here." });
        }
```

And reject banned users in `getCaller`:

```ts
    const { data, error } = await adminClient().auth.getUser(token);
    if (error || !data.user) {
      return null;
    }
    const bannedUntil = (data.user as { banned_until?: string | null }).banned_until;
    if (bannedUntil && new Date(bannedUntil).getTime() > Date.now()) {
      return null;
    }
```

### 13. Low — no request-body size limit before `req.json()` in any Edge Function

**Files:** `supabase/functions/student-login/index.ts`, `supabase/functions/get-document/index.ts`, `supabase/functions/staff-admin/index.ts`

**Evidence:**

```ts
  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return json(400, { error: GENERIC_AUTH_ERROR });
  }
```

**Why exploitable:** `student-login` is unauthenticated and all three functions parse the full body unbounded, so an attacker can repeatedly POST multi-megabyte JSON bodies to force memory/CPU spend in the Edge runtime (and trigger the bcrypt work in finding 9) without valid credentials.

**Fix:** Read bounded text and parse it, in all three functions:

```ts
  const bodyText = await req.text();
  if (bodyText.length > 16_384) {
    return json(413, { error: GENERIC_AUTH_ERROR });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(bodyText) as unknown;
  } catch {
    return json(400, { error: GENERIC_AUTH_ERROR });
  }
```

### 14. Low — duplicate access-code plaintext defeats per-code revocation

**File:** `supabase/functions/staff-admin/index.ts`

**Evidence:**

```ts
        const { data, error } = await admin
          .from("access_codes")
          .insert({
            label,
            code_hash: codeHash,
            active: true,
            expires_at: expiresAt,
            created_by: caller.userId,
          })
```

**Why exploitable:** Nothing prevents creating two active rows with the same plaintext code (different bcrypt salts), and `verify_access_code` returns only the newest match — so deactivating the row council believes is "the" code silently leaves the duplicate active and students keep logging in.

**Fix:** Reject duplicates of active/unexpired codes before insert (with finding 9's blind index, enforce this with the partial unique index on `code_lookup`):

```ts
        const { data: duplicateId, error: duplicateError } = await admin.rpc(
          "verify_access_code",
          { p_code: plainCode },
        );

        if (duplicateError) {
          console.error("staff_admin_duplicate_code_check_failed", {
            code: duplicateError.code ?? "unknown",
          });
          return json(500, {
            error: "Could not create that access code. Try again.",
          });
        }
        if (typeof duplicateId === "string" && duplicateId.trim()) {
          return json(409, { error: "That access code is already in use." });
        }
```

Place this after `plainCode` is determined and before `hashAccessCode(plainCode)`.

### 15. Low — distinct 403 for revoked students is an enumeration oracle for code holders

**File:** `supabase/functions/student-login/index.ts`

**Evidence:**

```ts
const REVOKED_ERROR = "Access revoked. Contact the student council.";
```

```ts
    if (accountState === "revoked") {
      return json(403, { error: REVOKED_ERROR });
    }
```

**Why exploitable:** Anyone holding any valid shared code (i.e. every student) can probe arbitrary emails and reliably distinguish "revoked student" (403) from staff/invalid (401 generic) and active (200), leaking other students' account status for targeted harassment or social engineering.

**Fix:** Return the generic error for revoked accounts too and keep the specific reason in server logs only:

```ts
    if (accountState === "revoked") {
      console.error("student_login_revoked_attempt");
      return json(401, { error: GENERIC_AUTH_ERROR });
    }
```

Apply the same change in the raced-account branch. If the distinct message is a firm UX requirement, gate it behind an already-authenticated self-service check rather than this unauthenticated endpoint.

### 16. Low — unqualified `crypt()` under `search_path = public, extensions` can be shadowed if `public` is writable

**File:** `supabase/migrations/100_student_portal.sql`

**Evidence:**

```sql
language plpgsql
stable
security definer
set search_path = public, extensions
```

```sql
    and ac.code_hash = crypt(p_code, ac.code_hash)
```

**Why exploitable:** `public` precedes `extensions` in the pinned path, so on any project where `authenticated` still has `CREATE` on schema `public` (common on legacy Supabase projects), a student can create `public.crypt(text, text)` returning a forged constant hash and make the SECURITY DEFINER `verify_access_code` accept arbitrary codes; on a fresh PG15 project the risk is latent but the shadowing order is still wrong.

**Fix:** Qualify the extension function (lone hardening for the other helpers is already provided by fully-qualified table names):

```sql
    and ac.code_hash = extensions.crypt(p_code, ac.code_hash)
```

### 17. Low — `login_attempts` grows without bound and stores raw email addresses indefinitely

**Files:** `supabase/functions/student-login/index.ts`, `supabase/migrations/100_student_portal.sql`

**Evidence:**

```ts
  const { error } = await admin
    .from("login_attempts")
    .insert(keys.map((key) => ({ key })));
```

**Why exploitable:** Every attempt inserts rows keyed by raw `ip|email` strings with no retention job anywhere in the supplied code, so header rotation (finding 4) turns this into unbounded table/index growth an attacker can inflate at will, while student emails are retained forever as unnecessary PII.

**Fix:** Store only a hash of the key and purge outside the rate-limit window on a schedule:

```ts
async function hashAttemptKey(rawKey: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(rawKey),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
```

```sql
-- run hourly via pg_cron (or a scheduled Edge Function)
delete from public.login_attempts
 where attempted_at < now() - interval '2 hours';
```

## Checked — none found (in the supplied lines)

- **SQL injection:** none found. Function bodies are static SQL and Edge Functions use PostgREST `.eq(...)`/`rpc(...)` parameters exclusively; no string-built SQL.
- **Role taken from the request body:** none found. Roles are derived server-side via `getRole()`; the visible `create_council` case checks `isOwner` before creating anything, and the inserted role is hardcoded to `'council'`.
- **Secret/token/code logging:** none found. Error logs in the supplied functions carry only event names and error codes — no passwords, access codes, peppers, or tokens.
- **JWT verification by decoding:** none found. `getCaller` validates tokens through `auth.getUser(token)` (ban-state handling is finding 12).
- **Direct student reads of storage objects:** no student storage policy appears in the supplied lines; the bucket/policy section is in the unverified tail (see Scope), so confirm in the complete file that `library` has staff-only object policies and students have none.

## Residual risks

- **Screenshots and cameras.** Canvas/CSS watermarks deter casual copying and support attribution, but a phone photograph of the screen defeats every in-browser control. Treat viewed content as permanently disclosed to anyone who ever held a valid code.
- **Raw-bytes extraction by authorized viewers.** The viewer must receive the PDF bytes to render them, so a determined student can recover the original unwatermarked file from browser memory/devtools or reuse a signed URL within its 60-second life. The "no download" rules are UX friction, not DRM; minimize by keeping TTLs short, minting-rate limits (finding 11), and per-view audit records.
- **Shared-code leakage.** The access code is a cohort-wide secret: any student can hand it (plus help making an account, per finding 3) to outsiders. Rotation of codes is the only remedy, and it does not claw back already-viewed material; combine rotation with per-student revocation (finding 7) so old cohorts actually lose access.
- **Council insider / compromised council account.** Council can mint codes, revoke students, and view/download everything; there is intentionally no MFA in this product. A phished or malicious council login is a full-library compromise — protect those credentials accordingly and review `document_views` for anomalies.
- **Token theft via future XSS.** Supabase browser tokens live in web storage; any later XSS in the SPA would hand an attacker a student's or council member's full session. Keep React escaping discipline and dependency hygiene (the supply-chain surface) even though the backend files reviewed here render nothing.
- **Pepper/secret custody.** Until finding 6 is implemented, `STUDENT_PASSWORD_PEPPER` is a single secret whose compromise is silent and total for students, and rotating it does not invalidate already-derived passwords stored in Auth. Manage it as a tier-0 secret with rotation-and-reset playbooks.
