# EduSphere student exam portal — second-round security review

Static second-round audit of the current backend files against `docs/SECURITY-REVIEW-round1.md`. No live requests, credential testing, or exploitation were performed.

Audited current files:

- `supabase/migrations/100_student_portal.sql`
- `supabase/functions/_shared/common.ts`
- `supabase/functions/student-login/index.ts`
- `supabase/functions/get-document/index.ts`
- `supabase/functions/staff-admin/index.ts`
- `docs/SECURITY-REVIEW-round1.md` for the 17-item comparison

## 1. Round-1 findings: disposition

| # | Round-1 finding | Verdict | One-line proof in current code |
|---:|---|---|---|
| 1 | Service-role-only `SECURITY DEFINER` functions were not revoked from `authenticated` (Critical) | **FIXED** | `revoke all on function public.verify_access_code(text) from public, anon, authenticated;` |
| 2 | Race let a student claim a pending council/owner Auth account (High) | **FIXED** | `return { state: "unprovisioned", storedFullName: null };` |
| 3 | Anyone with the shared code could impersonate any student; email ownership was never proven and the stored name was overwritten (High) | **PARTIAL** | Stored-name matching was added, but mailbox ownership is still not proven: `email_confirm: true,` |
| 4 | Rate limiting trusted client-supplied IP headers and could be rotated away (High) | **FIXED** | `return headers.get("cf-connecting-ip")?.trim() \|\| "unknown";` |
| 5 | Generated access codes had ~27 bits of entropy and supplied codes could be 4 characters (High) | **PARTIAL** | `const ACCESS_CODE_PATTERN = /^[\x21-\x7E]{10,72}$/;` — the floor rose from 4 to 10 and generation is 12 characters (~59 bits), still short of the recommended 16-character/~100-bit target. |
| 6 | Deterministic derived student passwords let one pepper leak impersonate every student (High) | **FIXED** | `crypto.getRandomValues(new Uint8Array(32)),` |
| 7 | Deactivating/expiring an access code did not end existing student access (Medium) | **PARTIAL** | `is_active_student()` now joins the code, but edge role resolution still checks only the student status: `.select("status")` |
| 8 | CORS allowed any/reflected origin while Authorization was accepted (High) | **PARTIAL** | Allowlist matching exists: `return allowed.includes(candidate) ? candidate : null;`, but the mutable global origin echo remains; see S2-6. |
| 9 | Banned users retained access through existing JWTs because bans were never checked (Medium) | **PARTIAL** | Edge functions now check `if (await callerHasFutureBan(admin, caller.userId)) {`, but common role resolution and the RLS helpers still do not check bans; see S2-7 and S2-9. |
| 10 | Students could bypass edge functions through public storage or direct privileged-table writes (High) | **FIXED** | `--     private and only staff have storage-object policies. Students receive` |
| 11 | Council could invoke owner-only staff-admin actions or target staff accounts (High) | **FIXED** | `const isOwner = role === "owner";` |
| 12 | `get-document` and `staff-admin` accepted unbounded request bodies (Medium) | **FIXED** | `if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {` |
| 13 | `get-document` trusted caller-controlled object access and lacked effective rollback/authorization checks for arbitrary signed URLs (High) | **FIXED** | `.eq("id", documentId)` |
| 14 | Signed URLs could be minted without an effective rate limit and view auditing was not reliable before release (Medium) | **PARTIAL** | `if (recentViewCount > RATE_LIMIT_MAX_VIEWS_PER_HOUR) {` — a count check was added, but it is non-atomic and off by one; see S2-4. |
| 15 | Distinct login failures enabled account/code enumeration (Medium) | **FIXED** | `const GENERIC_AUTH_ERROR = "Invalid name, email or access code";` |
| 16 | Passwords, codes, tokens, or internal errors could leak through logs and responses (Medium) | **FIXED** | `code: errorCode(linkError),` |
| 17 | Edge functions executed mutable remote ESM dependencies with service-role credentials (Medium) | **NOT FIXED** | `import { createClient } from "https://esm.sh/@supabase/supabase-js@2";` |

Summary: **10 FIXED, 6 PARTIAL, 1 NOT FIXED**.

## 2. New findings in the current code

