import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  ClipboardList,
  FileText,
  RotateCcw,
  X,
  type LucideIcon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import * as portalApi from '@/services/portalApi';
import type {
  CourseOption,
  ExamTypeFilter,
  LevelCountOption,
  LibrarySort,
  TrackCountOption,
} from '@/components/library/LibraryFilters';
import DocumentCard, { EXAM_TYPE_LABELS, TRACK_LABELS } from '@/components/library/DocumentCard';
import { LibraryFilters } from '@/components/library/LibraryFilters';
import { LEVELS, isLevelCode, levelLabel, levelShort } from '@/lib/levels';
import { cn } from '@/lib/utils';
import type { DocKind, DocumentFilters, ExamType, PortalDocument, Track } from '@/types/portal';

export type LibrarySection = 'exams' | 'mock' | 'summaries';

export interface LibraryProps {
  embeddedSection?: LibrarySection;
}

const SECTION_ORDER: ReadonlyArray<LibrarySection> = ['exams', 'mock', 'summaries'];

const SECTION_LABELS: Record<LibrarySection, string> = {
  exams: 'Previous exams',
  mock: 'Mock exams',
  summaries: 'Summaries',
};

const SECTION_KINDS: Record<LibrarySection, ReadonlyArray<DocKind>> = {
  exams: ['past_exam'],
  mock: ['mock_exam'],
  summaries: ['guide', 'notes', 'other'],
};

const PRIMARY_KIND_BY_SECTION: Record<LibrarySection, DocKind> = {
  exams: 'past_exam',
  mock: 'mock_exam',
  summaries: 'guide',
};

const SECTION_ICONS: Record<LibrarySection, LucideIcon> = {
  exams: FileText,
  mock: ClipboardList,
  summaries: BookOpen,
};

const EMPTY_COURSE_TITLES: Record<LibrarySection, string> = {
  exams: 'No previous exams for this course yet',
  mock: 'No mock exams for this course yet',
  summaries: 'No summaries for this course yet',
};

const COURSE_PAGE_SIZE = 200;
const SEARCH_PAGE_SIZE = 100;
const MAX_SEARCH_INPUT_CHARS = 100;
const MAX_COURSE_CHARS = 200;
const MAX_ERROR_MESSAGE_CHARS = 500;
const MAX_FACET_ROWS = 5000;
const YEAR_MIN = 2014;

const SEMESTER_1_LEVELS: ReadonlyArray<string> = ['LS1', 'LS3', 'LS5', 'MS1', 'MS3'];
const SEMESTER_2_LEVELS: ReadonlyArray<string> = ['LS2', 'LS4', 'LS6', 'MS2', 'MS4'];
const SEMESTER_1_SET: ReadonlySet<string> = new Set<string>(SEMESTER_1_LEVELS);
const SEMESTER_2_SET: ReadonlySet<string> = new Set<string>(SEMESTER_2_LEVELS);

const SELECTION_STORAGE_KEY = 'edusphere.library.selection.v1';

const TRACK_ORDER: ReadonlyArray<Track> = ['french', 'english', 'arabic'];
const TRACK_SET: ReadonlySet<string> = new Set<string>(TRACK_ORDER);
const DOC_KIND_SET: ReadonlySet<string> = new Set<DocKind>([
  'past_exam',
  'mock_exam',
  'guide',
  'notes',
  'other',
]);

const EXAM_TYPE_ORDER: Record<ExamType, number> = {
  midterm: 0,
  final: 1,
  resit: 2,
  other: 3,
};

interface StoredSelection {
  level: string | null;
  track: Track | null;
  course: string | null;
  courseSemester?: string | null;
  levelChip?: string | null;
  semesterChip?: 1 | 2 | null;
  quickSemester?: 1 | 2 | null;
  examYear?: number | null;
  year?: number | null;
  courseSearch?: string | null;
  allCourseSearch?: string | null;
  search?: string | null;
  globalSearch?: string | null;
  owner?: string | null;
}

interface InitialLibraryState {
  selection: StoredSelection;
  allLevels: boolean;
  courseSemester: string | null;
  examType: ExamTypeFilter;
  sort: LibrarySort;
  search: string;
  semesterChip: 1 | 2 | null;
  examYear: number | null;
  courseSearch: string;
}

interface CourseFacetRow {
  semester: string;
  track: Track;
  course: string;
  kind?: DocKind;
  count: number;
}

interface AllCourseOption {
  semester: string;
  track: Track;
  course: string;
  count: number;
}

interface AllCourseGroup {
  semester: string;
  courses: AllCourseOption[];
}

interface DocumentYearGroup {
  year: number | null;
  label: string;
  documents: PortalDocument[];
}

interface DocumentSessionGroup {
  examType: ExamType | null;
  label: string;
  years: DocumentYearGroup[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTrackValue(value: unknown): value is Track {
  return typeof value === 'string' && TRACK_SET.has(value);
}

function parseSection(value: string | null): LibrarySection {
  return value === 'mock' || value === 'summaries' ? value : 'exams';
}

function parseExamType(value: string | null): ExamTypeFilter {
  return value === 'midterm' || value === 'final' || value === 'resit' || value === 'other'
    ? value
    : 'all';
}

function parseSort(value: string | null): LibrarySort {
  return value === 'oldest' || value === 'title' ? value : 'newest';
}

function parseSemesterChip(value: unknown): 1 | 2 | null {
  if (value === 1 || value === '1' || value === 'semester1' || value === 'Semester 1') {
    return 1;
  }
  if (value === 2 || value === '2' || value === 'semester2' || value === 'Semester 2') {
    return 2;
  }
  return null;
}

function parseExamYearValue(value: unknown): number | null {
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && value.trim() !== '') {
    parsed = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return null;
  }
  const year = Math.trunc(parsed);
  return year >= YEAR_MIN && year <= new Date().getFullYear() ? year : null;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
  }
  return 'We couldn’t load this list just now.';
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function normalizeCourseSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u06d6-\u06dc\u06df-\u06e4\u06e7-\u06fc\u0640]/g, '')
    .toLowerCase();
}

function levelCodeOrder(code: string): number {
  const index = LEVELS.findIndex((option) => option.code === code);
  return index === -1 ? LEVELS.length : index;
}

function examTypeOrder(examType: ExamType | null): number {
  return examType === null ? 4 : EXAM_TYPE_ORDER[examType];
}

function examSessionLabel(examType: ExamType | null): string {
  if (examType === null) return 'No session';
  if (
    Object.prototype.hasOwnProperty.call(EXAM_TYPE_LABELS, examType) &&
    typeof EXAM_TYPE_LABELS[examType] === 'string'
  ) {
    return EXAM_TYPE_LABELS[examType];
  }
  return 'Other exam';
}

