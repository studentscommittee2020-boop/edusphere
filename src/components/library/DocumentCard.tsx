import {
  BookOpen,
  ChevronRight,
  ClipboardList,
  File,
  FileText,
  StickyNote,
  type LucideIcon,
} from 'lucide-react';
import { Link } from 'react-router-dom';

import { levelLabel, levelShort } from '@/lib/levels';
import { cn } from '@/lib/utils';
import type { DocKind, ExamType, PortalDocument, Track } from '@/types/portal';

export const KIND_LABELS: Record<DocKind, string> = {
  past_exam: 'Past exam',
  mock_exam: 'Mock exam',
  guide: 'Study guide',
  notes: 'Notes',
  other: 'Other',
};

export const KIND_GROUP_LABELS: Record<DocKind, string> = {
  past_exam: 'Past exams',
  mock_exam: 'Mock exams',
  guide: 'Study guides',
  notes: 'Notes',
  other: 'Other',
};

export const TRACK_LABELS: Record<Track, string> = {
  french: 'French',
  english: 'English',
  arabic: 'Arabic',
};

export const EXAM_TYPE_LABELS: Record<ExamType, string> = {
  midterm: 'Midterm',
  final: 'Final',
  resit: 'Resit / 2nd session',
  other: 'Other exam',
};

const KIND_ICONS: Record<DocKind, LucideIcon> = {
  past_exam: FileText,
  mock_exam: ClipboardList,
  guide: BookOpen,
  notes: StickyNote,
  other: File,
};

const uploadedDateFormatter = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

const badgeClassName =
  'inline-flex max-w-full items-center break-words rounded border border-border bg-muted px-2 py-1 text-start text-xs font-medium leading-snug text-foreground [overflow-wrap:anywhere]';

const MAX_TITLE_CHARS = 1000;
const MAX_COURSE_CHARS = 500;
const MAX_BADGE_CHARS = 64;

function lookupLabel(
  labels: Readonly<Record<string, string>>,
  key: string,
): string | null {
  if (!Object.prototype.hasOwnProperty.call(labels, key)) {
    return null;
  }
  const value: unknown = labels[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function truncateDisplayText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

function containsArabicScript(value: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(value);
}

function formatFileSize(bytes: number): string | null {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const units = ['B', 'KB', 'MB', 'GB'];
  const unitIndex = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const unit = units[unitIndex] ?? 'B';
  const value = bytes / 1024 ** unitIndex;
  return `${unitIndex === 0 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

export interface DocumentCardProps {
  document: PortalDocument;
  className?: string;
}

export function DocumentCard({ document: doc, className }: DocumentCardProps) {
  const Icon = Object.prototype.hasOwnProperty.call(KIND_ICONS, doc.kind)
    ? KIND_ICONS[doc.kind]
    : File;
  const trimmedTitle = typeof doc.title === 'string' ? doc.title.trim() : '';
  const title = truncateDisplayText(
    trimmedTitle ? trimmedTitle : 'Untitled document',
    MAX_TITLE_CHARS,
  );
  const trimmedCourse = typeof doc.course === 'string' ? doc.course.trim() : '';
  const course = truncateDisplayText(
    trimmedCourse ? trimmedCourse : 'Course not specified',
    MAX_COURSE_CHARS,
  );
  const trimmedSemester =
    typeof doc.semester === 'string' ? doc.semester.trim() : '';
  const semester =
    trimmedSemester && trimmedSemester.length <= 32
      ? trimmedSemester
      : 'Semester not specified';
  const levelFullLabel = levelLabel(semester);
  const levelBadgeLabel = levelShort(semester);
  const fileSize = formatFileSize(doc.file_size);
  const trackLabel =
    lookupLabel(TRACK_LABELS, doc.track) ??
    (typeof doc.track === 'string' && doc.track.trim()
      ? truncateDisplayText(doc.track.trim(), MAX_BADGE_CHARS)
      : 'Track not specified');
  const kindLabel = lookupLabel(KIND_LABELS, doc.kind) ?? 'Document';
  const examType = doc.exam_type;
  const examLabel = examType
    ? (lookupLabel(EXAM_TYPE_LABELS, examType) ??
      (typeof examType === 'string' && examType.trim()
        ? truncateDisplayText(examType.trim(), MAX_BADGE_CHARS)
        : null))
    : null;
  const hasYear = typeof doc.year === 'number' && Number.isFinite(doc.year);

  const contextParts: string[] = [course, `${levelFullLabel} · ${trackLabel}`, kindLabel];
  if (examLabel) {
    contextParts.push(examLabel);
  }
  if (hasYear) {
    contextParts.push(String(Math.trunc(doc.year as number)));
  }
  const accessibleLabel = `View document: ${title}. ${contextParts.join('. ')}`;

  const parsedDate = new Date(doc.created_at);
  const uploadedDate = Number.isNaN(parsedDate.getTime())
    ? null
    : uploadedDateFormatter.format(parsedDate);

  const metaParts = ['PDF'];
  if (fileSize) {
    metaParts.push(fileSize);
  }
  if (uploadedDate) {
    metaParts.push(uploadedDate);
  }

  const titleLanguage = containsArabicScript(title) ? 'ar' : undefined;
  const courseLanguage = containsArabicScript(course) ? 'ar' : undefined;
  const metaText = metaParts.join(' · ');
  const semesterTrackText = `${levelBadgeLabel} · ${trackLabel}`;

  return (
    <Link
      to={`/doc/${encodeURIComponent(doc.id)}`}
      aria-label={accessibleLabel}
      className={cn(
        'surface-interactive group flex h-full w-full min-w-0 max-w-full touch-manipulation flex-col gap-4 p-4 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:p-5',
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span
          aria-hidden="true"
          className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
        >
          <Icon aria-hidden="true" className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3
            dir="auto"
            lang={titleLanguage}
            title={title}
            className="line-clamp-2 break-words text-base font-medium leading-snug text-foreground [overflow-wrap:anywhere]"
          >
            {title}
          </h3>
          <p
            dir="auto"
            lang={courseLanguage}
            title={course}
            className="mt-1 break-words text-base leading-snug text-muted-foreground [overflow-wrap:anywhere]"
          >
            {course}
          </p>
        </div>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap gap-2">
        <span className={badgeClassName} title={levelFullLabel}>
          {semesterTrackText}
        </span>
        <span className={badgeClassName}>{kindLabel}</span>
        {examLabel ? <span className={badgeClassName}>{examLabel}</span> : null}
        {hasYear ? <span className={cn(badgeClassName, 'tabular-nums')}>{Math.trunc(doc.year as number)}</span> : null}
      </div>

      <div className="mt-auto flex min-h-11 min-w-0 max-w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border pt-3">
        <span
          title={metaText}
          className="min-w-0 flex-1 basis-36 break-words text-sm leading-snug text-muted-foreground [overflow-wrap:anywhere]"
        >
          {metaText}
        </span>
        <span className="inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-medium text-foreground">
          View document
          <ChevronRight
            className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5 motion-reduce:transition-none"
            aria-hidden="true"
          />
        </span>
      </div>
    </Link>
  );
}

export default DocumentCard;
