-- 105: allow every level of the archive, not only LS1-LS3.
--   LS1..LS9  licence semesters (the archive has L1-S1 .. L3-S6)
--   MS1..MS4  master semesters (M1-S1, M1-S2, M2-S1, M2-S2)
--   CONCOURS  competitive-exam papers
--   OLD       old sessions
-- Idempotent: drops the old inline CHECK (auto-named documents_semester_check)
-- and re-adds a wider one.

alter table public.documents drop constraint if exists documents_semester_check;
alter table public.documents drop constraint if exists documents_semester_check1;
alter table public.documents
  add constraint documents_semester_check
  check (semester ~ '^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$');

comment on column public.documents.semester is 'Level code: LS1-LS9 (licence semesters), MS1-MS9 (master semesters), CONCOURS or OLD.';
