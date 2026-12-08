-- 106: make the library scale to thousands of documents.
-- PostgREST returns at most 1000 rows per request, so the course list must be
-- aggregated in the database instead of fetched row by row.

create index if not exists idx_documents_level_track_course
  on public.documents (semester, track, course);
create index if not exists idx_documents_course_kind
  on public.documents (course, kind, exam_type, year desc);

-- Counts per level / track / course / kind. SECURITY INVOKER: the caller's RLS
-- applies, so a student without active access gets no rows.
create or replace function public.library_courses()
returns table (semester text, track text, course text, kind text, doc_count bigint)
language sql
stable
security invoker
set search_path = public
as $$
  select d.semester, d.track, d.course, d.kind, count(*)::bigint as doc_count
  from public.documents d
  group by d.semester, d.track, d.course, d.kind
  order by d.semester, d.track, d.course, d.kind;
$$;

revoke all on function public.library_courses() from public, anon;
grant execute on function public.library_courses() to authenticated;
comment on function public.library_courses() is 'Aggregated library facets (level, track, course, kind, count). SECURITY INVOKER so RLS decides what a caller can count.';
