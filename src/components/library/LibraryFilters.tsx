import {
  useEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type ChangeEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronDown, ChevronRight, Search, SlidersHorizontal, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import { LEVELS, levelLabel, levelShort } from '@/lib/levels';
import type { ExamType, Track } from '@/types/portal';
import { EXAM_TYPE_LABELS, TRACK_LABELS } from './DocumentCard';

export type SemesterFilter =
  | 'all'
  | `LS${number}`
  | `MS${number}`
  | 'CONCOURS'
  | 'OLD';
export type TrackFilter = Track | 'all';
export type ExamTypeFilter = ExamType | 'all';
export type LibrarySort = 'newest' | 'oldest' | 'title';

export interface CourseOption {
  semester: string;
  track: Track;
  course: string;
  count: number;
}

export interface LevelCountOption {
  code: string;
  count: number;
}

export interface TrackCountOption {
  track: Track;
  count: number;
}

export interface LibraryFiltersProps {
  semester?: SemesterFilter;
  track: TrackFilter;
  examType?: ExamTypeFilter;
  exam_type?: ExamTypeFilter;
  search: string;
  sort: LibrarySort;
  availableSemesters?: ReadonlyArray<SemesterFilter>;
  onSemesterChange?: (semester: SemesterFilter) => void;
  onTrackChange: (track: TrackFilter) => void;
  onExamTypeChange?: (examType: ExamTypeFilter) => void;
  onSearchChange: (search: string) => void;
  onSortChange: (sort: LibrarySort) => void;
  children?: ReactNode;

  // Browse flow (used by Library): level -> track (when needed) -> course.
  // When onLevelChange/onCourseChange are supplied the component renders
  // the stepwise pickers; without them it renders the legacy
  // semester/track chip filters so existing callers keep working.
  level?: string | null;
  levelCounts?: ReadonlyArray<LevelCountOption>;
  trackCounts?: ReadonlyArray<TrackCountOption>;
  courses?: ReadonlyArray<CourseOption>;
  selectedCourse?: string | null;
  /** Alias for selectedCourse, kept for callers that pass `course`. */
  course?: string | null;
  onLevelChange?: (level: string | null) => void;
  onCourseChange?: (course: string | null) => void;
  /** False while a global search is running: pickers are hidden. */
  browseActive?: boolean;
  /** Human section name used in empty-picker copy. */
  sectionLabel?: string;
  facetsLoading?: boolean;
  facetsError?: string | null;
  onRetryFacets?: () => void;
}

const DEFAULT_AVAILABLE_SEMESTERS: ReadonlyArray<SemesterFilter> = ['LS1', 'LS2', 'LS3'];

const TRACK_OPTIONS: ReadonlyArray<{ value: TrackFilter; label: string }> = [
  { value: 'all', label: 'All tracks' },
  { value: 'french', label: TRACK_LABELS.french },
  { value: 'english', label: TRACK_LABELS.english },
  { value: 'arabic', label: TRACK_LABELS.arabic },
];

const EXAM_TYPE_OPTIONS: ReadonlyArray<{ value: ExamTypeFilter; label: string }> = [
  { value: 'all', label: 'All sessions' },
  { value: 'midterm', label: EXAM_TYPE_LABELS.midterm },
  { value: 'final', label: EXAM_TYPE_LABELS.final },
  { value: 'resit', label: EXAM_TYPE_LABELS.resit },
  { value: 'other', label: EXAM_TYPE_LABELS.other },
];

const LEVEL_GROUPS = ['Licence', 'Master', 'Other'] as const;

const MOBILE_FILTER_QUERY = '(max-width: 767px)';

function isLibrarySort(value: string): value is LibrarySort {
  return value === 'newest' || value === 'oldest' || value === 'title';
}

function handleSortSelect(
  event: ChangeEvent<HTMLSelectElement>,
  onSortChange: (sort: LibrarySort) => void,
): void {
  const value = event.target.value;
  onSortChange(isLibrarySort(value) ? value : 'newest');
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function focusElementById(id: string): void {
  if (typeof window === 'undefined') {
    return;
  }
  window.setTimeout(() => {
    document.getElementById(id)?.focus({ preventScroll: true });
  }, 0);
}

interface ChipGroupProps<TValue extends string> {
  id: string;
  label: string;
  options: ReadonlyArray<{ value: TValue; label: string }>;
  value: TValue;
  onChange: (value: TValue) => void;
}

function ChipGroup<TValue extends string>({
  id,
  label,
  options,
  value,
  onChange,
}: ChipGroupProps<TValue>) {
  return (
    <div role="group" aria-labelledby={id} className="min-w-0 max-w-full">
      <span id={id} className="block text-sm font-medium text-foreground">
        {label}
      </span>
      <div className="mt-2 flex min-w-0 max-w-full flex-wrap gap-2">
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(option.value)}
              className={cn(
                'inline-flex min-h-11 max-w-full touch-manipulation items-center justify-center break-words rounded-lg border px-4 py-2 text-center text-sm font-medium leading-snug transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background [overflow-wrap:anywhere]',
                selected
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-muted text-foreground hover:border-primary/60 hover:text-foreground',
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const inputClassName =
  'min-h-12 w-full min-w-0 max-w-full touch-manipulation rounded-lg border border-input bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/40';

interface GroupedLevelOption {
  code: string;
  label: string;
  count: number;
}

interface GroupedLevels {
  group: string;
  options: GroupedLevelOption[];
}

function BrowseLibraryFilters(props: LibraryFiltersProps) {
  const {
    search,
    sort,
    onSearchChange,
    onSortChange,
    onExamTypeChange,
    onLevelChange,
    onCourseChange,
    onTrackChange,
    levelCounts,
    trackCounts,
    courses,
    browseActive = true,
    sectionLabel,
    facetsLoading = false,
    facetsError = null,
    onRetryFacets,
    children,
  } = props;

  const examType: ExamTypeFilter = props.examType ?? props.exam_type ?? 'all';
  const levelValue: string | null = props.level ?? null;
  const selectedTrack: Track | null = props.track !== 'all' ? props.track : null;
  const courseValue: string | null = props.selectedCourse ?? props.course ?? null;

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [courseSearch, setCourseSearch] = useState<string>('');

  useEffect(() => {
    setCourseSearch('');
  }, [levelValue, selectedTrack]);

  const levelCountByCode = useMemo<Map<string, number>>(() => {
    const totals = new Map<string, number>();
    for (const option of levelCounts ?? []) {
      totals.set(option.code, option.count);
    }
    return totals;
  }, [levelCounts]);

  const groupedLevels = useMemo<GroupedLevels[]>(() => {
    const available = new Set<string>(levelCountByCode.keys());
    const groups: GroupedLevels[] = [];
    for (const group of LEVEL_GROUPS) {
      const options = LEVELS.filter(
        (option) => option.group === group && available.has(option.code),
      ).map((option) => ({
        code: option.code,
        label: option.label,
        count: levelCountByCode.get(option.code) ?? 0,
      }));
      if (options.length > 0) {
        groups.push({ group, options });
      }
    }
    const known = new Set<string>(LEVELS.map((option) => option.code));
    const extras = Array.from(available)
      .filter((code) => !known.has(code))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      .map((code) => ({
        code,
        label: levelLabel(code),
        count: levelCountByCode.get(code) ?? 0,
      }));
    if (extras.length > 0) {
      const otherGroup = groups.find((group) => group.group === 'Other');
      if (otherGroup) {
        otherGroup.options.push(...extras);
      } else {
        groups.push({ group: 'Other', options: extras });
      }
    }
    return groups;
  }, [levelCountByCode]);

  const filteredCourses = useMemo<CourseOption[]>(() => {
    const all = courses ?? [];
    const query = courseSearch.trim().toLocaleLowerCase('en');
    if (!query) {
      return [...all];
    }
    return all.filter((option) =>
      option.course.toLocaleLowerCase('en').includes(query),
    );
  }, [courseSearch, courses]);

  const handleLevelSelect = (code: string) => {
    onLevelChange?.(code);
    if ((trackCounts?.length ?? 0) > 1) {
      focusElementById('library-track-heading');
    } else {
      focusElementById('library-course-heading');
    }
  };

  const handleTrackSelect = (nextTrack: Track) => {
    onTrackChange(nextTrack);
    focusElementById('library-course-heading');
  };

  const handleCourseSelect = (nextCourse: string) => {
    onCourseChange?.(nextCourse);
    focusElementById('library-documents-heading');
  };

  const handleBack = () => {
    if (courseValue !== null) {
      onCourseChange?.(null);
      focusElementById('library-course-heading');
    } else if (selectedTrack !== null) {
      onTrackChange('all');
      focusElementById('library-track-heading');
    } else if (levelValue !== null) {
      onLevelChange?.(null);
      focusElementById('library-level-heading');
    }
  };

  const handleBreadcrumbLevel = () => {
    onLevelChange?.(null);
    focusElementById('library-level-heading');
  };

  const handleBreadcrumbTrack = () => {
    onTrackChange('all');
    focusElementById('library-track-heading');
  };

  const handleBreadcrumbCourse = () => {
    onCourseChange?.(null);
    focusElementById('library-course-heading');
  };

  const showBreadcrumb = levelValue !== null || selectedTrack !== null || courseValue !== null;
  const courseList = courses ?? [];
  const trackList = trackCounts ?? [];

  return (
    <section aria-label="Filter documents" className="mt-4 w-full min-w-0 max-w-full">
      <div className="sticky top-[calc(env(safe-area-inset-top,0px)+61px)] z-30 w-full min-w-0 max-w-full border-b border-border/60 bg-background py-3 lg:top-4">
        <div className="flex min-w-0 max-w-full items-end gap-2 md:grid md:grid-cols-[minmax(0,1fr)_minmax(190px,240px)] md:items-start md:gap-4">
          <div className="min-w-0 flex-1">
            <label
              htmlFor="library-search"
              className="mb-2 block text-sm font-medium text-foreground"
            >
              Search documents
            </label>
            <div className="relative min-w-0">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                id="library-search"
                type="search"
                maxLength={100}
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder="Search every title"
                autoComplete="off"
                inputMode="search"
                aria-describedby="library-search-hint"
                className={cn(inputClassName, 'ps-10 pe-12 [&::-webkit-search-cancel-button]:hidden')}
              />
              {search ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    onSearchChange('');
                    searchInputRef.current?.focus();
                  }}
                  className="absolute end-1 top-1/2 flex size-11 -translate-y-1/2 touch-manipulation items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                >
                  <X className="size-5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <p
              id="library-search-hint"
              className="sr-only text-xs text-muted-foreground sm:not-sr-only sm:mt-2 sm:block"
            >
              Searches document titles across all levels and courses
            </p>
          </div>

          <div className="hidden min-w-0 md:block">
            <label
              htmlFor="library-sort"
              className="mb-2 block text-sm font-medium text-foreground"
            >
              Sort by
            </label>
            <select id="library-sort" value={sort} onChange={(event) => handleSortSelect(event, onSortChange)} className={inputClassName}>
              <option value="newest">Most recent first</option>
              <option value="oldest">Oldest first</option>
              <option value="title">Title A–Z</option>
            </select>
          </div>
        </div>
      </div>

      {browseActive ? (
        <div className="surface mt-3 min-w-0 max-w-full p-4 sm:p-5">
          {showBreadcrumb ? (
            <div className="mb-5 flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
              <nav aria-label="Your selection" className="min-w-0 max-w-full">
                <ol className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                  <li className="min-w-0">
                    <button
                      type="button"
                      onClick={handleBreadcrumbLevel}
                      title={levelValue !== null ? levelLabel(levelValue) : 'Level'}
                      className="inline-flex min-h-11 max-w-full touch-manipulation items-center break-words rounded-lg px-2 py-1 text-start text-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background [overflow-wrap:anywhere]"
                    >
                      {levelValue !== null ? levelShort(levelValue) : 'Level'}
                    </button>
                  </li>
                  <li aria-hidden="true" className="shrink-0 text-muted-foreground">
                    <ChevronRight className="size-4 rtl:-scale-x-100" />
                  </li>
                  <li className="min-w-0">
                    <button
                      type="button"
                      disabled={levelValue === null}
                      onClick={handleBreadcrumbTrack}
                      className="inline-flex min-h-11 max-w-full touch-manipulation items-center break-words rounded-lg px-2 py-1 text-start text-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent [overflow-wrap:anywhere]"
                    >
                      {selectedTrack !== null ? TRACK_LABELS[selectedTrack] : 'Track'}
                    </button>
                  </li>
                  <li aria-hidden="true" className="shrink-0 text-muted-foreground">
                    <ChevronRight className="size-4 rtl:-scale-x-100" />
                  </li>
                  <li className="min-w-0">
                    <button
                      type="button"
                      disabled={selectedTrack === null}
                      onClick={handleBreadcrumbCourse}
                      aria-current={courseValue !== null ? 'step' : undefined}
                      className="inline-flex min-h-11 max-w-full touch-manipulation items-center break-words rounded-lg px-2 py-1 text-start text-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:text-muted-foreground disabled:hover:bg-transparent [overflow-wrap:anywhere]"
                    >
                      {courseValue !== null ? courseValue : 'Course'}
                    </button>
                  </li>
                </ol>
              </nav>
              <button
                type="button"
                onClick={handleBack}
                className="inline-flex min-h-11 shrink-0 touch-manipulation items-center justify-center gap-1.5 rounded-lg border border-border bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <ArrowLeft aria-hidden="true" className="size-4 rtl:-scale-x-100" />
                Back
              </button>
            </div>
          ) : null}

          {facetsError !== null ? (
            <div
              role="alert"
              className="min-w-0 max-w-full rounded-lg border border-destructive/40 bg-muted p-4"
            >
              <h2 className="text-base font-medium text-foreground">
                Levels and courses could not be loaded
              </h2>
              <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                {facetsError}
              </p>
              {onRetryFacets ? (
                <button
                  type="button"
                  onClick={onRetryFacets}
                  className="mt-3 inline-flex min-h-11 w-full touch-manipulation items-center justify-center rounded-lg border border-border bg-card px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:w-auto"
                >
                  Retry levels and courses
                </button>
              ) : null}
            </div>
          ) : facetsLoading ? (
            <div aria-busy="true" className="min-w-0 max-w-full">
              <span role="status" className="sr-only">
                Loading levels…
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
          ) : levelValue === null ? (
            <div className="min-w-0 max-w-full">
              <h2
                id="library-level-heading"
                tabIndex={-1}
                className="text-lg font-medium text-foreground focus:outline-none"
              >
                Choose your level
              </h2>
              <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                Start with your year of study. Licence, Master and Other levels are listed
                separately.
              </p>
              {groupedLevels.length === 0 ? (
                <p
                  role="status"
                  className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                >
                  No levels are available in this section yet. Check back later — documents
                  added to the library will appear here.
                </p>
              ) : (
                <div className="mt-4 min-w-0 max-w-full space-y-5">
                  {groupedLevels.map((group) => (
                    <div key={group.group} className="min-w-0 max-w-full">
                      <h3 className="text-sm font-medium text-muted-foreground">
                        {group.group}
                      </h3>
                      <div className="mt-2 grid grid-cols-[minmax(0,1fr)] gap-2 sm:grid-cols-2">
                        {group.options.map((option) => (
                          <button
                            key={option.code}
                            type="button"
                            aria-pressed={levelValue === option.code}
                            title={option.label}
                            onClick={() => handleLevelSelect(option.code)}
                            className="flex min-h-12 w-full min-w-0 touch-manipulation items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                          >
                            <span className="min-w-0 flex-1">
                              <span
                                dir="auto"
                                className="block break-words text-base font-medium leading-snug [overflow-wrap:anywhere]"
                              >
                                {option.label}
                              </span>
                              <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
                                {pluralize(option.count, 'document', 'documents')}
                                {sectionLabel ? ` in ${sectionLabel}` : ''}
                              </span>
                            </span>
                            <ChevronRight
                              aria-hidden="true"
                              className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100"
                            />
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : selectedTrack === null ? (
            <div className="min-w-0 max-w-full">
              <h2
                id="library-track-heading"
                tabIndex={-1}
                className="text-lg font-medium text-foreground focus:outline-none"
              >
                Choose your track
              </h2>
              <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                {levelLabel(levelValue)}
                {sectionLabel ? ` · ${sectionLabel}` : ''}
              </p>
              {trackList.length === 0 ? (
                <p
                  role="status"
                  className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                >
                  No tracks for {levelShort(levelValue)} in this section yet. Go back and
                  choose another level.
                </p>
              ) : (
                <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-2 sm:grid-cols-2">
                  {trackList.map((option) => (
                    <button
                      key={option.track}
                      type="button"
                      aria-pressed={selectedTrack === option.track}
                      onClick={() => handleTrackSelect(option.track)}
                      className="flex min-h-12 w-full min-w-0 touch-manipulation items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-base font-medium leading-snug">
                          {TRACK_LABELS[option.track]}
                        </span>
                        <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
                          {pluralize(option.count, 'document', 'documents')}
                          {sectionLabel ? ` in ${sectionLabel}` : ''}
                        </span>
                      </span>
                      <ChevronRight
                        aria-hidden="true"
                        className="size-4 shrink-0 text-muted-foreground rtl:-scale-x-100"
                      />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : courseValue === null ? (
            <div className="min-w-0 max-w-full">
              <h2
                id="library-course-heading"
                tabIndex={-1}
                className="text-lg font-medium text-foreground focus:outline-none"
              >
                Choose your course
              </h2>
              <p className="mt-1 break-words text-base text-muted-foreground [overflow-wrap:anywhere]">
                {levelLabel(levelValue)} · {TRACK_LABELS[selectedTrack]}
                {sectionLabel ? ` · ${sectionLabel}` : ''}
              </p>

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
                  value={courseSearch}
                  onChange={(event) => setCourseSearch(event.target.value.slice(0, 200))}
                  placeholder="Search courses"
                  autoComplete="off"
                  inputMode="search"
                  className={cn(inputClassName, '[&::-webkit-search-cancel-button]:hidden')}
                />
              </div>

              {courseList.length === 0 ? (
                <p
                  role="status"
                  className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                >
                  No courses for {levelShort(levelValue)} · {TRACK_LABELS[selectedTrack]} in
                  this section yet. Go back and choose another level or track.
                </p>
              ) : filteredCourses.length === 0 ? (
                <p
                  role="status"
                  className="mt-4 break-words text-base text-muted-foreground [overflow-wrap:anywhere]"
                >
                  No courses match “{courseSearch.trim()}”. Try a different course name.
                </p>
              ) : (
                <>
                  <p aria-live="polite" className="mt-3 text-sm text-muted-foreground tabular-nums">
                    {pluralize(filteredCourses.length, 'course', 'courses')}
                  </p>
                  <ul className="mt-2 max-h-[60dvh] min-w-0 max-w-full space-y-2 overflow-y-auto pe-1">
                    {filteredCourses.map((option) => (
                      <li key={`${option.semester}-${option.track}-${option.course}`} className="min-w-0">
                        <button
                          type="button"
                          aria-pressed={false}
                          title={option.course}
                          onClick={() => handleCourseSelect(option.course)}
                          className="flex min-h-12 w-full min-w-0 touch-manipulation items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          <span
                            dir="auto"
                            className="min-w-0 flex-1 break-words text-base font-medium leading-snug [overflow-wrap:anywhere]"
                          >
                            {option.course}
                          </span>
                          <span
                            aria-label={`${option.count} ${option.count === 1 ? 'document' : 'documents'}`}
                            className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground"
                          >
                            {option.count}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          ) : (
            <div className="min-w-0 max-w-full">
              <h2 id="library-course-heading" className="sr-only">
                Course filters
              </h2>
              {onExamTypeChange ? (
                <ChipGroup
                  id="library-exam-type-label"
                  label="Exam session"
                  options={EXAM_TYPE_OPTIONS}
                  value={examType}
                  onChange={onExamTypeChange}
                />
              ) : null}
              <div className="mt-4 min-w-0 md:hidden">
                <label
                  htmlFor="library-sort-mobile"
                  className="mb-2 block text-sm font-medium text-foreground"
                >
                  Sort by
                </label>
                <select
                  id="library-sort-mobile"
                  value={sort}
                  onChange={(event) => handleSortSelect(event, onSortChange)}
                  className={inputClassName}
                >
                  <option value="newest">Most recent first</option>
                  <option value="oldest">Oldest first</option>
                  <option value="title">Title A–Z</option>
                </select>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {children}
    </section>
  );
}

function LegacyLibraryFilters(props: LibraryFiltersProps) {
  const {
    search,
    sort,
    availableSemesters = DEFAULT_AVAILABLE_SEMESTERS,
    onSemesterChange,
    onTrackChange,
    onExamTypeChange,
    onSearchChange,
    onSortChange,
    children,
  } = props;
  const semester: SemesterFilter = props.semester ?? 'all';
  const track: TrackFilter = props.track;
  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(MOBILE_FILTER_QUERY).matches
      : false,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const filtersButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const examType: ExamTypeFilter = props.examType ?? props.exam_type ?? 'all';

  useEffect(() => {
    const mediaQuery = window.matchMedia(MOBILE_FILTER_QUERY);
    const updateViewport = () => {
      setIsMobileViewport(mediaQuery.matches);
    };
    updateViewport();
    mediaQuery.addEventListener('change', updateViewport);
    return () => {
      mediaQuery.removeEventListener('change', updateViewport);
    };
  }, []);

  const closeFilters = useCallback(() => {
    setFiltersOpen(false);
    filtersButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!filtersOpen) {
      return;
    }

    const isMobile = window.matchMedia(MOBILE_FILTER_QUERY).matches;
    const panel = panelRef.current;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setFiltersOpen(false);
        if (isMobile) {
          filtersButtonRef.current?.focus();
        }
        return;
      }
      if (event.key !== 'Tab' || !isMobile || !panel) {
        return;
      }
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);

    const previousOverflow = document.body.style.overflow;
    if (isMobile) {
      document.body.style.overflow = 'hidden';
      closeButtonRef.current?.focus();
    }

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [filtersOpen, isMobileViewport]);

  const activeFilterCount =
    (semester !== 'all' ? 1 : 0) +
    (track !== 'all' ? 1 : 0) +
    (examType !== 'all' ? 1 : 0) +
    (sort !== 'newest' ? 1 : 0);

  const semesterOptions: ReadonlyArray<{ value: SemesterFilter; label: string }> = [
    { value: 'all', label: 'All semesters' },
    ...availableSemesters
      .filter((value): value is Exclude<SemesterFilter, 'all'> => value !== 'all')
      .map((value) => ({ value, label: value })),
  ];

  const filtersPanel: ReactNode = (
    <div
      ref={panelRef}
      id="library-filters-panel"
      className={cn(
        'surface min-w-0 max-w-full p-4 sm:p-5',
        filtersOpen
          ? cn(
              'mt-0 w-full pb-[max(1rem,env(safe-area-inset-bottom))]',
              isMobileViewport &&
                'fixed inset-x-0 bottom-0 z-50 max-h-[85dvh] overflow-y-auto overscroll-contain rounded-b-none border-b-0',
              !isMobileViewport && 'md:mt-4 md:max-h-none md:overflow-visible',
            )
          : 'mt-3 hidden md:mt-4 md:block',
      )}
    >
      <div className="md:hidden">
        <div aria-hidden="true" className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-border" />
        <div className="mb-4 flex min-w-0 items-center justify-between gap-3">
          <h2 className="min-w-0 break-words text-base font-medium text-foreground">
            Filters
            {activeFilterCount > 0 ? (
              <span className="sr-only"> ({activeFilterCount} active)</span>
            ) : null}
          </h2>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="Close filters"
            onClick={closeFilters}
            className="inline-flex size-11 shrink-0 touch-manipulation items-center justify-center rounded-lg border border-border bg-card text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            <X aria-hidden="true" className="size-5" />
          </button>
        </div>
      </div>

      <div className="mb-5 min-w-0 md:hidden">
        <label htmlFor="library-sort-mobile" className="mb-2 block text-sm font-medium text-foreground">
          Sort by
        </label>
        <select id="library-sort-mobile" value={sort} onChange={(event) => handleSortSelect(event, onSortChange)} className={inputClassName}>
          <option value="newest">Most recent first</option>
          <option value="oldest">Oldest first</option>
          <option value="title">Title A–Z</option>
        </select>
      </div>

      <div className="grid min-w-0 gap-5 md:grid-cols-2">
        <ChipGroup
          id="library-semester-label"
          label="Semester"
          options={semesterOptions}
          value={semester}
          onChange={(value) => onSemesterChange?.(value)}
        />
        <ChipGroup
          id="library-track-label"
          label="Track"
          options={TRACK_OPTIONS}
          value={track}
          onChange={onTrackChange}
        />
      </div>
      <div className="mt-5 min-w-0">
        <ChipGroup
          id="library-exam-type-label"
          label="Exam session"
          options={EXAM_TYPE_OPTIONS}
          value={examType}
          onChange={(value) => onExamTypeChange?.(value)}
        />
      </div>
    </div>
  );

  return (
    <section aria-label="Filter documents" className="mt-4 w-full min-w-0 max-w-full">
      <div className="sticky top-[calc(env(safe-area-inset-top,0px)+61px)] z-30 w-full min-w-0 max-w-full border-b border-border/60 bg-background py-3 lg:top-4">
        <div className="flex min-w-0 max-w-full items-end gap-2 md:grid md:grid-cols-[minmax(0,1fr)_minmax(190px,240px)] md:items-start md:gap-4">
          <div className="min-w-0 flex-1">
            <label htmlFor="library-search" className="mb-2 block text-sm font-medium text-foreground">
              Search documents
            </label>
            <div className="relative min-w-0">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 size-5 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                id="library-search"
                type="search"
                maxLength={100}
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder="Search by title or course"
                autoComplete="off"
                inputMode="search"
                aria-describedby="library-search-hint"
                className={cn(inputClassName, 'ps-10 pe-12 [&::-webkit-search-cancel-button]:hidden')}
              />
              {search ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    onSearchChange('');
                    searchInputRef.current?.focus();
                  }}
                  className="absolute end-1 top-1/2 flex size-11 -translate-y-1/2 touch-manipulation items-center justify-center rounded-lg text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                >
                  <X className="size-5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <p
              id="library-search-hint"
              className="sr-only text-xs text-muted-foreground sm:not-sr-only sm:mt-2 sm:block"
            >
              Searches document titles and course names
            </p>
          </div>

          <button
            ref={filtersButtonRef}
            type="button"
            aria-expanded={filtersOpen}
            aria-controls="library-filters-panel"
            onClick={() => setFiltersOpen((open) => !open)}
            className="inline-flex min-h-12 shrink-0 touch-manipulation items-center justify-center gap-2 rounded-lg border border-border bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background md:hidden"
          >
            <SlidersHorizontal aria-hidden="true" className="size-5 shrink-0" />
            <span>Filters</span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'size-4 shrink-0 transition-transform motion-reduce:transition-none',
                filtersOpen && 'rotate-180',
              )}
            />
            {activeFilterCount > 0 ? (
              <>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs font-medium leading-none tabular-nums"
                >
                  {activeFilterCount}
                </span>
                <span className="sr-only">({activeFilterCount} active)</span>
              </>
            ) : null}
          </button>

          <div className="hidden min-w-0 md:block">
            <label htmlFor="library-sort" className="mb-2 block text-sm font-medium text-foreground">
              Sort by
            </label>
            <select id="library-sort" value={sort} onChange={(event) => handleSortSelect(event, onSortChange)} className={inputClassName}>
              <option value="newest">Most recent first</option>
              <option value="oldest">Oldest first</option>
              <option value="title">Title A–Z</option>
            </select>
          </div>
        </div>
      </div>

      {filtersOpen && isMobileViewport && typeof document !== 'undefined' && document.body
        ? createPortal(
            <>
              <div aria-hidden="true" onClick={closeFilters} className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm" />
              {filtersPanel}
            </>,
            document.body,
          )
        : filtersPanel}

      {children}
    </section>
  );
}

export function LibraryFilters(props: LibraryFiltersProps) {
  const isBrowseMode = props.onLevelChange !== undefined || props.onCourseChange !== undefined;
  return isBrowseMode ? <BrowseLibraryFilters {...props} /> : <LegacyLibraryFilters {...props} />;
}

export default LibraryFilters;
