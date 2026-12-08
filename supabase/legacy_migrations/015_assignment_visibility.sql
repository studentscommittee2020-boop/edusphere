-- EduSphere v2 — migration 015
--
-- Fixes assignment visibility so it follows real course ENROLMENT instead of
-- live, mutable profile fields (profiles.major/semester/track) — closing two
-- confirmed defects from a business-logic audit of migration 008's
-- assignment_visible_to_current_student():
--
--   1. Visibility could be silently revoked by a routine data refresh. Those
--      three profile fields were overwritten on every university sync, so a
--      student whose semester advanced mid-assignment lost sight of it. A
--      stopgap in supabase/functions/university-sync/index.ts now freezes
--      each field after it is first set — see that file's comment block —
--      which stops the silent revocation but has its own cost: a
--      legitimately promoted student's profile stops tracking the
--      university, and staff must correct it by hand. That stopgap is left
--      exactly as-is by this migration — see the report accompanying this
--      change for whether it can now be reverted; reverting it is explicitly
--      out of scope here.
--
--   2. Assignments were not actually scoped to a course.
--      src/pages/DoctorWorkspace.tsx created every assignment with
--      course_id NULL and targeted it with free-text major/semester inputs
--      that defaulted to empty — which, under 008's predicate, means "every
--      verified student in the institution". Fixed in the same change set as
--      this migration: the assignment form now requires a course drawn from
--      the doctor's own doctor_courses (migration 012), exactly like the
--      exam-submission section already does, and target_major/
--      target_semester/target_track become optional constrained selects,
--      never free text.
--
-- The durable model this migration implements: a student sees a
-- course-scoped assignment (course_id IS NOT NULL) when they are actually
-- ENROLLED in that course (public.student_enrollments / migration 009's
-- current_student_course_ids()), not when their live profile happens to
-- match a text field. target_major/target_semester/target_track remain
-- available as an ADDITIONAL narrowing filter a doctor may deliberately set
-- on top of the course (e.g. the same course taught to two tracks) — they
-- can only narrow who among the enrolled students sees it; they can never
-- substitute for enrolment as the grant itself, because the course-scoped
-- branch below is already gated on enrolment before either filter is even
-- consulted.
--
-- assignment.course_id IS NULL is LEGACY: every assignment row live in the
-- database today predates course-scoped assignments (008's original
-- free-text-only design, now closed off in the UI). Those rows must not be
-- orphaned by this migration, so the untouched 008 profile-match rule is
-- preserved as a fallback for that case ONLY — flagged here and again
-- inline below so a future reader does not mistake it for the intended
-- path. No new course_id-NULL assignment should be created going forward
-- (the UI change enforces this), so this fallback should see decreasing use
-- over time.
--
-- Also added: a student who already has a submission on an assignment keeps
-- visibility into it regardless of what happens to their enrolment (or, for
-- a legacy row, their profile) afterwards — someone mid-submission or later
-- should never lose the ability to see what they turned in, read feedback,
-- or (while allow_late/max_submissions still permit it) submit again. This
-- mirrors the reasoning in migration 009's own postmortem about not letting
-- a routine data refresh erase a student's view into work already under way.
--
-- CREATE OR REPLACE only — both function signatures stay byte-identical to
-- 008/012: assignments_select_doctor_or_student (008) and
-- get_user_dashboard_stats (010) call assignment_visible_to_current_student
-- by name via RLS/SQL, and PostgREST resolves assignment_visible_to_student
-- by (name, parameter names/types). Renaming or reordering parameters here
-- would silently break all three without a visible error. Neither function's
-- grants change: CREATE OR REPLACE preserves existing ACLs in Postgres, and
-- neither function needs a different one than it already has (008 left
-- assignment_visible_to_current_student at its default PUBLIC-execute grant,
-- callable only in practice via the SECURITY DEFINER/RLS call sites that
-- reference it; 012 explicitly REVOKEd assignment_visible_to_student from
-- PUBLIC/anon/authenticated, callable only from other SECURITY DEFINER
-- functions such as submit_assignment()).
--
-- UNVERIFIED against a live database, like 009+: no local Supabase, no
-- staging, no psql. Every table/column/function referenced below was
-- hand-checked against 001-014 by reading those files directly (a
-- `supabase db reset` dry run is still required before this goes near
-- production).