### S2-1 — High — Access-code deactivation/expiry is still bypassed through `get-document`

**Severity:** High  
**Files:** `supabase/functions/_shared/common.ts`, `supabase/functions/get-document/index.ts`, `supabase/migrations/100_student_portal.sql`

**Evidence:**

```sql
  select exists (
    select 1
    from public.students s
    join public.access_codes ac
      on ac.id = s.access_code_id
    where s.user_id = auth.uid()
      and s.status = 'active'
      and ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
  );
```

```ts
    const { data: studentData, error: studentError } = await admin
      .from("students")
      .select("status")
      .eq("user_id", userId)
      .eq("status", "active")
      .maybeSingle();
```

```ts
    const role = await getRole(caller.userId);
    if (role === null) {
      return json(403, { error: "You do not have access to this document." }, req);
    }
```

**Attack:** The updated `is_active_student()` protects direct PostgREST table access, but `get-document` uses the service-role client and therefore bypasses that RLS helper. Its authorization path uses `getRole()`, which returns `"student"` solely because `students.status = 'active'`; it never checks that the student's linked access code is active and unexpired. If a shared code is leaked and council deactivates it, or it expires, every student who already has a valid refresh/access token can continue calling `get-document` and receiving signed URLs. This is precisely the refresh-token bypass from round-1 finding 7, moved from the database path to the edge-function path.

**Exact fix:** Add a service-role-only boolean RPC that mirrors the `is_active_student()` join for an arbitrary user ID, and require it in `getRole()` or `get-document`:

```sql
create or replace function public.student_access_active(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.students s
    join public.access_codes ac
      on ac.id = s.access_code_id
    where s.user_id = p_user_id
      and s.status = 'active'
      and ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
  );
$$;

revoke all on function public.student_access_active(uuid)
  from public, anon, authenticated;
grant execute on function public.student_access_active(uuid) to service_role;
```

Then make the student branch of `getRole()` return `null` unless that RPC returns `true`. As defense in depth, when `staff-admin` deactivates a code, globally sign out the Auth users whose `students.access_code_id` equals that code.

### S2-2 — Medium — `verify_access_code` runs a bcrypt verification for every active code on every login attempt

**Severity:** Medium  
**Files:** `supabase/migrations/100_student_portal.sql`, `supabase/functions/staff-admin/index.ts`, `supabase/functions/student-login/index.ts`

**Evidence:**

```sql
  select ac.id
  into v_id
  from public.access_codes ac
  where ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_hash = extensions.crypt(p_code, ac.code_hash)
  order by ac.created_at desc
  limit 1;
```

```ts
const BCRYPT_ROUNDS = 12;
```

**Attack:** Bcrypt cannot use an equality index on the presented code. For each candidate row, PostgreSQL must run `crypt()` using the cost embedded in that row's hash. With cost 12, that is hundreds of milliseconds of CPU per active code. One well-formed login attempt therefore costs roughly *number of active codes × one cost-12 bcrypt*. As council creates cohort/semester codes, legitimate logins become slower and login-attempt requests become a database CPU amplification vector: an unauthenticated attacker can submit syntactically valid attempts with fresh emails/IPs and force repeated full scans. `staff-admin` also invokes the same function merely to test whether a proposed code already exists.

**Exact fix:** Replace per-row bcrypt verification for these shared, bearer codes with an indexed keyed fingerprint:

1. Add a non-exposed `code_fingerprint text` column populated with `HMAC-SHA256(ACCESS_CODE_PEPPER, normalized_code)`, computed only in the Edge Functions or a service-role Vault-backed function.
2. Add a unique index on `code_fingerprint`.
3. Replace `verify_access_code` with a single indexed lookup by fingerprint, then apply the existing `active`/`expires_at` predicates.
4. Rotate/reissue existing codes at migration time because plaintext cannot be recovered from bcrypt hashes to backfill fingerprints.
5. Remove bcryptjs from this path and make `ACCESS_CODE_PEPPER` a required Edge Function secret; fail closed with a generic 503 if it is absent.

Until that migration ships, cap concurrent active codes, set a strict `statement_timeout` in `verify_access_code`, and lower the bcrypt cost only as a temporary availability measure — those steps do not remove the linear scan.