function readStoredSelection(ownerIdentity: string): StoredSelection {
  const empty: StoredSelection = {
    level: null,
    track: null,
    course: null,
    courseSemester: null,
    semesterChip: null,
    examYear: null,
    courseSearch: '',
    search: '',
  };
  try {
    if (typeof sessionStorage === 'undefined') {
      return empty;
    }
    const raw = sessionStorage.getItem(SELECTION_STORAGE_KEY);
    if (!raw) {
      return empty;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return empty;
    }
    const storedOwner: unknown = parsed['owner'];
    if (typeof storedOwner !== 'string' || storedOwner !== ownerIdentity) {
      try {
        sessionStorage.removeItem(SELECTION_STORAGE_KEY);
      } catch {
        // Best-effort cleanup only.
      }
      return empty;
    }
    const levelValue: unknown =
      parsed['level'] !== undefined ? parsed['level'] : parsed['semester'];
    const levelChipRaw: unknown =
      parsed['levelChip'] !== undefined
        ? parsed['levelChip']
        : parsed['quickLevel'] !== undefined
          ? parsed['quickLevel']
          : parsed['level_chip'];
    let derivedLevel: string | null;
    if (typeof levelChipRaw === 'string' && isLevelCode(levelChipRaw)) {
      derivedLevel = levelChipRaw;
    } else if (levelChipRaw === 'all') {
      derivedLevel = 'all';
    } else if (
      typeof levelValue === 'string' &&
      (levelValue === 'all' || isLevelCode(levelValue))
    ) {
      derivedLevel = levelValue;
    } else {
      derivedLevel = null;
    }
    const courseSemesterValue: unknown =
      parsed['courseSemester'] !== undefined
        ? parsed['courseSemester']
        : parsed['course_semester'] !== undefined
          ? parsed['course_semester']
          : parsed['semester'];
    const trackValue: unknown = parsed['track'];
    const courseValue: unknown = parsed['course'];
    const course =
      typeof courseValue === 'string' &&
      courseValue.trim() &&
      courseValue.trim().length <= MAX_COURSE_CHARS
        ? courseValue.trim()
        : null;
    const courseSemester =
      typeof courseSemesterValue === 'string' && isLevelCode(courseSemesterValue)
        ? courseSemesterValue
        : null;
    const semesterChipRaw: unknown =
      parsed['semesterChip'] !== undefined
        ? parsed['semesterChip']
        : parsed['quickSemester'] !== undefined
          ? parsed['quickSemester']
          : parsed['semester_chip'];
    const semesterChip = parseSemesterChip(semesterChipRaw);
    const examYearRaw: unknown =
      parsed['examYear'] !== undefined
        ? parsed['examYear']
        : parsed['year'] !== undefined
          ? parsed['year']
          : parsed['exam_year'];
    const examYear = parseExamYearValue(examYearRaw);
    const courseSearchRaw: unknown =
      parsed['courseSearch'] !== undefined ? parsed['courseSearch'] : parsed['allCourseSearch'];
    const courseSearch =
      typeof courseSearchRaw === 'string' ? courseSearchRaw.slice(0, MAX_COURSE_CHARS) : '';
    const searchRaw: unknown =
      parsed['search'] !== undefined ? parsed['search'] : parsed['globalSearch'];
    const globalSearch =
      typeof searchRaw === 'string' ? searchRaw.slice(0, MAX_SEARCH_INPUT_CHARS) : '';
    return {
      level: derivedLevel,
      track: isTrackValue(trackValue) ? trackValue : null,
      course,
      courseSemester: derivedLevel === 'all' ? courseSemester : null,
      levelChip: derivedLevel === 'all' ? null : derivedLevel,
      semesterChip,
      quickSemester: semesterChip,
      examYear,
      year: examYear,
      courseSearch,
      allCourseSearch: courseSearch,
      search: globalSearch,
      globalSearch,
    };
  } catch {
    return empty;
  }
}

function writeStoredSelection(selection: StoredSelection, ownerIdentity: string): void {
  try {
    if (typeof sessionStorage === 'undefined') {
      return;
    }
    sessionStorage.setItem(
      SELECTION_STORAGE_KEY,
      JSON.stringify({ ...selection, owner: ownerIdentity }),
    );
  } catch {
    // Storage can be unavailable. The page still works for this mount.
  }
}

function toFacetCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.trunc(parsed));
    }
  }
  return 0;
}

function parseCourseFacets(data: unknown): CourseFacetRow[] {
  if (!Array.isArray(data)) {
    return [];
  }
  const rows: CourseFacetRow[] = [];
  for (const entry of data) {
    if (rows.length >= MAX_FACET_ROWS) break;
    if (!isRecord(entry)) {
      continue;
    }
    const semesterValue: unknown = entry['semester'];
    const courseValue: unknown = entry['course'];
    const trackValue: unknown = entry['track'];
    if (typeof semesterValue !== 'string' || !semesterValue.trim()) {
      continue;
    }
    if (typeof courseValue !== 'string' || !courseValue.trim()) {
      continue;
    }
    const semester = semesterValue.trim();
    const course = courseValue.trim();
    if (semester.length > 32 || course.length > MAX_COURSE_CHARS) {
      continue;
    }
    if (!isTrackValue(trackValue)) {
      continue;
    }
    const kindValue: unknown = entry['kind'];
    const kind: DocKind | undefined =
      typeof kindValue === 'string' && DOC_KIND_SET.has(kindValue)
        ? (kindValue as DocKind)
        : undefined;
    const countValue: unknown =
      entry['doc_count'] !== undefined ? entry['doc_count'] : entry['count'];
    rows.push({
      semester,
      track: trackValue,
      course,
      ...(kind !== undefined ? { kind } : {}),
      count: toFacetCount(countValue),
    });
  }
  return rows;
}

function buildSessionGroups(documents: PortalDocument[]): DocumentSessionGroup[] {
  const groups: DocumentSessionGroup[] = [];
  for (const doc of documents) {
    let sessionGroup = groups.find((group) => group.examType === doc.exam_type);
    if (!sessionGroup) {
      sessionGroup = {
        examType: doc.exam_type,
        label: examSessionLabel(doc.exam_type),
        years: [],
      };
      groups.push(sessionGroup);
    }
    let yearGroup = sessionGroup.years.find((group) => group.year === doc.year);
    if (!yearGroup) {
      yearGroup = {
        year: doc.year,
        label: doc.year === null ? 'Year not specified' : String(doc.year),
        documents: [],
      };
      sessionGroup.years.push(yearGroup);
    }
    yearGroup.documents.push(doc);
  }
  groups.sort((a, b) => examTypeOrder(a.examType) - examTypeOrder(b.examType));
  for (const sessionGroup of groups) {
    sessionGroup.years.sort((a, b) => {
      if (a.year === null && b.year === null) {
        return 0;
      }
      if (a.year === null) {
        return 1;
      }
      if (b.year === null) {
        return -1;
      }
      return b.year - a.year;
    });
  }
  return groups;
}

interface ErrorStateProps {
  title: string;
  message: string;
  retryLabel: string;
  onRetry: () => void;
  className?: string;
}

function ErrorState({ title, message, retryLabel, onRetry, className }: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn('min-w-0 max-w-full rounded-lg border border-destructive/40 bg-muted p-4', className)}
    >
      <h3 className="text-base font-medium text-foreground">{title}</h3>
      <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
        {message}
      </p>
      <Button
        type="button"
        variant="outline"
        className="mt-3 min-h-11 w-full touch-manipulation motion-reduce:transition-none sm:w-auto"
        onClick={onRetry}
      >
        <RotateCcw aria-hidden="true" className="mr-2 size-4" />
        {retryLabel}
      </Button>
    </div>
  );
}

interface PickerSkeletonProps {
  srLabel: string;
}

function PickerSkeleton({ srLabel }: PickerSkeletonProps) {
  return (
    <div aria-busy="true" className="min-w-0 max-w-full">
      <span role="status" className="sr-only">
        {srLabel}
      </span>
      <div aria-hidden="true" className="space-y-2">
        {Array.from({ length: 4 }).map((_, index) => (
          <div
            key={index}
            className="h-12 w-full animate-pulse rounded-lg bg-muted motion-reduce:animate-none"
          />
        ))}
      </div>
    </div>
  );
}

function DocumentsSkeleton() {
  return (
    <>
      <span role="status" className="sr-only">
        Loading documents…
      </span>
      <div
        aria-hidden="true"
        className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0"
      >
        {Array.from({ length: 6 }).map((_, index) => (
          <div
            key={index}
            className="surface min-h-44 min-w-0 animate-pulse p-4 motion-reduce:animate-none sm:p-5"
          >
            <div className="flex items-start gap-3">
              <div className="size-11 shrink-0 rounded-lg bg-muted" />
              <div className="min-w-0 flex-1 space-y-2 pt-1">
                <div className="h-4 w-4/5 rounded bg-muted" />
                <div className="h-3 w-2/5 rounded bg-muted" />
              </div>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <div className="h-6 w-24 rounded bg-muted" />
              <div className="h-6 w-20 rounded bg-muted" />
            </div>
            <div className="mt-5 h-3 w-1/2 rounded bg-muted" />
          </div>
        ))}
      </div>
    </>
  );
}