-- ═══════════════════════════════════════════════════════════════════════════
-- assignment_visible_to_current_student(p_assignment_id) — 008. Backs the
-- assignments_select_doctor_or_student RLS policy (008) and
-- get_user_dashboard_stats() (010) directly by name. Signature unchanged.
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.assignment_visible_to_current_student(p_assignment_id UUID)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.assignments assignment
    JOIN public.profiles student ON student.id = auth.uid()
    WHERE assignment.id = p_assignment_id
      AND assignment.published_at IS NOT NULL
      AND public.is_verified_student()
      AND (
        -- Course-scoped — the intended path going forward. Enrolment is the
        -- GRANT. target_major/target_semester/target_track — only where a
        -- doctor has deliberately set them — NARROW further within the
        -- enrolled cohort; a NULL target on any of the three imposes no
        -- extra restriction, but none of the three can ever substitute for
        -- enrolment, because this whole branch already requires it.
        (
          assignment.course_id IS NOT NULL
          AND assignment.course_id IN (SELECT public.current_student_course_ids())
          AND (assignment.target_major IS NULL OR assignment.target_major = student.major)
          AND (assignment.target_semester IS NULL OR assignment.target_semester = student.semester)
          AND (assignment.target_track IS NULL OR assignment.target_track = student.track)
        )
        OR
        -- LEGACY ONLY: course_id IS NULL predates course-scoped assignments.
        -- Untouched 008 behaviour — the profile-field match is the sole
        -- grant — kept as a fallback so existing rows are not orphaned. The
        -- UI no longer creates rows in this shape; do not extend this
        -- branch or rely on it for anything new.
        (
          assignment.course_id IS NULL
          AND (assignment.target_major IS NULL OR assignment.target_major = student.major)
          AND (assignment.target_semester IS NULL OR assignment.target_semester = student.semester)
          AND (assignment.target_track IS NULL OR assignment.target_track = student.track)
        )
        OR
        -- A student who already has a submission on this assignment keeps
        -- visibility regardless of the two grants above, so a later
        -- enrolment change (or, for a legacy row, a profile change) cannot
        -- hide work already under way.
        EXISTS (
          SELECT 1 FROM public.assignment_submissions submission
          WHERE submission.assignment_id = assignment.id
            AND submission.student_id = auth.uid()
        )
      )
  );
$$ LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public;

-- ═══════════════════════════════════════════════════════════════════════════
-- assignment_visible_to_student(p_assignment_id, p_student_id) — 012,
-- parameterised sibling used by submit_assignment() to evaluate visibility
-- against the ACTING identity (impersonation target or real caller) rather
-- than always auth.uid(). Kept in lockstep with the function above so the
-- two can never diverge; the only structural difference is the explicit
-- p_student_id argument and reading student_enrollments directly, because
-- current_student_course_ids() is hardwired to auth.uid() and cannot serve
-- an arbitrary student. Signature unchanged — 012 already REVOKEd this from
-- PUBLIC/anon/authenticated; ACLs are untouched by CREATE OR REPLACE, so no
-- REVOKE/GRANT is repeated here.
-- ═══════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION public.assignment_visible_to_student(p_assignment_id UUID, p_student_id UUID)
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.assignments assignment
    JOIN public.profiles student ON student.id = p_student_id
    WHERE assignment.id = p_assignment_id
      AND assignment.published_at IS NOT NULL
      AND public.is_target_role(p_student_id, 'student')
      AND (
        (
          assignment.course_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM public.student_enrollments enrollment
            WHERE enrollment.student_id = p_student_id
              AND enrollment.course_id = assignment.course_id
              AND enrollment.status IN ('enrolled', 'completed')
          )
          AND (assignment.target_major IS NULL OR assignment.target_major = student.major)
          AND (assignment.target_semester IS NULL OR assignment.target_semester = student.semester)
          AND (assignment.target_track IS NULL OR assignment.target_track = student.track)
        )
        OR
        -- LEGACY ONLY — see the twin comment on
        -- assignment_visible_to_current_student() above; both branches are
        -- kept semantically identical between the two functions.
        (
          assignment.course_id IS NULL
          AND (assignment.target_major IS NULL OR assignment.target_major = student.major)
          AND (assignment.target_semester IS NULL OR assignment.target_semester = student.semester)
          AND (assignment.target_track IS NULL OR assignment.target_track = student.track)
        )
        OR
        EXISTS (
          SELECT 1 FROM public.assignment_submissions submission
          WHERE submission.assignment_id = assignment.id
            AND submission.student_id = p_student_id
        )
      )
  );
$$ LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public;