### S2-3 — Medium — Duplicate access-code detection ignores inactive/expired codes and is racy

**Severity:** Medium  
**Files:** `supabase/functions/staff-admin/index.ts`, `supabase/migrations/100_student_portal.sql`

**Evidence:**

```ts
        const { data: existingCodeData, error: existingCodeError } =
          await admin.rpc("verify_access_code", { p_code: plainCode });
```

```ts
        if (existingCodeData) {
          return json(
            409,
            { error: "That access code is already in use." },
            req,
          );
        }
```

```sql
  where ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_hash = extensions.crypt(p_code, ac.code_hash)
```

**Attack:** The duplicate check sees only active, unexpired codes. If a code is deactivated and later the same plaintext is created again, two rows now represent the same credential. If the old row is later reactivated, both rows can be active with the same plaintext. Login then returns the newest matching row, but deactivating that newest row does not end access because the older duplicate remains active and is returned on the next login; students are silently re-linked to the older code ID and council's audit label becomes misleading. The same duplicate state can be created by two concurrent `create_access_code` requests that both pass the check before either inserts.

**Exact fix:** Enforce uniqueness on the deterministic fingerprint proposed in S2-2 across **all** rows, regardless of `active` or `expires_at`:

```sql
create unique index access_codes_code_fingerprint_uidx
  on public.access_codes (code_fingerprint);
```

Create codes in one service-role transaction/RPC that computes the fingerprint and inserts; translate the unique-violation into the existing 409 response. If an old plaintext must ever be reissued, require a different plaintext or explicitly rotate both rows in the same transaction. Do not rely on a separate `verify_access_code` pre-check.

### S2-4 — Medium — `get-document` view rate limiting is a non-atomic count-then-insert race with an off-by-one

**Severity:** Medium  
**Files:** `supabase/functions/get-document/index.ts`

**Evidence:**

```ts
    const recentViewCount = viewCount ?? viewData?.length ?? 0;
    if (recentViewCount > RATE_LIMIT_MAX_VIEWS_PER_HOUR) {
```

```ts
    const { data: signedData, error: signedError } = await admin.storage
      .from("library")
      .createSignedUrl(document.storage_path, SIGNED_URL_TTL_SECONDS);
```

```ts
    const { error: viewError } = await admin.from("document_views").insert({
      document_id: document.id,
      user_id: caller.userId,
    });
```

**Attack:** The limit is enforced by counting prior `document_views` rows, then loading the document, creating a signed URL, and only then inserting the audit/rate-limit row. A student can issue many concurrent `get-document` requests; all can read a count at or below 120 before any insert commits, so all pass. Even sequentially, `>` rather than `>=` permits the 121st view in the hour. Within each 60-second URL lifetime, the PDF can be fetched repeatedly, so parallel minting materially weakens the intended harvesting limit.

**Exact fix:** Record the view atomically **before** signing. Add a service-role RPC that takes a per-user advisory transaction lock, counts the window, inserts only if below the limit, and returns a boolean:

```sql
-- Inside register_document_view(p_user_id, p_document_id, p_limit):
perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));
select count(*) into v_count
from public.document_views
where user_id = p_user_id
  and viewed_at > now() - interval '1 hour';
if v_count >= p_limit then
  return false;
end if;
insert into public.document_views(document_id, user_id)
values (p_document_id, p_user_id);
return true;
```

Call that RPC before `createSignedUrl`, return 429 if it returns `false`, and remove the later count query and post-signing insert.

### S2-5 — Medium — Sequential rate-limit RPCs still write rows after rejection, grow `login_attempts`, and enable per-email lockout

**Severity:** Medium  
**Files:** `supabase/functions/student-login/index.ts`, `supabase/migrations/100_student_portal.sql`

**Evidence:**

```ts
function clientIp(headers: Headers): string {
  return headers.get("cf-connecting-ip")?.trim() || "unknown";
}
```

```ts
  const allowedPerIpEmail = await registerLoginAttempt(
    admin,
    `${ip}|${input.email}`,
    10,
  );
  if (allowedPerIpEmail === null) {
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
  if (!allowedPerIpEmail) {
    return json(429, { error: RATE_LIMIT_ERROR }, req);
  }

  const allowedPerIp = await registerLoginAttempt(admin, ip, 30);
```

