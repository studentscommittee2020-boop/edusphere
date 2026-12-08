-- EduSphere student exam portal — D1 (SQLite) schema v5.3
-- ============================================================================
-- ONE initial migration porting supabase/migrations/100-107 faithfully to
-- Cloudflare D1. Apply with:
--   wrangler d1 migrations apply DB --local
--   wrangler d1 migrations apply DB --remote
--
-- Porting rules applied throughout:
--   * Postgres uuid / bigserial / timestamptz / boolean / jsonb become
--     TEXT ids (crypto.randomUUID()), INTEGER PRIMARY KEY AUTOINCREMENT,
--     ISO-8601 UTC TEXT timestamps, INTEGER 0/1 booleans, TEXT json
--     guarded by json_valid().
--   * Timestamps are stored as e.g. 2026-12-08T10:30:00.000Z so plain
--     TEXT comparison is chronological. Application code binds
--     new Date().toISOString() values; the strftime defaults below are
--     only a fallback for direct SQL inserts and use the same format.
--     NEVER compare stored timestamps against CURRENT_TIMESTAMP output
--     (space-separated, no T/Z): mixing formats breaks ordering.
--   * RLS, SECURITY DEFINER functions, triggers and grants do not exist
--     in D1: every access rule is enforced by the Pages Function code
--     with bound parameters. The schema therefore concentrates on
--     tables, CHECK constraints, foreign keys and indexes.
--   * Foreign keys are declared with the same ON DELETE actions as the
--     Postgres reference. When inspecting with a local sqlite3 CLI run
--     PRAGMA foreign_keys = ON first (that pragma is a comment here
--     because D1 migration files must stay plain DDL/DML).
--   * Idempotent by construction (IF NOT EXISTS). Once applied in
--     production, later changes go in migrations/0002_*.sql — editing an
--     applied migration does not re-run it.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- users — unified identity table (replaces auth.users + user_roles).
-- One row per person with exactly one role. Students authenticate with a
-- shared/personal access code and have no password (password_hash NULL);
-- council and owner authenticate with PBKDF2 password hashes. The
-- students profile table duplicates email/full_name exactly as the
-- Postgres schema duplicated them from auth.users; writers must keep
-- both in sync inside one DB.batch().
-- disabled_at is set when a council account is removed (the row is kept
-- so audit rows keep a valid foreign key; getCaller refuses disabled
-- users on every request).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE
                CHECK (email = lower(email) AND trim(email) <> ''),
  full_name     TEXT NOT NULL CHECK (trim(full_name) <> ''),
  password_hash TEXT,
  role          TEXT NOT NULL CHECK (role IN ('student', 'council', 'owner')),
  disabled_at   TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (role = 'student' OR (password_hash IS NOT NULL AND password_hash <> ''))
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

-- ----------------------------------------------------------------------------
-- meta — tiny key/value store. Used by the retention sweep to remember
-- when purge_old_activity last ran (v5.5: once per day), and available
-- for other one-row operational markers.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- ----------------------------------------------------------------------------
-- access_codes — student entry codes (v4 personal codes + legacy group
-- codes, both stored ONLY as the keyed lookup; no bcrypt anywhere, v5.2).
-- code_lookup = hex(HMAC_SHA256(ACCESS_CODE_PEPPER, upper(trim(code)))).
-- max_students NULL = group code (unlimited students); otherwise at most
-- that many student rows may bind to the code. bound_email optionally
-- pre-binds the code to one lowercase email, compared case-insensitively
-- by the sign-in code. Codes are deactivated/expired, never deleted, so
-- students.access_code_id references stay meaningful.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS access_codes (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL CHECK (trim(label) <> ''),
  code_lookup   TEXT NOT NULL UNIQUE
                CHECK (length(code_lookup) = 64 AND code_lookup = lower(code_lookup)),
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  expires_at    TEXT,
  max_students  INTEGER CHECK (max_students IS NULL OR max_students >= 1),
  bound_email   TEXT CHECK (
                  bound_email IS NULL
                  OR (trim(bound_email) <> '' AND bound_email = lower(bound_email))
                ),
  created_by    TEXT REFERENCES users (id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_access_codes_active_expires
  ON access_codes (active, expires_at);
CREATE INDEX IF NOT EXISTS idx_access_codes_created_by
  ON access_codes (created_by);

-- ----------------------------------------------------------------------------
-- students — student profile, one per student user. A user is a student
-- when users.role = 'student' AND a row exists here; status = 'revoked'
-- is a hard stop enforced on every request (session re-derivation), as
-- is an inactive/expired linked access code. email is stored lowercase
-- (enforced) because sign-in looks users up by lower(email).
-- No ON DELETE action on access_code_id matches the Postgres original
-- (NO ACTION): a code that students reference cannot disappear under a
-- live student row; codes are deactivated instead of deleted.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS students (
  user_id        TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  full_name      TEXT NOT NULL CHECK (trim(full_name) <> ''),
  email          TEXT NOT NULL UNIQUE
                 CHECK (email = lower(email) AND trim(email) <> ''),
  access_code_id TEXT REFERENCES access_codes (id),
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'revoked')),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_login_at  TEXT,
  login_count    INTEGER NOT NULL DEFAULT 0 CHECK (login_count >= 0)
);

