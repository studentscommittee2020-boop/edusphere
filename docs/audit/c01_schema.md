# c01 audit — D1 schema, wrangler.toml, .dev.vars.example, .gitignore

## What was ported

`migrations/0001_init.sql` is the whole v5.3 D1 schema as one file: every table, CHECK constraint, foreign key and index of the Supabase migrations 100–107, translated to SQLite (TEXT UUID ids, ISO-8601 UTC TEXT timestamps, INTEGER 0/1 booleans, TEXT json with `json_valid`). Tables: `users`, `sessions`, `access_codes`, `students`, `documents`, `document_views`, `delivery_grants`, `terms_acceptances`, `login_events`, `user_devices`, `activity_events`, `login_attempts`, plus `meta` (see deviations).

Mapping highlights:

- `auth.users` + `user_roles` → unified `users` (`id`, lowercase-unique `email`, `full_name`, nullable `password_hash`, `role IN ('student','council','owner')`, `disabled_at`, `created_at`). Staff must have a password hash: `CHECK (role = 'student' OR password_hash IS NOT NULL ...)`.
- `students` kept as the profile table of migration 100 (`user_id` PK → `users.id` ON DELETE CASCADE, lowercase-unique email, `access_code_id` with the original NO ACTION, `status`, `login_count`), so student queries, `student_access_active` logic and the library behaviour port 1:1.
- `access_codes` with v4 columns (`max_students`, `bound_email`, `code_lookup` UNIQUE NOT NULL, 64-char lowercase-hex CHECK) and `active`, `expires_at`, `created_by`, `created_at`.
- `documents` with migration-105 semester archive as an explicit IN list (LS1–LS9, MS1–MS9, CONCOURS, OLD — 20 values; chosen over GLOB so typos fail loudly), track/kind/exam_type IN lists, year 2000–2100, unique `storage_path`, non-negative `file_size`.
- `document_views` (AUTOINCREMENT id, document CASCADE, user SET NULL, NOT NULL document) with the v4 `view_code` as a partial unique index (`WHERE view_code IS NOT NULL`), warts-and-all parity with migration 107.
- `delivery_grants`, `terms_acceptances`, `login_events` (with all v3 device columns and the strict role IN list from migration 102), `user_devices` (PK `(user_id, device_id)`), `activity_events` (full event CHECK list, severity 0–2, `detail` json_valid), `login_attempts`.
- Indexes: all 100/101/102/104/106/107 indexes, plus `users(role)`, `sessions(user_id|expires_at|device_id)`, `login_events(role, logged_at)`, `delivery_grants(document_id, created_at)`, `activity_events(severity, at)`, `user_devices(last_seen)`, and library-filter composites (`kind,year`, `exam_type,year`, `semester,track,course,kind,exam_type,year DESC,title`).

`wrangler.toml` carries `pages_build_output_dir = "dist"`, `compatibility_date = "2025-01-01"`, `nodejs_compat`, the `DB` D1 binding and the `LIB` R2 binding, with create commands and a placeholder `database_id` (all zeros) commented in place. `.dev.vars.example` lists `SESSION_SECRET`, `ACCESS_CODE_PEPPER`, optional `TURNSTILE_SECRET`, `ENVIRONMENT=local` (owner bootstrap keys commented as bootstrap-only). `.gitignore` keeps every prior entry and adds `.dev.vars*` (with the `.example` negation), `.wrangler/`, and the local library staging folders (`library/`, `library-staging/`).

## Edge cases handled in the schema

- Timestamp storage is uniform `YYYY-MM-DDTHH:MM:SS.SSSZ` text: the `strftime('%Y-%m-%dT%H:%M:%fZ','now')` defaults match `toISOString()` byte-for-byte in shape, so TEXT comparison stays chronological as long as every writer binds ISO strings (never SQLite `now()`/`CURRENT_TIMESTAMP` output, which is space-separated and would sort incorrectly against `T…Z`).
- `activity_events."at"` is quoted in the DDL and indexes; route code should quote it too.
- Single-use grants and the device/code counters rely on the declared columns (`used_at`, `expires_at`, `login_count`, `last_seen`) — no schema-level trickery needed beyond the partial `view_code` unique index, whose collisions the open route retries.