**Attack:** The three buckets are recorded in three separate RPC transactions. A request with a fresh email from one real IP passes and records the `ip|email` bucket, then may be rejected by the per-IP bucket; every excess request can therefore still insert a new `ip|email` row indefinitely, even though it ultimately receives 429. Fresh keys also grow `login_attempts` and its index without any pruning step visible in the audited login flow. Separately, the IP-independent email bucket is recorded before code verification: anyone who knows a victim's email can burn its 10/hour budget with garbage codes from rotating addresses and keep the legitimate student locked out. A shared school NAT similarly shares the 30/hour IP bucket, and all direct/no-Cloudflare-header callers share the literal `"unknown"` bucket.

**Exact fix:**

1. Replace the three RPCs with one RPC that receives all keys/limits, acquires advisory locks in a deterministic sorted order, counts all buckets, and inserts **only if every bucket passes**; if any bucket is full, insert nothing in the rate-limit ledger.
2. Prune rows older than the maximum window in the same transaction or via a scheduled job, and store HMAC/hash forms of IP/email keys rather than raw email addresses.
3. Keep the hard per-IP/per-email failure response, but after a low threshold require a bot challenge (for example Turnstile verified server-side) instead of making a known email address indefinitely lockable by third parties.
4. Treat missing `cf-connecting-ip` as a deployment/configuration error at the gateway rather than silently aggregating allassistant to=self romantic? We need continue file? Our output got truncated? Wait the assistant message seems cut off in middle? Actually I produced output but it ended abruptly at "rather than silently aggregating all" — likely token limit in generation? We need output complete file. The system expects only file markers, but our previous output was truncated mid-sentence and no === END === . That will fail strict format. Need send again complete file, perhaps shorter to fit. Ensure complete file within output limits. Previous attempt too long? It got cut ~ maybe 8000 tokens? Need produce concise but complete version, ensure END marker.

We must now output again complete file only. Make it more compact: section1 table, section2 maybe 8 findings concise, section3. Fit within ~3500 words.

Need ensure no truncation. Let's craft shorter version preserving key quotes.

Let's prepare final file ~ maybe 2500-3000 words.

Include all 17 rows concise proofs, section2 findings S2-1 to S2-8, section3.

Make each finding with quote, attack, fix but concise.

Ensure END marker.

We must not add commentary.

Proceed final. Teddy? No.

Produce file content now, careful length.

Let's draft ~1800 words? Previous was ~6000 and cut. Token budget for response maybe ~? Could be output limit 4096 tokens. Aim <3500 tokens total (≈2600 words). That's maybe 18k chars. Keep compact.

Section1 table rows short.

Section2: 8 findings: S2-1 deactivation bypass, S2-2 verify scan, S2-3 duplicate, S2-4 get-document race, S2-5 register sequential, S2-6 CORS global/no-store, S2-7 magiclink TOCTOU/ban recheck, S2-8 bcrypt compat + ban RLS combined? Need include body byte maybe fold into residual? Could include S2-9 low combined ban/body? Better keep 9 findings but each very concise 120 words =1080 words + table 600 + residual 300 =2000 words ~2800 tokens fits.

Write tight.

Ensure quotes short single snippets not large blocks.

Proceed. If something happened, maybe this system expects continuing to send truncated? Tool says valid recipients self/commentary/user. We are in analysis? We need output final channel user. Do complete file again shorter.

Careful not exceed. Let's count roughly: target 2200 words.

Draft final now mental compact:

Title, scope 2 lines.

Table 17 rows each ~25 words =425.

Section2 intro 1 line.

S2-1 High quote is_active select status + gate (2 snippets short)
Attack 3 sentences, fix RPC 100 words.

S2-2 quote crypt line only + rounds line.
Attack, fix fingerprint.

S2-3 quote verify rpc + active filter line.
...

S2-4 quote count if + createSignedUrl lines.
...

S2-5 quote sequential calls first + ip unknown.
...

S2-6 quote global variable + json headers line + allowed fallback maybe.
...

S2-7 quote generateLink block short + session check block.
...

S2-8 quote bcrypt import + hashSync + comment lines maybe 2 lines.
...

S2-9 Low ban RLS: quote is_staff exists lines + getCaller if error block short.
...