CREATE INDEX IF NOT EXISTS idx_students_access_code_id
  ON students (access_code_id);
CREATE INDEX IF NOT EXISTS idx_students_status_created_at
  ON students (status, created_at DESC);

-- ----------------------------------------------------------------------------
-- sessions — HttpOnly cookie sessions (v5.2). The cookie carries the raw
-- 32-byte random id (base64url); only its SHA-256 (lowercase hex) is
-- stored here, never the id itself. last_seen_at drives the sliding
-- refresh (extend expires_at when the session is over 30 minutes old);
-- revoked_at is set on sign-out and checked on every request.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sessions (
  id_hash      TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id    TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id
  ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
  ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_device_id
  ON sessions (device_id);

-- ----------------------------------------------------------------------------
-- documents — library PDFs. storage_path is the R2 object key
-- (<semester>/<track>/<sha256-24>.pdf under v5, <semester>/<track>/<uuid>.pdf
-- in the Postgres reference) and is unique so a path never points at two
-- documents. semester accepts the migration-105 archive: LS1-LS9, MS1-MS9,
-- CONCOURS, OLD — written as an explicit IN list (SQLite has no REGEXP).
-- uploaded_by is provenance: route code must never change it on UPDATE
-- (the Postgres preserve-trigger becomes a code rule in D1).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documents (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL CHECK (trim(title) <> ''),
  semester     TEXT NOT NULL CHECK (semester IN (
                 'LS1', 'LS2', 'LS3', 'LS4', 'LS5',
                 'LS6', 'LS7', 'LS8', 'LS9',
                 'MS1', 'MS2', 'MS3', 'MS4', 'MS5',
                 'MS6', 'MS7', 'MS8', 'MS9',
                 'CONCOURS', 'OLD'
               )),
  track        TEXT NOT NULL CHECK (track IN ('french', 'english', 'arabic')),
  course       TEXT NOT NULL CHECK (trim(course) <> ''),
  kind         TEXT NOT NULL CHECK (kind IN ('past_exam', 'mock_exam', 'guide', 'notes', 'other')),
  exam_type    TEXT CHECK (
                 exam_type IS NULL
                 OR exam_type IN ('midterm', 'final', 'resit', 'other')
               ),
  year         INTEGER CHECK (year IS NULL OR (year BETWEEN 2000 AND 2100)),
  storage_path TEXT NOT NULL UNIQUE,
  file_size    INTEGER NOT NULL DEFAULT 0 CHECK (file_size >= 0),
  uploaded_by  TEXT REFERENCES users (id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Library filtering (semester/track/course/kind/exam_type/year), the
-- grouped course aggregation, and the newest-first ordering inside a
-- course. The wide composite also serves the courses endpoint grouping.
CREATE INDEX IF NOT EXISTS idx_documents_semester_track_course
  ON documents (semester, track, course);
CREATE INDEX IF NOT EXISTS idx_documents_library_order
  ON documents (semester, track, course, kind, exam_type, year DESC, title);
CREATE INDEX IF NOT EXISTS idx_documents_kind_year
  ON documents (kind, year DESC);
CREATE INDEX IF NOT EXISTS idx_documents_exam_type_year
  ON documents (exam_type, year DESC);
CREATE INDEX IF NOT EXISTS idx_documents_course_kind
  ON documents (course, kind, exam_type, year DESC);
CREATE INDEX IF NOT EXISTS idx_documents_track_course
  ON documents (track, course);
CREATE INDEX IF NOT EXISTS idx_documents_uploaded_by
  ON documents (uploaded_by);
CREATE INDEX IF NOT EXISTS idx_documents_created_at
  ON documents (created_at DESC);

-- ----------------------------------------------------------------------------
-- document_views — audit trail of who opened what. One row per delivered
-- (stamped) document, inserted by the open route after the delivery
-- grant is consumed. view_code is the per-view serial (8 chars from
-- ABCDEFGHJKMNPQRSTUVWXYZ23456789): unique when present via a partial
-- unique index, exactly like migration 107; the writer retries on
-- collision. user_id is SET NULL on user deletion so the viewing
-- history survives account removal; document deletion cascades.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS document_views (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  user_id     TEXT REFERENCES users (id) ON DELETE SET NULL,
  view_code   TEXT,
  viewed_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_document_views_view_code
  ON document_views (view_code)
  WHERE view_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_document_views_document_id
  ON document_views (document_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_views_user_id
  ON document_views (user_id, viewed_at DESC);
CREATE INDEX IF NOT EXISTS idx_document_views_viewed_at
  ON document_views (viewed_at DESC);

-- ----------------------------------------------------------------------------
-- delivery_grants — two-call document open (v4.1.5). A grant is minted
-- after every check passes and consumed exactly once by ONE UPDATE ...
-- WHERE used_at IS NULL AND expires_at > ? RETURNING (SQLite/D1), bound
-- to user, document and (when set) device. Rows are short-lived; the
-- purge deletes rows older than 1 day.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delivery_grants (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  device_id   TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_delivery_grants_user_created
  ON delivery_grants (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_grants_created_at
  ON delivery_grants (created_at);
CREATE INDEX IF NOT EXISTS idx_delivery_grants_document_id
  ON delivery_grants (document_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- terms_acceptances — one row per (user, terms version). current version
-- is 'v1' (the TypeScript port owns the string; bump it there to force
-- re-acceptance). Written only by the terms route after verifying the
-- caller is an active student.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS terms_acceptances (
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  version     TEXT NOT NULL,
  accepted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ip          TEXT,
  device_id   TEXT,
  PRIMARY KEY (user_id, version)
);

-- ----------------------------------------------------------------------------
-- login_events — one row per successful sign-in (any role), with the v3
-- device facts captured at sign-in time. Written only by the sign-in
-- code via recordLoginDevice. role is required and restricted to the
-- three contract roles (migration 102 hardening, enforced from day one
-- here because the schema is fresh).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS login_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('owner', 'council', 'student')),
  logged_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  device_id   TEXT,
  ip          TEXT,
  country     TEXT,
  city        TEXT,
  browser     TEXT,
  os          TEXT,
  device_type TEXT,
  user_agent  TEXT,
  screen      TEXT,
  language    TEXT,
  timezone    TEXT
);

CREATE INDEX IF NOT EXISTS idx_login_events_logged_at
  ON login_events (logged_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_events_user_id_logged_at
  ON login_events (user_id, logged_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_events_role_logged_at
  ON login_events (role, logged_at DESC);

-- ----------------------------------------------------------------------------
-- user_devices — one row per (user, device), upserted at every sign-in
-- (login_count + 1, last_seen refreshed, last known facts preserved when
-- a later payload omits one). Backs the 30-day device allowance: the
-- policy counts distinct device_id rows with last_seen in the window.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_devices (
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL,
  first_seen   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  login_count  INTEGER NOT NULL DEFAULT 0 CHECK (login_count >= 0),
  last_ip      TEXT,
  last_country TEXT,
  browser      TEXT,
  os           TEXT,
  device_type  TEXT,
  screen       TEXT,
  language     TEXT,
  timezone     TEXT,
  user_agent   TEXT,
  PRIMARY KEY (user_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_user_devices_user_last_seen
  ON user_devices (user_id, last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_user_devices_device_id
  ON user_devices (device_id);
CREATE INDEX IF NOT EXISTS idx_user_devices_last_seen
  ON user_devices (last_seen DESC);

-- ----------------------------------------------------------------------------
-- activity_events — append-only audit stream (v3): logins, failed
-- logins, page views, document opens/closes, violations, client errors,
-- staff actions, consent. Only Pages Function code writes here (the
-- Postgres documents audit trigger becomes explicit inserts in the
-- upload/delete routes). severity: 0 ordinary, 1 watch, 2 act now.
-- detail is JSON TEXT (flat primitives after cleanDetail), validated
-- with json_valid; read fields back with json_extract(detail, '$.kind')
-- etc. Rows are kept 180 days (retention purge).
-- `at` is quoted everywhere: it is a legal bare identifier in SQLite but
-- quoting keeps every query unambiguous.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activity_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  "at"        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  user_id     TEXT REFERENCES users (id) ON DELETE SET NULL,
  email       TEXT,
  full_name   TEXT,
  role        TEXT CHECK (role IS NULL OR role IN ('owner', 'council', 'student')),
  event       TEXT NOT NULL CHECK (event IN (
                'login', 'login_failed', 'logout', 'page', 'doc_view',
                'doc_open', 'doc_close', 'violation', 'client_error',
                'staff_action', 'consent'
              )),
  doc_id      TEXT REFERENCES documents (id) ON DELETE SET NULL,
  doc_title   TEXT,
  path        TEXT,
  session_id  TEXT,
  device_id   TEXT,
  ip          TEXT,
  country     TEXT,
  city        TEXT,
  user_agent  TEXT,
  browser     TEXT,
  os          TEXT,
  device_type TEXT,
  screen      TEXT,
  language    TEXT,
  timezone    TEXT,
  severity    INTEGER NOT NULL DEFAULT 0 CHECK (severity BETWEEN 0 AND 2),
  detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail))
);

-- Per-user timelines (student drawer), global and per-event feeds,
-- retention sweeps, and the shared-device / shared-IP abuse queries.
-- ORDER BY id DESC (before-id pagination) is served by the INTEGER
-- PRIMARY KEY itself; the Postgres idx_activity_events_id_desc is not
-- recreated because it would be a redundant copy of the rowid index.
CREATE INDEX IF NOT EXISTS idx_activity_events_user_at
  ON activity_events (user_id, "at" DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_at
  ON activity_events ("at" DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_event_at
  ON activity_events (event, "at" DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_device_id
  ON activity_events (device_id);
CREATE INDEX IF NOT EXISTS idx_activity_events_ip
  ON activity_events (ip);
CREATE INDEX IF NOT EXISTS idx_activity_events_severity_at
  ON activity_events (severity, "at" DESC);

-- ----------------------------------------------------------------------------
-- login_attempts — rate-limit ledger for sign-in (and track) throttling.
-- registerAttempt counts rows for a key inside the window and inserts
-- atomically with a single INSERT ... SELECT ... WHERE (SELECT COUNT...)
-- statement; old rows are purged opportunistically on each sign-in.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS login_attempts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  key          TEXT NOT NULL,
  attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_key_attempted_at
  ON login_attempts (key, attempted_at);
CREATE INDEX IF NOT EXISTS idx_login_attempts_attempted_at
  ON login_attempts (attempted_at);

-- ----------------------------------------------------------------------------
-- access_codes_public — client-safe listing parity with migration 107:
-- the same safe columns plus max_students, bound_email and the computed
-- students_used, and deliberately NO code_lookup. In D1 there are no
-- grants to police this; route code must treat code_lookup the same way
-- (never select it into a staff-facing response) and may list codes
-- through this view. Kept last so the students subquery can reference
-- the students table.
-- ----------------------------------------------------------------------------
DROP VIEW IF EXISTS access_codes_public;
CREATE VIEW access_codes_public AS
SELECT
  ac.id,
  ac.label,
  ac.active,
  ac.expires_at,
  ac.created_at,
  ac.max_students,
  ac.bound_email,
  (
    SELECT COUNT(*)
    FROM students s
    WHERE s.access_code_id = ac.id
  ) AS students_used
FROM access_codes ac;