export function Library({ embeddedSection }: LibraryProps = {}) {
  const { fullName, user, email, role } = useAuth();
  const selectionOwner = (user?.id || email || fullName || role || 'signed-in')
    .trim()
    .toLowerCase()
    .slice(0, 320);
  const [searchParams, setSearchParams] = useSearchParams();

  const initialRef = useRef<InitialLibraryState | null>(null);
  if (initialRef.current === null) {
    // The council's embedded library tabs always open on all years and levels: a leftover year or semester
    // from earlier browsing made Mock exams and Summaries look empty.
    const stored = readStoredSelection(embeddedSection ? '__embedded__' : selectionOwner);
    const urlLevel = searchParams.get('level') ?? searchParams.get('semester');
    const urlSemesterChipRaw =
      searchParams.get('semester_chip') ??
      searchParams.get('quickSemester') ??
      searchParams.get('semester');
    const urlSemesterChip = parseSemesterChip(urlSemesterChipRaw);
    const urlCourseSemesterRaw =
      searchParams.get('course_semester') ??
      searchParams.get('courseSemester') ??
      (searchParams.get('level') === 'all' ? searchParams.get('semester') : null);
    const urlCourseSemester =
      urlCourseSemesterRaw !== null && isLevelCode(urlCourseSemesterRaw)
        ? urlCourseSemesterRaw
        : null;
    let initialAllLevels = false;
    let initialLevel: string | null = null;
    let initialSemesterChip: 1 | 2 | null = null;
    if (
      urlSemesterChip !== null &&
      (searchParams.get('semester_chip') !== null ||
        searchParams.get('quickSemester') !== null ||
        urlLevel === '1' ||
        urlLevel === '2')
    ) {
      initialAllLevels = true;
      initialSemesterChip = urlSemesterChip;
    } else if (urlLevel === 'all') {
      initialAllLevels = true;
      initialSemesterChip = stored.semesterChip ?? null;
    } else if (urlLevel !== null && isLevelCode(urlLevel)) {
      initialLevel = urlLevel;
    } else if (stored.semesterChip) {
      initialAllLevels = true;
      initialSemesterChip = stored.semesterChip;
    } else if (stored.level === 'all') {
      initialAllLevels = true;
    } else {
      initialLevel = stored.level;
    }
    const urlTrack = searchParams.get('track');
    const urlCourse = searchParams.get('course');
    const urlExamYear = parseExamYearValue(
      searchParams.get('year') ?? searchParams.get('examYear') ?? searchParams.get('exam_year'),
    );
    initialRef.current = {
      selection: {
        level: initialAllLevels ? 'all' : initialLevel,
        track: isTrackValue(urlTrack) ? urlTrack : stored.track,
        course:
          urlCourse !== null && urlCourse.trim()
            ? urlCourse.trim().slice(0, MAX_COURSE_CHARS)
            : stored.course,
        courseSemester: urlCourseSemester ?? stored.courseSemester ?? null,
      },
      allLevels: initialAllLevels,
      courseSemester: initialAllLevels
        ? (urlCourseSemester ?? stored.courseSemester ?? null)
        : null,
      examType: parseExamType(
        searchParams.get('exam_type') ?? searchParams.get('exam') ?? searchParams.get('session'),
      ),
      sort: parseSort(searchParams.get('sort')),
      search: (searchParams.get('q') ?? stored.search ?? '').slice(0, MAX_SEARCH_INPUT_CHARS),
      semesterChip: initialSemesterChip,
      examYear: urlExamYear ?? stored.examYear ?? null,
      courseSearch: stored.courseSearch ?? '',
    };
  }
  const initial = initialRef.current as InitialLibraryState;

  const sectionFromUrl = parseSection(searchParams.get('section'));
  const section: LibrarySection = embeddedSection ?? sectionFromUrl;

  const [allLevels, setAllLevels] = useState<boolean>(() => initial.allLevels);
  const [level, setLevel] = useState<string | null>(() =>
    initial.allLevels ? null : initial.selection.level,
  );
  const [track, setTrack] = useState<Track | null>(() => initial.selection.track);
  const [course, setCourse] = useState<string | null>(() => initial.selection.course);
  const [courseSemester, setCourseSemester] = useState<string | null>(
    () => initial.courseSemester,
  );
  const [semesterChip, setSemesterChip] = useState<1 | 2 | null>(() => initial.semesterChip);
  const [examYear, setExamYear] = useState<number | null>(() => initial.examYear);
  const [allCourseSearch, setAllCourseSearch] = useState<string>(() => initial.courseSearch);
  const [examType, setExamType] = useState<ExamTypeFilter>(() => initial.examType);
  const [sort, setSort] = useState<LibrarySort>(() => initial.sort);
  const [search, setSearch] = useState<string>(() => initial.search);
  const [debouncedSearch, setDebouncedSearch] = useState<string>(() => initial.search);
  const [refreshKey, setRefreshKey] = useState<number>(0);

  const sectionTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const facetsRequestRef = useRef<number>(0);
  const documentsRequestRef = useRef<number>(0);
  const yearRequestRef = useRef<number>(0);
  const selectionOwnerRef = useRef<string>(selectionOwner);
  const savedScrollRef = useRef<number | null>(null);
  const previousCourseRef = useRef<string | null>(initial.selection.course);

  const [facets, setFacets] = useState<CourseFacetRow[]>([]);
  const [hasKindFacets, setHasKindFacets] = useState<boolean>(false);
  const [facetsLoading, setFacetsLoading] = useState<boolean>(true);
  const [facetsError, setFacetsError] = useState<string | null>(null);

  const [yearDocuments, setYearDocuments] = useState<PortalDocument[]>([]);
  const [yearDocsLoading, setYearDocsLoading] = useState<boolean>(false);
  const [yearDocsError, setYearDocsError] = useState<string | null>(null);
  const [yearRefreshKey, setYearRefreshKey] = useState<number>(0);

  const [documents, setDocuments] = useState<PortalDocument[]>([]);
  const [fetchedCount, setFetchedCount] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [documentsLoading, setDocumentsLoading] = useState<boolean>(false);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [loadMoreLoading, setLoadMoreLoading] = useState<boolean>(false);

  const trimmedDebouncedSearch = debouncedSearch.trim();
  const searchActive = trimmedDebouncedSearch.length > 0;
  const effectiveLevel = allLevels ? courseSemester : level;
  const effectiveTrack = track;
  const courseOpened =
    course !== null && effectiveLevel !== null && effectiveTrack !== null;
  const courseReady = !searchActive && courseOpened;

  const updateStandaloneParams = useCallback(
    (updates: Partial<Record<string, string | null>>) => {
      if (embeddedSection) {
        return;
      }
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          for (const [key, value] of Object.entries(updates)) {
            if (value === null || value === undefined || value === '') {
              next.delete(key);
            } else {
              next.set(key, value);
            }
          }
          return next.toString() === previous.toString() ? previous : next;
        },
        { replace: true },
      );
    },
    [embeddedSection, setSearchParams],
  );

  const handleSectionChange = (value: LibrarySection) => {
    if (embeddedSection) {
      return;
    }
    updateStandaloneParams({ section: value });
  };

  const handleSectionTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (index + 1) % SECTION_ORDER.length;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (index - 1 + SECTION_ORDER.length) % SECTION_ORDER.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = SECTION_ORDER.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    const nextSection = SECTION_ORDER[nextIndex];
    if (!nextSection) {
      return;
    }
    handleSectionChange(nextSection);
    sectionTabRefs.current[nextIndex]?.focus();
  };

  const handleLevelChange = useCallback((nextLevel: string | null) => {
    setSemesterChip(null);
    if (nextLevel === null) {
      setAllLevels(true);
      setLevel(null);
    } else {
      setAllLevels(false);
      setLevel(nextLevel);
    }
    setCourse(null);
    setCourseSemester(null);
    setTrack(null);
  }, []);

  const handleTrackChange = useCallback((nextTrack: Track | 'all') => {
    if (nextTrack === 'all') {
      setTrack(null);
      setCourse(null);
      setCourseSemester(null);
      return;
    }
    setTrack(nextTrack);
    setCourse(null);
    setCourseSemester(null);
  }, []);

  const handleCourseChange = useCallback((nextCourse: string | null) => {
    const trimmed = (nextCourse?.trim() ?? '').slice(0, MAX_COURSE_CHARS);
    if (!trimmed) {
      setCourse(null);
      setCourseSemester(null);
      setTrack(null);
      return;
    }
    setCourse(trimmed);
  }, []);

  const handleExamTypeChange = useCallback(
    (value: ExamTypeFilter) => {
      setExamType(value);
      updateStandaloneParams({
        exam_type: value === 'all' ? null : value,
        exam: null,
        session: null,
      });
    },
    [updateStandaloneParams],
  );

  const handleSearchChange = useCallback(
    (value: string) => {
      const capped = value.slice(0, MAX_SEARCH_INPUT_CHARS);
      setSearch(capped);
      updateStandaloneParams({ q: capped.length > 0 ? capped : null });
    },
    [updateStandaloneParams],
  );

  const handleSortChange = useCallback(
    (value: LibrarySort) => {
      setSort(value);
      updateStandaloneParams({ sort: value === 'newest' ? null : value });
    },
    [updateStandaloneParams],
  );

  const focusElementById = useCallback((id: string) => {
    if (typeof window === 'undefined') {
      return;
    }
    window.setTimeout(() => {
      document.getElementById(id)?.focus({ preventScroll: true });
    }, 0);
  }, []);

  const handleSemesterChipChange = (value: 1 | 2 | null) => {
    setSemesterChip(value);
    setAllLevels(true);
    setLevel(null);
    setCourse(null);
    setCourseSemester(null);
    setTrack(null);
  };

  const handleExamYearChange = (value: number | null) => {
    setExamYear(value);
  };

  const handleBackToCourses = useCallback(() => {
    setCourse(null);
    setTrack(null);
    setCourseSemester(null);
  }, []);

  const clearSecondaryFilters = useCallback(() => {
    setExamType('all');
    setSort('newest');
    setSearch('');
    updateStandaloneParams({
      exam_type: null,
      exam: null,
      session: null,
      sort: null,
      q: null,
    });
    const target =
      document.getElementById('library-documents-heading') ??
      document.getElementById('library-search-results-heading');
    target?.focus({ preventScroll: true });
  }, [updateStandaloneParams]);

  useEffect(() => {
    if (!search.trim()) {
      setDebouncedSearch('');
      return;
    }
    const timeoutId = window.setTimeout(() => {
      setDebouncedSearch(search);
    }, 250);
    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [search]);

  useEffect(() => {
    if (selectionOwnerRef.current === selectionOwner) {
      return;
    }
    selectionOwnerRef.current = selectionOwner;
    savedScrollRef.current = null;
    setAllLevels(false);
    setLevel(null);
    setTrack(null);
    setCourse(null);
    setCourseSemester(null);
    setSemesterChip(null);
    setExamYear(null);
    setAllCourseSearch('');
    setExamType('all');
    setSort('newest');
    setSearch('');
    setDebouncedSearch('');
    setDocuments([]);
    setFetchedCount(0);
    setHasMore(false);
    setDocumentsError(null);
    setLoadMoreError(null);
    setYearDocuments([]);
    setYearDocsError(null);
    setYearDocsLoading(false);
  }, [selectionOwner]);

  useEffect(() => {
    const previousCourse = previousCourseRef.current;
    previousCourseRef.current = course;
    if (previousCourse !== null && course === null && savedScrollRef.current !== null) {
      const scrollY = savedScrollRef.current;
      savedScrollRef.current = null;
      if (typeof window !== 'undefined') {
        try {
          window.scrollTo(0, scrollY);
        } catch {
          // Scroll restoration is a nicety only.
        }
      }
      focusElementById('library-course-heading');
    }
  }, [course, focusElementById]);

  useEffect(() => {
    writeStoredSelection(
      {
        level: allLevels ? 'all' : level,
        track,
        course,
        courseSemester: allLevels ? courseSemester : null,
        levelChip: allLevels ? null : level,
        semesterChip,
        quickSemester: semesterChip,
        examYear,
        year: examYear,
        courseSearch: allCourseSearch,
        allCourseSearch,
        search,
        globalSearch: search,
      },
      selectionOwner,
    );
  }, [
    allCourseSearch,
    allLevels,
    course,
    courseSemester,
    examYear,
    level,
    search,
    selectionOwner,
    semesterChip,
    track,
  ]);

  useEffect(() => {
    updateStandaloneParams({
      semester:
        semesterChip !== null ? String(semesterChip) : allLevels ? 'all' : level,
      level: null,
      track,
      course,
      course_semester: allLevels ? courseSemester : null,
      year: examYear !== null ? String(examYear) : null,
    });
  }, [
    allLevels,
    course,
    courseSemester,
    examYear,
    level,
    semesterChip,
    track,
    updateStandaloneParams,
  ]);

  const loadFacets = useCallback(async () => {
    const requestId = facetsRequestRef.current + 1;
    facetsRequestRef.current = requestId;
    setFacetsLoading(true);
    setFacetsError(null);
    try {
      let rows: CourseFacetRow[] = [];
      let rowsHaveKind = false;
      const maybeFacetsFn: unknown = (portalApi as unknown as Record<string, unknown>)[
        'listCourseFacets'
      ];
      if (typeof maybeFacetsFn === 'function') {
        try {
          const data: unknown = await (maybeFacetsFn as () => Promise<unknown>)();
          rows = parseCourseFacets(data);
          rowsHaveKind = rows.some((row) => row.kind !== undefined);
        } catch {
          rows = [];
          rowsHaveKind = false;
        }
      }
      if (rows.length === 0) {
        const data: unknown = await portalApi.listCourses();
        rows = parseCourseFacets(data);
        rowsHaveKind = rows.some((row) => row.kind !== undefined);
      }
      if (facetsRequestRef.current !== requestId) {
        return;
      }
      setFacets(rows);
      setHasKindFacets(rowsHaveKind);
      setFacetsLoading(false);
    } catch (error: unknown) {
      if (facetsRequestRef.current !== requestId) {
        return;
      }
      setFacetsError(getErrorMessage(error));
      setFacetsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFacets();
  }, [loadFacets]);

  useEffect(() => {
    if (examYear === null) {
      setYearDocuments([]);
      setYearDocsLoading(false);
      setYearDocsError(null);
      return;
    }
    let cancelled = false;
    const requestId = yearRequestRef.current + 1;
    yearRequestRef.current = requestId;
    setYearDocsLoading(true);
    setYearDocsError(null);
    portalApi
      .listDocuments({ year: examYear, kind: PRIMARY_KIND_BY_SECTION[section], limit: 500 })
      .then((data) => {
        if (cancelled || yearRequestRef.current !== requestId) {
          return;
        }
        const rows = Array.isArray(data) ? data : [];
        setYearDocuments(rows);
        setYearDocsLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled || yearRequestRef.current !== requestId) {
          return;
        }
        setYearDocsError(getErrorMessage(error));
        setYearDocsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [examYear, section, yearRefreshKey]);

  const sectionFacets = useMemo<CourseFacetRow[]>(() => {
    if (!hasKindFacets) {
      return facets;
    }
    const kinds = SECTION_KINDS[section];
    return facets.filter((row) => row.kind === undefined || kinds.includes(row.kind));
  }, [facets, hasKindFacets, section]);

  const levelCounts = useMemo<LevelCountOption[]>(() => {
    const totals = new Map<string, number>();
    for (const row of sectionFacets) {
      totals.set(row.semester, (totals.get(row.semester) ?? 0) + row.count);
    }
    return Array.from(totals.entries())
      .map(([code, count]) => ({ code, count }))
      .sort(
        (a, b) =>
          levelCodeOrder(a.code) - levelCodeOrder(b.code) ||
          a.code.localeCompare(b.code, 'en'),
      );
  }, [sectionFacets]);

  const trackCounts = useMemo<TrackCountOption[]>(() => {
    if (level === null) {
      return [];
    }
    const totals = new Map<Track, number>();
    for (const row of sectionFacets) {
      if (row.semester === level) {
        totals.set(row.track, (totals.get(row.track) ?? 0) + row.count);
      }
    }
    return TRACK_ORDER.filter((trackOption) => totals.has(trackOption)).map(
      (trackOption) => ({ track: trackOption, count: totals.get(trackOption) ?? 0 }),
    );
  }, [level, sectionFacets]);

  const courseOptions = useMemo<CourseOption[]>(() => {
    if (level === null || track === null) {
      return [];
    }
    const totals = new Map<string, number>();
    for (const row of sectionFacets) {
      if (row.semester === level && row.track === track) {
        totals.set(row.course, (totals.get(row.course) ?? 0) + row.count);
      }
    }
    return Array.from(totals.entries())
      .map(([courseName, count]) => ({
        semester: level,
        track,
        course: courseName,
        count,
      }))
      .sort((a, b) => a.course.localeCompare(b.course, 'en', { sensitivity: 'base' }));
  }, [level, sectionFacets, track]);

  const allCourseOptions = useMemo<AllCourseOption[]>(() => {
    const totals = new Map<
      string,
      { semester: string; track: Track; course: string; count: number }
    >();
    for (const row of sectionFacets) {
      const key = `${row.semester}\u0000${row.track}\u0000${row.course}`;
      const existing = totals.get(key);
      if (existing) {
        existing.count += row.count;
      } else {
        totals.set(key, {
          semester: row.semester,
          track: row.track,
          course: row.course,
          count: row.count,
        });
      }
    }
    return Array.from(totals.values()).sort(
      (a, b) =>
        levelCodeOrder(a.semester) - levelCodeOrder(b.semester) ||
        a.course.localeCompare(b.course, 'en', { sensitivity: 'base' }) ||
        TRACK_ORDER.indexOf(a.track) - TRACK_ORDER.indexOf(b.track),
    );
  }, [sectionFacets]);

  const yearCourseOptions = useMemo<AllCourseOption[]>(() => {
    if (examYear === null) {
      return [];
    }
    const primaryKind = PRIMARY_KIND_BY_SECTION[section];
    const totals = new Map<
      string,
      { semester: string; track: Track; course: string; count: number }
    >();
    for (const doc of yearDocuments) {
      if (doc.year !== examYear || doc.kind !== primaryKind) {
        continue;
      }
      if (typeof doc.semester !== 'string' || !doc.semester.trim()) {
        continue;
      }
      if (typeof doc.course !== 'string' || !doc.course.trim()) {
        continue;
      }
      const semester = doc.semester.trim();
      const courseName = doc.course.trim();
      const key = `${semester}\u0000${doc.track}\u0000${courseName}`;
      const existing = totals.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        totals.set(key, {
          semester,
          track: doc.track,
          course: courseName,
          count: 1,
        });
      }
    }
    return Array.from(totals.values()).sort(
      (a, b) =>
        levelCodeOrder(a.semester) - levelCodeOrder(b.semester) ||
        a.course.localeCompare(b.course, 'en', { sensitivity: 'base' }) ||
        TRACK_ORDER.indexOf(a.track) - TRACK_ORDER.indexOf(b.track),
    );
  }, [examYear, section, yearDocuments]);

  const sourceCourseOptions: AllCourseOption[] =
    examYear !== null ? yearCourseOptions : allCourseOptions;

  const filteredCourses = useMemo<AllCourseOption[]>(() => {
    let allowedLevels: ReadonlySet<string> | null = null;
    if (semesterChip === 1) {
      allowedLevels = SEMESTER_1_SET;
    } else if (semesterChip === 2) {
      allowedLevels = SEMESTER_2_SET;
    } else if (!allLevels && level !== null) {
      allowedLevels = new Set<string>([level]);
    }
    let options = sourceCourseOptions.filter(
      (option) => allowedLevels === null || allowedLevels.has(option.semester),
    );
    const query = normalizeCourseSearchText(allCourseSearch.trim());
    if (query) {
      options = options.filter((option) =>
        normalizeCourseSearchText(option.course).includes(query),
      );
    }
    return options;
  }, [allCourseSearch, allLevels, level, semesterChip, sourceCourseOptions]);

  const allCourseGroups = useMemo<AllCourseGroup[]>(() => {
    const byLevel = new Map<string, AllCourseOption[]>();
    for (const option of filteredCourses) {
      const existing = byLevel.get(option.semester);
      if (existing) {
        existing.push(option);
      } else {
        byLevel.set(option.semester, [option]);
      }
    }
    return Array.from(byLevel.entries())
      .map(([semester, courses]) => ({ semester, courses }))
      .sort((a, b) => levelCodeOrder(a.semester) - levelCodeOrder(b.semester));
  }, [filteredCourses]);

  const presentLevelCodes = useMemo<string[]>(() => {
    const present = new Set<string>(levelCounts.map((option) => option.code));
    const ordered = LEVELS.map((option) => option.code).filter((code) => present.has(code));
    const known = new Set<string>(LEVELS.map((option) => option.code));
    const extras = Array.from(present)
      .filter((code) => !known.has(code))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    return [...ordered, ...extras];
  }, [levelCounts]);

  const examYearOptions = useMemo<ReadonlyArray<number>>(() => {
    const currentYear = new Date().getFullYear();
    const years: number[] = [];
    for (let year = currentYear; year >= YEAR_MIN; year -= 1) {
      years.push(year);
    }
    return years;
  }, []);

  const sectionFacetCounts = useMemo<Record<LibrarySection, number> | null>(() => {
    if (!hasKindFacets) {
      return null;
    }
    const counts: Record<LibrarySection, number> = { exams: 0, mock: 0, summaries: 0 };
    for (const row of facets) {
      if (row.kind === 'past_exam') {
        counts.exams += row.count;
      } else if (row.kind === 'mock_exam') {
        counts.mock += row.count;
      } else if (row.kind !== undefined) {
        counts.summaries += row.count;
      }
    }
    return counts;
  }, [facets, hasKindFacets]);

  const handleSelectCourseOption = (option: AllCourseOption) => {
    savedScrollRef.current =
      typeof window !== 'undefined' && typeof window.scrollY === 'number'
        ? window.scrollY
        : null;
    if (allLevels) {
      setCourseSemester(option.semester);
    } else {
      setLevel(option.semester);
    }
    setTrack(option.track);
    setCourse(option.course);
    focusElementById('library-documents-heading');
  };

  useEffect(() => {
    if (facetsLoading || facetsError !== null) {
      return;
    }
    if (course === null) {
      if (
        !allLevels &&
        level !== null &&
        !sectionFacets.some((row) => row.semester === level)
      ) {
        setAllLevels(true);
        setLevel(null);
        setSemesterChip(null);
      }
      if (track !== null) {
        setTrack(null);
      }
      if (courseSemester !== null) {
        setCourseSemester(null);
      }
      return;
    }
    const openedLevel = allLevels ? courseSemester : level;
    if (openedLevel !== null && track !== null) {
      const exists = facets.some(
        (row) =>
          row.semester === openedLevel && row.course === course && row.track === track,
      );
      if (!exists) {
        setCourse(null);
        setCourseSemester(null);
        setTrack(null);
      }
      return;
    }
    const matches = facets.filter(
      (row) =>
        row.course === course &&
        (track === null || row.track === track) &&
        (openedLevel === null || row.semester === openedLevel),
    );
    if (matches.length === 0) {
      setCourse(null);
      setCourseSemester(null);
      setTrack(null);
      return;
    }
    const sortedMatches = [...matches].sort(
      (a, b) =>
        levelCodeOrder(a.semester) - levelCodeOrder(b.semester) ||
        TRACK_ORDER.indexOf(a.track) - TRACK_ORDER.indexOf(b.track),
    );
    const firstMatch = sortedMatches[0];
    if (!firstMatch) {
      return;
    }
    if (allLevels && courseSemester === null) {
      setCourseSemester(firstMatch.semester);
    }
    if (!allLevels && level === null) {
      setLevel(firstMatch.semester);
    }
    if (track === null) {
      setTrack(firstMatch.track);
    }
  }, [
    allLevels,
    course,
    courseSemester,
    facets,
    facetsError,
    facetsLoading,
    level,
    sectionFacets,
    track,
  ]);

  const buildCourseFilters = useCallback(
    (offset: number): DocumentFilters | null => {
      if (effectiveLevel === null || effectiveTrack === null || course === null) {
        return null;
      }
      const kinds = SECTION_KINDS[section];
      const filters: DocumentFilters = {
        semester: effectiveLevel,
        track: effectiveTrack,
        course,
        limit: COURSE_PAGE_SIZE,
        offset,
      };
      const onlyKind = kinds[0];
      if (examYear !== null) {
        filters.year = examYear;
        filters.kind = PRIMARY_KIND_BY_SECTION[section];
      } else if (kinds.length === 1 && onlyKind) {
        filters.kind = onlyKind;
      }
      if (examType !== 'all') {
        filters.exam_type = examType;
      }
      return filters;
    },
    [course, effectiveLevel, effectiveTrack, examType, examYear, section],
  );

  const buildSearchFilters = useCallback(
    (offset: number): DocumentFilters => ({
      search: trimmedDebouncedSearch,
      limit: SEARCH_PAGE_SIZE,
      offset,
      ...(examYear !== null ? { year: examYear } : {}),
    }),
    [examYear, trimmedDebouncedSearch],
  );

  useEffect(() => {
    if (!searchActive && !courseReady) {
      setDocuments([]);
      setFetchedCount(0);
      setHasMore(false);
      setDocumentsLoading(false);
      setDocumentsError(null);
      setLoadMoreError(null);
      return;
    }
    const filters = searchActive ? buildSearchFilters(0) : buildCourseFilters(0);
    if (!filters) {
      return;
    }
    let cancelled = false;
    const requestId = documentsRequestRef.current + 1;
    documentsRequestRef.current = requestId;
    const pageSize = searchActive ? SEARCH_PAGE_SIZE : COURSE_PAGE_SIZE;
    setDocumentsLoading(true);
    setDocumentsError(null);
    setLoadMoreError(null);
    portalApi
      .listDocuments(filters)
      .then((data) => {
        if (cancelled || documentsRequestRef.current !== requestId) {
          return;
        }
        const rows = Array.isArray(data) ? data : [];
        setDocuments(rows);
        setFetchedCount(rows.length);
        setHasMore(rows.length >= pageSize);
        setDocumentsLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled || documentsRequestRef.current !== requestId) {
          return;
        }
        setDocumentsError(getErrorMessage(error));
        setHasMore(false);
        setDocumentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [buildCourseFilters, buildSearchFilters, courseReady, refreshKey, searchActive]);

  const handleLoadMore = async (): Promise<void> => {
    const pageSize = searchActive ? SEARCH_PAGE_SIZE : COURSE_PAGE_SIZE;
    const filters = searchActive
      ? buildSearchFilters(fetchedCount)
      : buildCourseFilters(fetchedCount);
    if (!filters || documentsLoading || loadMoreLoading || !hasMore) {
      return;
    }
    const requestId = documentsRequestRef.current;
    setLoadMoreLoading(true);
    setLoadMoreError(null);
    try {
      const data = await portalApi.listDocuments(filters);
      if (documentsRequestRef.current !== requestId) {
        return;
      }
      const rows = Array.isArray(data) ? data : [];
      setFetchedCount((previous) => previous + rows.length);
      if (rows.length > 0) {
        setDocuments((previous) => {
          const byId = new Map<string, PortalDocument>();
          for (const doc of previous) {
            byId.set(doc.id, doc);
          }
          for (const doc of rows) {
            if (!byId.has(doc.id)) {
              byId.set(doc.id, doc);
            }
          }
          return Array.from(byId.values());
        });
      }
      setHasMore(rows.length >= pageSize);
    } catch (error: unknown) {
      if (documentsRequestRef.current !== requestId) {
        return;
      }
      setLoadMoreError(getErrorMessage(error));
    } finally {
      if (documentsRequestRef.current === requestId) {
        setLoadMoreLoading(false);
      }
    }
  };

  const displayDocuments = useMemo<PortalDocument[]>(() => {
    let rows: PortalDocument[];
    if (searchActive) {
      rows = [...documents];
    } else {
      rows = documents.filter((doc) => {
        if (!SECTION_KINDS[section].includes(doc.kind)) {
          return false;
        }
        if (examType !== 'all' && doc.exam_type !== examType) {
          return false;
        }
        if (examYear !== null && doc.year !== examYear) {
          return false;
        }
        return true;
      });
    }
    if (searchActive && examYear !== null) {
      rows = rows.filter((doc) => doc.year === examYear);
    }
    rows.sort((a, b) => {
      if (sort === 'title') {
        return (
          a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) ||
          a.id.localeCompare(b.id)
        );
      }
      const aTime = Date.parse(a.created_at);
      const bTime = Date.parse(b.created_at);
      const aValid = Number.isFinite(aTime);
      const bValid = Number.isFinite(bTime);
      if (aValid && bValid && aTime !== bTime) {
        return sort === 'newest' ? bTime - aTime : aTime - bTime;
      }
      if (aValid !== bValid) {
        return aValid ? -1 : 1;
      }
      return (
        a.title.localeCompare(b.title, 'en', { sensitivity: 'base' }) ||
        a.id.localeCompare(b.id)
      );
    });
    return rows;
  }, [documents, examType, examYear, searchActive, section, sort]);

  const sessionGroups = useMemo<DocumentSessionGroup[]>(
    () => (searchActive ? [] : buildSessionGroups(displayDocuments)),
    [displayDocuments, searchActive],
  );

  const trimmedFullName = (fullName?.trim() ?? '').slice(0, 80);
  const greeting = trimmedFullName ? `Hello, ${trimmedFullName}` : 'Hello, student';
  const hasSecondaryFilters = examType !== 'all' || sort !== 'newest';
  const showClearFilters = searchActive || hasSecondaryFilters;
  const EmptySectionIcon = SECTION_ICONS[section];
  const sectionLabel = SECTION_LABELS[section];

  const courseSummary =
    effectiveLevel !== null && effectiveTrack !== null
      ? [levelLabel(effectiveLevel), TRACK_LABELS[effectiveTrack], course ?? '']
          .filter((part) => part.length > 0)
          .join(' · ')
      : '';

  const courseListSummary = [
    semesterChip !== null
      ? `Semester ${semesterChip}`
      : !allLevels && level !== null
        ? levelLabel(level)
        : 'Every level',
    sectionLabel,
    examYear !== null ? String(examYear) : '',
  ]
    .filter((part) => part.length > 0)
    .join(' · ');

  const searchSummary = documentsLoading
    ? 'Searching…'
    : documentsError
      ? 'Search results could not be loaded.'
      : `${pluralize(displayDocuments.length, 'document', 'documents')} matching “${trimmedDebouncedSearch}”`;

  const courseDocumentsSummary = documentsLoading
    ? 'Loading documents…'
    : documentsError
      ? 'These documents could not be loaded.'
      : [courseSummary, pluralize(displayDocuments.length, 'document', 'documents')]
          .filter((part) => part.length > 0)
          .join(' · ');

  const quickChipClassName =
    'inline-flex min-h-11 shrink-0 touch-manipulation items-center justify-center whitespace-nowrap rounded-lg border px-4 py-2 text-sm font-medium leading-snug transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background';

  const loadMoreBlock = (
    <div className="mt-6 min-w-0 max-w-full">
      {loadMoreError ? (
        <ErrorState
          title="More documents could not be loaded"
          message={loadMoreError}
          retryLabel="Retry loading more"
          onRetry={() => {
            void handleLoadMore();
          }}
        />
      ) : null}
      <p className="text-base text-muted-foreground tabular-nums">
        {hasMore
          ? `Showing ${displayDocuments.length} documents. More are available.`
          : `Showing all ${displayDocuments.length} loaded documents.`}
      </p>
      <Button
        type="button"
        variant="outline"
        disabled={loadMoreLoading}
        className="mt-3 min-h-12 w-full touch-manipulation motion-reduce:transition-none sm:w-auto"
        onClick={() => {
          void handleLoadMore();
        }}
      >
        {loadMoreLoading ? 'Loading more…' : 'Load more documents'}
      </Button>
    </div>
  );

  return (
    <div
      className={cn(
        embeddedSection
          ? 'mx-auto w-full min-w-0 max-w-full max-w-7xl overflow-x-clip px-0 py-2 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:py-4'
          : 'mx-auto w-full min-w-0 max-w-full max-w-7xl overflow-x-clip px-4 py-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 sm:py-6 lg:px-8',
      )}
    >
      {embeddedSection ? (
        <h1 className="sr-only">{SECTION_LABELS[section]}</h1>
      ) : (
        <header className="min-w-0 max-w-full">
          <h1 className="flex min-w-0 items-center gap-2 break-words text-2xl font-medium text-foreground sm:text-3xl">
            <BookOpen aria-hidden="true" className="size-7 shrink-0 text-muted-foreground" />
            <span dir="auto" className="min-w-0 [overflow-wrap:anywhere]">
              {greeting}
            </span>
          </h1>
          <p className="mt-2 max-w-2xl break-words text-base text-muted-foreground">
            Browse every level, pick a course, or search all documents.
          </p>
        </header>
      )}

      {embeddedSection ? null : (
        <div
          role="tablist"
          aria-label="Document sections"
          className="relative -mx-1 mt-4 flex max-w-full min-w-0 snap-x gap-2 overflow-x-auto px-1 py-1"
        >
          {SECTION_ORDER.map((tabSection, index) => {
            const selected = tabSection === section;
            const count = sectionFacetCounts ? sectionFacetCounts[tabSection] : null;
            const Icon = SECTION_ICONS[tabSection];
            return (
              <button
                key={tabSection}
                ref={(element) => {
                  sectionTabRefs.current[index] = element;
                }}
                type="button"
                role="tab"
                id={`library-section-tab-${tabSection}`}
                title={SECTION_LABELS[tabSection]}
                aria-selected={selected}
                aria-controls="library-documents-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => handleSectionChange(tabSection)}
                onKeyDown={(event) => handleSectionTabKeyDown(event, index)}
                className={cn(
                  'inline-flex min-h-11 shrink-0 snap-start touch-manipulation items-center justify-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-reduce:transition-none sm:flex-1',
                  selected
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className="whitespace-nowrap">{SECTION_LABELS[tabSection]}</span>
                {count !== null ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-xs font-medium leading-none tabular-nums"
                    >
                      {facetsLoading ? '…' : count}
                    </span>
                    <span className="sr-only">
                      {facetsLoading
                        ? 'Loading document counts'
                        : `${count} ${count === 1 ? 'document' : 'documents'}`}
                    </span>
                  </>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      <LibraryFilters
        track={track ?? 'all'}
        examType={examType}
        search={search}
        sort={sort}
        level={allLevels ? courseSemester : level}
        levelCounts={levelCounts}
        trackCounts={trackCounts}
        courses={courseOptions}
        selectedCourse={course}
        browseActive={!searchActive && courseOpened}
        sectionLabel={sectionLabel}
        facetsLoading={facetsLoading}
        facetsError={facetsError}
        onRetryFacets={() => {
          void loadFacets();
        }}
        onLevelChange={handleLevelChange}
        onTrackChange={handleTrackChange}
        onCourseChange={handleCourseChange}
        onExamTypeChange={handleExamTypeChange}
        onSearchChange={handleSearchChange}
        onSortChange={handleSortChange}
      >
        <div
          id="library-documents-panel"
          role="tabpanel"
          {...(embeddedSection
            ? { 'aria-label': SECTION_LABELS[section] }
            : { 'aria-labelledby': `library-section-tab-${section}` })}
          aria-busy={documentsLoading || facetsLoading || yearDocsLoading}
          className="min-w-0 max-w-full"
        >
          {searchActive ? (
            <section
              aria-labelledby="library-search-results-heading"
              className="mt-6 min-w-0 max-w-full"
            >
              <div className="flex max-w-full flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 max-w-full">
                  <h2
                    id="library-search-results-heading"
                    tabIndex={-1}
                    className="break-words text-start text-xl font-medium text-foreground focus:outline-none [overflow-wrap:anywhere] sm:text-2xl"
                  >
                    Search results
                  </h2>
                  <p
                    dir="auto"
                    aria-live="polite"
                    className="mt-1 break-words text-start text-base text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {searchSummary}
                  </p>
                </div>
                {showClearFilters ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 shrink-0 touch-manipulation motion-reduce:transition-none"
                    onClick={clearSecondaryFilters}
                  >
                    <X aria-hidden="true" className="mr-2 size-4" />
                    Clear filters
                  </Button>
                ) : null}
              </div>

              {documentsError ? (
                <ErrorState
                  className="mt-5"
                  title="Search results could not be loaded"
                  message={documentsError}
                  retryLabel="Retry search"
                  onRetry={() => setRefreshKey((key) => key + 1)}
                />
              ) : documentsLoading ? (
                <DocumentsSkeleton />
              ) : displayDocuments.length === 0 ? (
                <div
                  role="status"
                  className="surface mt-5 min-w-0 max-w-full p-5 text-center sm:p-8"
                >
                  <span
                    aria-hidden="true"
                    className="mx-auto flex size-11 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                  >
                    <FileText aria-hidden="true" className="size-5" />
                  </span>
                  <h3 className="mt-3 break-words text-base font-medium text-foreground [overflow-wrap:anywhere]">
                    No documents match your search
                  </h3>
                  <p className="mx-auto mt-1 max-w-md break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                    {examYear !== null ? (
                      <>
                        No documents for that year. Nothing with “{trimmedDebouncedSearch}” in
                        its title in {examYear} was found. Try a shorter word, or clear the
                        search and browse by level instead.
                      </>
                    ) : (
                      <>
                        Nothing with “{trimmedDebouncedSearch}” in its title was found. Try a
                        shorter word, or clear the search and browse by level instead.
                      </>
                    )}
                  </p>
                </div>
              ) : (
                <>
                  <div className="mt-5 grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0">
                    {displayDocuments.map((doc) => (
                      <DocumentCard key={doc.id} document={doc} />
                    ))}
                  </div>
                  {hasMore || loadMoreError ? loadMoreBlock : null}
                </>
              )}
            </section>
          ) : effectiveLevel !== null && effectiveTrack !== null && course !== null ? (
            <section
              aria-labelledby="library-documents-heading"
              className="mt-6 min-w-0 max-w-full"
            >
              <div className="flex max-w-full flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 max-w-full">
                  <h2
                    id="library-documents-heading"
                    dir="auto"
                    title={course}
                    tabIndex={-1}
                    className="break-words text-start text-xl font-medium text-foreground focus:outline-none [overflow-wrap:anywhere] sm:text-2xl"
                  >
                    {course}
                  </h2>
                  <p
                    dir="auto"
                    aria-live="polite"
                    className="mt-1 break-words text-start text-base text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {courseDocumentsSummary}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 touch-manipulation motion-reduce:transition-none"
                    onClick={handleBackToCourses}
                  >
                    <ArrowLeft aria-hidden="true" className="mr-2 size-4 rtl:-scale-x-100" />
                    Back to courses
                  </Button>
                  {showClearFilters ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 touch-manipulation motion-reduce:transition-none"
                      onClick={clearSecondaryFilters}
                    >
                      <X aria-hidden="true" className="mr-2 size-4" />
                      Clear filters
                    </Button>
                  ) : null}
                </div>
              </div>

              {documentsError ? (
                <ErrorState
                  className="mt-5"
                  title="Documents could not be loaded"
                  message={documentsError}
                  retryLabel="Retry documents"
                  onRetry={() => setRefreshKey((key) => key + 1)}
                />
              ) : documentsLoading ? (
                <DocumentsSkeleton />
              ) : displayDocuments.length === 0 ? (
                <div
                  role="status"
                  className="surface mt-5 min-w-0 max-w-full p-5 text-center sm:p-8"
                >
                  <span
                    aria-hidden="true"
                    className="mx-auto flex size-11 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                  >
                    <EmptySectionIcon aria-hidden="true" className="size-5" />
                  </span>
                  <h3 className="mt-3 break-words text-base font-medium text-foreground [overflow-wrap:anywhere]">
                    {EMPTY_COURSE_TITLES[section]}
                  </h3>
                  <p className="mx-auto mt-1 max-w-md break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                    {examYear !== null ? (
                      <>
                        No documents for that year. There are no documents for {course} in{' '}
                        {examYear} in this section yet. Choose another course or year, or check
                        back later.
                      </>
                    ) : (
                      <>
                        There are no documents for {course} in this section yet. Choose another
                        course above, or check back later — documents added to the library will
                        appear here.
                      </>
                    )}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-4 min-h-11 touch-manipulation motion-reduce:transition-none"
                    onClick={handleBackToCourses}
                  >
                    <ArrowLeft aria-hidden="true" className="mr-2 size-4 rtl:-scale-x-100" />
                    Back to courses
                  </Button>
                </div>
              ) : (
                <>
                  <div className="mt-5 min-w-0 max-w-full space-y-6">
                    {sessionGroups.map((sessionGroup, sessionIndex) => (
                      <div
                        key={`${sessionGroup.examType ?? 'no-session'}-${sessionIndex}`}
                        className="min-w-0 max-w-full"
                      >
                        <h3 className="break-words text-base font-medium text-foreground [overflow-wrap:anywhere]">
                          {sessionGroup.label}
                        </h3>
                        <div className="mt-3 min-w-0 max-w-full space-y-5">
                          {sessionGroup.years.map((yearGroup, yearIndex) => (
                            <div
                              key={`${yearGroup.year ?? 'no-year'}-${yearIndex}`}
                              className="min-w-0 max-w-full"
                            >
                              <h4 className="text-sm font-medium text-muted-foreground">
                                {yearGroup.label}
                              </h4>
                              <div className="mt-3 grid grid-cols-[minmax(0,1fr)] gap-4 sm:grid-cols-2 xl:grid-cols-3 [&>*]:min-w-0">
                                {yearGroup.documents.map((doc) => (
                                  <DocumentCard key={doc.id} document={doc} />
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                  {hasMore || loadMoreError ? loadMoreBlock : null}
                </>
              )}
            </section>
          ) : course !== null ? (
            <section
              aria-labelledby="library-documents-heading"
              className="mt-6 min-w-0 max-w-full"
            >
              <h2
                id="library-documents-heading"
                dir="auto"
                title={course}
                tabIndex={-1}
                className="break-words text-start text-xl font-medium text-foreground focus:outline-none [overflow-wrap:anywhere] sm:text-2xl"
              >
                {course}
              </h2>
              <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                Loading documents…
              </p>
              <DocumentsSkeleton />
            </section>
          ) : (
            <section
              aria-labelledby="library-course-heading"
              className="min-w-0 max-w-full"
            >
              <div className="surface mt-3 min-w-0 max-w-full p-4 sm:p-5">
                <h2
                  id="library-course-heading"
                  tabIndex={-1}
                  className="break-words text-start text-lg font-medium text-foreground focus:outline-none [overflow-wrap:anywhere] sm:text-xl"
                >
                  Choose a course
                </h2>
                <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                  {courseListSummary}
                </p>

                <div className="mt-4 min-w-0 max-w-full space-y-4">
                  <div
                    role="group"
                    aria-labelledby="library-level-filter-label"
                    className="min-w-0 max-w-full"
                  >
                    <span
                      id="library-level-filter-label"
                      className="block text-sm font-medium text-foreground"
                    >
                      Level
                    </span>
                    <div className="mt-2 min-w-0 max-w-full overflow-x-auto">
                      <div className="flex w-max min-w-0 gap-2 py-1 pe-1">
                        <button
                          type="button"
                          title="All levels"
                          aria-label="All levels"
                          aria-pressed={allLevels}
                          onClick={() => handleLevelChange(null)}
                          className={cn(
                            quickChipClassName,
                            allLevels
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                          )}
                        >
                          All
                        </button>
                        {presentLevelCodes.map((code) => {
                          const selected = !allLevels && level === code;
                          return (
                            <button
                              key={code}
                              type="button"
                              title={levelLabel(code)}
                              aria-label={levelLabel(code)}
                              aria-pressed={selected}
                              onClick={() => handleLevelChange(code)}
                              className={cn(
                                quickChipClassName,
                                selected
                                  ? 'border-primary bg-primary text-primary-foreground'
                                  : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                              )}
                            >
                              {levelShort(code)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div
                    role="group"
                    aria-labelledby="library-semester-filter-label"
                    className="min-w-0 max-w-full"
                  >
                    <span
                      id="library-semester-filter-label"
                      className="block text-sm font-medium text-foreground"
                    >
                      Semester
                    </span>
                    <div className="mt-2 min-w-0 max-w-full overflow-x-auto">
                      <div className="flex w-max min-w-0 gap-2 py-1 pe-1">
                        <button
                          type="button"
                          aria-pressed={semesterChip === null}
                          onClick={() => handleSemesterChipChange(null)}
                          className={cn(
                            quickChipClassName,
                            semesterChip === null
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                          )}
                        >
                          All semesters
                        </button>
                        <button
                          type="button"
                          aria-pressed={semesterChip === 1}
                          onClick={() => handleSemesterChipChange(1)}
                          className={cn(
                            quickChipClassName,
                            semesterChip === 1
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                          )}
                        >
                          Semester 1
                        </button>
                        <button
                          type="button"
                          aria-pressed={semesterChip === 2}
                          onClick={() => handleSemesterChipChange(2)}
                          className={cn(
                            quickChipClassName,
                            semesterChip === 2
                              ? 'border-primary bg-primary text-primary-foreground'
                              : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
                          )}
                        >
                          Semester 2
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="min-w-0 max-w-full sm:max-w-60">
                    <label
                      htmlFor="library-exam-year"
                      className="mb-2 block text-sm font-medium text-foreground"
                    >
                      Exam year
                    </label>
                    <select
                      id="library-exam-year"
                      value={examYear === null ? '' : String(examYear)}
                      onChange={(event) =>
                        handleExamYearChange(parseExamYearValue(event.target.value))
                      }
                      className="min-h-11 w-full min-w-0 max-w-full touch-manipulation rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/40"
                    >
                      <option value="">All years</option>
                      {examYearOptions.map((year) => (
                        <option key={year} value={year}>
                          {year}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="mt-4 min-w-0 max-w-full">
                  <label
                    htmlFor="library-course-search"
                    className="mb-2 block text-sm font-medium text-foreground"
                  >
                    Search courses
                  </label>
                  <input
                    id="library-course-search"
                    type="search"
                    maxLength={200}
                    value={allCourseSearch}
                    onChange={(event) =>
                      setAllCourseSearch(event.target.value.slice(0, 200))
                    }
                    placeholder="Search courses"
                    autoComplete="off"
                    inputMode="search"
                    className="min-h-12 w-full min-w-0 max-w-full touch-manipulation rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/40 [&::-webkit-search-cancel-button]:hidden"
                  />
                </div>

                {facetsError !== null ? (
                  <ErrorState
                    className="mt-4"
                    title="Levels and courses could not be loaded"
                    message={facetsError}
                    retryLabel="Retry levels and courses"
                    onRetry={() => {
                      void loadFacets();
                    }}
                  />
                ) : facetsLoading ? (
                  <div className="mt-4">
                    <PickerSkeleton srLabel="Loading courses…" />
                  </div>
                ) : examYear !== null && yearDocsLoading ? (
                  <div className="mt-4">
                    <PickerSkeleton srLabel="Loading courses…" />
                  </div>
                ) : examYear !== null && yearDocsError !== null ? (
                  <ErrorState
                    className="mt-4"
                    title="Courses could not be loaded"
                    message={yearDocsError}
                    retryLabel="Retry courses"
                    onRetry={() => setYearRefreshKey((key) => key + 1)}
                  />
                ) : sourceCourseOptions.length === 0 ? (
                  <p
                    role="status"
                    className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {examYear !== null ? (
                      <>
                        No documents for that year. No courses have documents in {examYear} in
                        this section yet. Choose another year or check back later.
                      </>
                    ) : (
                      <>
                        No courses are available in this section yet. Check back later —
                        documents added to the library will appear here.
                      </>
                    )}
                  </p>
                ) : filteredCourses.length === 0 ? (
                  <p
                    role="status"
                    className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {allCourseSearch.trim() ? (
                      <>
                        No courses match “{allCourseSearch.trim()}”. Try a different course
                        name.
                      </>
                    ) : examYear !== null ? (
                      <>
                        No documents for that year match the selected level or semester. Try
                        another level, semester or year.
                      </>
                    ) : (
                      <>No courses match the selected level or semester. Try another level or semester.</>
                    )}
                  </p>
                ) : (
                  <>
                    <p
                      aria-live="polite"
                      className="mt-3 text-sm text-muted-foreground tabular-nums"
                    >
                      {pluralize(filteredCourses.length, 'course', 'courses')}
                    </p>
                    <div className="mt-4 min-w-0 max-w-full space-y-6">
                      {allCourseGroups.map((group) => (
                        <div key={group.semester} className="min-w-0 max-w-full">
                          <div className="flex min-w-0 max-w-full flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                            <h3
                              dir="auto"
                              className="min-w-0 break-words text-base font-medium text-foreground [overflow-wrap:anywhere]"
                            >
                              {levelLabel(group.semester)}
                            </h3>
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {pluralize(group.courses.length, 'course', 'courses')}
                            </span>
                          </div>
                          <ul className="mt-2 min-w-0 max-w-full space-y-2">
                            {group.courses.map((option) => (
                              <li
                                key={`${option.semester}-${option.track}-${option.course}`}
                                className="min-w-0"
                              >
                                <button
                                  type="button"
                                  title={option.course}
                                  onClick={() => handleSelectCourseOption(option)}
                                  className="flex min-h-12 w-full min-w-0 touch-manipulation items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                                >
                                  <span className="min-w-0 flex-1">
                                    <span
                                      dir="auto"
                                      className="block break-words text-base font-medium leading-snug [overflow-wrap:anywhere]"
                                    >
                                      {option.course}
                                    </span>
                                    <span className="mt-1.5 flex min-w-0 max-w-full flex-wrap gap-1.5">
                                      <span className="inline-flex max-w-full items-center break-words rounded border border-border bg-muted px-2 py-0.5 text-xs font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
                                        {TRACK_LABELS[option.track]}
                                      </span>
                                    </span>
                                  </span>
                                  <span className="flex shrink-0 items-center gap-2">
                                    <span
                                      aria-label={`${option.count} ${option.count === 1 ? 'document' : 'documents'}`}
                                      className="text-xs font-medium tabular-nums text-muted-foreground"
                                    >
                                      {option.count}
                                    </span>
                                    <ChevronRight
                                      aria-hidden="true"
                                      className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100"
                                    />
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </section>
          )}
        </div>
      </LibraryFilters>
    </div>
  );
}

export default Library;