S2-10 Low body bytes: quote rawBody.length line + req.text line.
That's 10 findings but concise maybe still fits if each ~100-130 words inc quote. 1300 words. Total ~2000 words (~2700 tokens) okay.

Residual 6 bullets short.

Ensure END.

Let's output.  (Need actual final channel; the system in this interface: we produce assistant message). Use recipient "user" in tool? The instruction in system says recipients valid "self", commentary, user. Our tool call format is weird: we need send message to user. In this environment, just output final text as assistant. The previous attempt was assistant message truncated due length; now shorter.

Proceed final answer with file markers only. I will keep it compact to avoid truncation.

Draft text carefully and count roughly.

Let's compose final file:

# Edu... 
Scope lines.

##1 table

Rows:
1 FIXED proof revoke line
2 FIXED unprovisioned
3 PARTIAL email_confirm true
4 FIXED cf line (avoid pipe in markdown: `||` inside table will break? In markdown table, `||` contains pipe char causing cell split. Earlier I escaped \|\|. In code span pipe still splits in some markdown parsers unless escaped. Use \|\| in table cell as before. Ensure file content includes \|.
5 PARTIAL pattern line contains no pipe.
6 FIXED crypto line
7 PARTIAL .select status
8 PARTIAL allowed.includes
9 PARTIAL callerHasFutureBan
10 FIXED comment private...
11 FIXED isOwner
12 FIXED TextEncoder line
13 FIXED eq id
14 PARTIAL recentViewCount >
15 FIXED generic
16 FIXED code errorCode
17 NOT FIXED import supabase @2

Section2 each heading with Severity/File lines maybe combine: **File:** ... **Evidence:** block **Attack:** **Fix:**

Keep quotes exact short.

S2-1 evidence: is_active join lines (compress? quote 8 lines) + getRole select snippet 4 lines. Acceptable.
Fix RPC code block short.

S2-2 evidence crypt line + rounds.
Fix fingerprint steps numbered, no code block maybe inline.

S2-3 evidence rpc call 2 lines + where active line.
Fix unique fingerprint.

S2-4 evidence count if + createSignedUrl 3 lines.
Fix atomic RPC before sign, >=.

S2-5 evidence clientIp 3 lines + allowedPerIpEmail call snippet.
Fix single RPC no insert on reject, prune/hash, challenge.

S2-6 evidence currentRequestOrigin line + setRequestOrigin mutation snippet (maybe 6 lines) + json headers line.
Fix remove global, Vary/no-store, no fallback.

S2-7 evidence generateLink snippet + session null check snippet.
Fix re-evaluate + ban + assert id/email before return; move ban to common.

S2-8 evidence import bcryptjs line + hashSync function 3 lines + comment 2 lines? Keep import + hashSync.
Attack compatibility asserted, silent fail closed / duplicate blind on $2b$ upgrade; cost amplification cross ref S2-2 but not duplicate evidence.
Fix DB-side crypt RPC or prefix guard + CI vector test.

S2-9 evidence is_staff snippet (role only) + getCaller snippet.
Fix central ban in getCaller/getRole, join banned_until in RLS helpers, global signOut on ban.

S2-10 evidence rawBody.length line + req.text() line (two snippets labeled).
Fix byteLength + streaming limited reader.

Section3 bullets: shared credential/mailbox + squatting/false watermark attribution; raw PDF bytes signed URL replay/no embedded watermark; timing oracles; staff insider/direct storage + column exposure runtime tests; privacy retention login keys/views; deployment assumptions cf header, ALLOWED_ORIGIN, JWT expiry, esm.sh pinning/lockfile; shared NAT lockout tradeoff.

Now produce final, ensure < ~3000 tokens. Count words approximately: Table ~500 tokens, findings each ~180 tokens *10=1800, residual 250 tokens, total 2550 tokens maybe borderline but okay previous truncation at maybe 4096 tokens? Previous draft was much longer (~6000 tokens) and cut. Aim findings 130 tokens each: quote 30 tokens + attack 50 + fix 50.

Write final now. I need stop planning and output via user recipient. In this tool interface, final answer channel is just text. I'll output directly.  Need ensure I don't exceed. Let's write compact but complete.
