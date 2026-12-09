-- ----------------------------------------------------------------------------
-- 0002_storage.sql — staff-only storage hub (books, course material, extras).
--
-- Nothing in these tables is ever reachable by a student: the student
-- library reads only `documents`. Files live in the same private R2 bucket
-- under the key prefix `storage/`, one current version per file. Content
-- that is already stored (same SHA-256) is refused, so there are no
-- redundant copies. When a new version replaces an old one, the old
-- object is purged from R2 (the version row stays as history, with
-- purged_at set) and every linked student document is flagged for review.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS storage_files (
  id                 TEXT PRIMARY KEY,
  title              TEXT NOT NULL CHECK (trim(title) <> ''),
  category           TEXT NOT NULL CHECK (category IN (
                       'book', 'course', 'extra', 'update', 'exam_source', 'other'
                     )),
  course             TEXT,
  semester           TEXT,
  current_version_id TEXT,
  created_by         TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_storage_files_category ON storage_files (category, title);
CREATE INDEX IF NOT EXISTS idx_storage_files_updated ON storage_files (updated_at DESC);

CREATE TABLE IF NOT EXISTS storage_versions (
  id            TEXT PRIMARY KEY,
  file_id       TEXT NOT NULL REFERENCES storage_files (id) ON DELETE CASCADE,
  version       INTEGER NOT NULL CHECK (version >= 1),
  r2_key        TEXT NOT NULL,
  original_name TEXT NOT NULL,
  size          INTEGER NOT NULL DEFAULT 0 CHECK (size >= 0),
  sha256        TEXT,
  note          TEXT,
  uploaded_by   TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  purged_at     TEXT,
  UNIQUE (file_id, version)
);
-- No two live versions may hold the same content.
CREATE UNIQUE INDEX IF NOT EXISTS uq_storage_versions_sha
  ON storage_versions (sha256) WHERE sha256 IS NOT NULL AND purged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_storage_versions_file
  ON storage_versions (file_id, version DESC);

-- Which student documents (exams, mock exams, summaries) were built from
-- which stored file. needs_review is raised whenever the file gets a new
-- version and cleared by staff after they have checked the document.
CREATE TABLE IF NOT EXISTS storage_links (
  file_id      TEXT NOT NULL REFERENCES storage_files (id) ON DELETE CASCADE,
  document_id  TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
  flagged_at   TEXT,
  reviewed_at  TEXT,
  reviewed_by  TEXT REFERENCES users (id) ON DELETE SET NULL,
  PRIMARY KEY (file_id, document_id)
);
CREATE INDEX IF NOT EXISTS idx_storage_links_review
  ON storage_links (needs_review, file_id);
CREATE INDEX IF NOT EXISTS idx_storage_links_document
  ON storage_links (document_id);