## Deviations from the Postgres reference (and why)

1. **No `code_hash`, no bcrypt.** v5.2 drops bcrypt entirely: every code (personal and legacy group alike) is stored only as the HMAC `code_lookup`. Consequence: Postgres-era codes cannot be migrated by copying hashes; they must be reissued (or imported from plaintext if the council kept a list). The migration-102 format CHECK and the "hash OR lookup" CHECK are subsumed by `code_lookup TEXT NOT NULL UNIQUE`.
2. **RLS, SECURITY DEFINER functions, grants and triggers do not exist in D1.** `is_owner/is_staff/is_active_student`, `verify_access_code*`, `code_allows_student`, `device_policy`, `portal_stats`, `abuse_flags`, `error_summary`, terms helpers and the grant functions become TypeScript in `functions/_lib/` (other owners). Three Postgres triggers have no D1 equivalent and are now code rules: staff/student overlap is impossible by construction (single `role` column on `users`); `documents.uploaded_by` preservation must be honoured by never UPDATEing that column; the documents audit trigger's `staff_action` rows must be inserted by the upload/delete routes.
3. **`access_codes_public` is a plain view** (kept for parity, including computed `students_used`); there are no grants behind it, so route code must never SELECT `code_lookup` into a response — list codes through the view or an explicit safe column list only.
4. **`idx_activity_events_id_desc` omitted**: the INTEGER PRIMARY KEY is the rowid, so id-ordered pagination already uses it.
5. **`meta` table added** (not in Postgres): v5.5 retention purge needs a "last purge" marker; `meta(key, value, updated_at)` provides it (e.g. key `last_activity_purge`).
6. **`users.disabled_at` added**: council removal sets it (row kept for FK integrity); session re-derivation refuses disabled users, replacing the Postgres auth-ban mechanism.
7. **Stricter-from-day-one checks** that Postgres added NOT VALID in 102 (non-blank label/name/title/course, non-negative counters/sizes, `login_events` role required): a fresh D1 schema enforces them all immediately. `bound_email` is also forced lowercase, so staff code must normalize before insert.

## What another owner must do

- **c02/c03 (crypto/auth/device/activity):** store `sessions.id_hash` as the lowercase hex SHA-256 of the raw cookie id; insert `users` + `students` together in one `DB.batch()` and keep their duplicated `email`/`full_name` in sync, emails always `lower(trim(...))`; bind ISO timestamp strings from JS for every comparison (`expires_at > ?`, `last_seen > ?`); when recording a login, supply a valid `login_events.role` (the column is NOT NULL).
- **c05 (documents/grants):** decide the R2 key format once (`<semester>/<track>/<sha256-24>.pdf>` per v5.4) — the UNIQUE `storage_path` turns a duplicate key into a constraint error the route maps to 409; insert the `staff_action` activity row in the same batch as the document insert (no trigger); consume grants with the single `UPDATE ... WHERE used_at IS NULL AND expires_at > <iso now> ... RETURNING` statement the schema is shaped for.
- **c06 (staffPeople):** write codes only as `code_lookup` (64-char lowercase hex of the peppered HMAC), lowercase `bound_email`, and never return `code_lookup` in any payload.
- **c07 (staffInsights):** owner-hiding is query-side (join `users` and exclude `role = 'owner'` for non-owner callers; also exclude owner-email `login_failed` rows by joining users on lower(email)); read detail fields with `json_extract(detail, '$.kind')` / `'$.message'`.
- **c09/c10 (scripts/docs):** replace the placeholder `database_id` before any remote deploy, run `wrangler d1 create edusphere` + `wrangler r2 bucket create edusphere-library` first, and bootstrap the owner as a `users` row with `role='owner'` (no `students` row). Do not edit `0001_init.sql` after it is applied remotely — add `0002_*.sql` instead; the `IF NOT EXISTS` guards make local re-runs safe but will not alter existing tables.
