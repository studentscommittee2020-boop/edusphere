import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent, ReactNode } from "react";
import {
  ChevronDown,
  FileText,
  Loader2,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { parseExamFilename } from "@/lib/examFilename";
import { LEVELS, isLevelCode, levelLabel, levelShort } from "@/lib/levels";
import type { LevelOption } from "@/lib/levels";
import * as portalApi from "@/services/portalApi";
import type {
  DocKind,
  DocumentFilters,
  ExamType,
  PortalDocument,
  Track,
  UploadMeta,
} from "@/types/portal";
import { cn } from "@/lib/utils";

const { deleteDocument, listCourses, listDocuments, uploadDocument } =
  portalApi;

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_BATCH_FILES = 100;
const UPLOAD_CONCURRENCY = 3;
const MAX_DROP_ENTRIES = 2000;
const MAX_DROP_DEPTH = 8;
const MAX_COLLECTED_DROP_FILES = 1000;
const UPLOADED_PAGE_SIZE = 50;
// Bounds for attacker-influenceable drop data: a spoofed directory
// reader or data-transfer list must not be able to grow these arrays
// without limit, and a hanging entry.file() must not wedge the panel.
const MAX_FILE_NAME_DISPLAY = 300;
const MAX_DIRECTORY_ENTRIES = 5000;
const MAX_DROP_ITEMS = 2000;
const FILE_ENTRY_TIMEOUT_MS = 30000;

const LEVEL_GROUPS: Array<{
  label: LevelOption["group"];
  options: LevelOption[];
}> = (() => {
  const byGroup = new Map<LevelOption["group"], LevelOption[]>();
  for (const level of LEVELS) {
    const existing = byGroup.get(level.group);
    if (existing) {
      existing.push(level);
    } else {
      byGroup.set(level.group, [level]);
    }
  }
  return Array.from(byGroup.entries()).map(([label, options]) => ({
    label,
    options,
  }));
})();

const TRACK_OPTIONS: Array<{ value: Track; label: string }> = [
  { value: "french", label: "French" },
  { value: "english", label: "English" },
  { value: "arabic", label: "Arabic" },
];

const KIND_OPTIONS: Array<{ value: DocKind; label: string }> = [
  { value: "past_exam", label: "Past exam" },
  { value: "mock_exam", label: "Mock exam" },
  { value: "guide", label: "Study guide" },
  { value: "notes", label: "Notes" },
  { value: "other", label: "Other" },
];

const EXAM_OPTIONS: Array<{ value: ExamType; label: string }> = [
  { value: "midterm", label: "Midterm" },
  { value: "final", label: "Final" },
  { value: "resit", label: "Resit / 2nd session" },
  { value: "other", label: "Other" },
];

function labelMap<T extends string>(
  options: ReadonlyArray<{ value: T; label: string }>,
): Record<T, string> {
  const labels = {} as Record<T, string>;
  for (const option of options) {
    labels[option.value] = option.label;
  }
  return labels;
}

const KIND_LABELS: Record<DocKind, string> = labelMap(KIND_OPTIONS);

const TRACK_LABELS: Record<Track, string> = labelMap(TRACK_OPTIONS);

const EXAM_LABELS: Record<ExamType, string> = labelMap(EXAM_OPTIONS);

type QueueStatus = "queued" | "uploading" | "done" | "error" | "skipped";

interface UploadQueueRow {
  id: string;
  file: File;
  title: string;
  semester: string;
  track: Track;
  course: string;
  kind: DocKind;
  examType: "" | ExamType;
  year: string;
  status: QueueStatus;
  progress: number;
  error: string | null;
  metaEdited: boolean;
  serverDuplicate: boolean;
}

function asQueued(row: UploadQueueRow): UploadQueueRow {
  return {
    ...row,
    status: "queued",
    error: null,
    progress: 0,
    serverDuplicate: false,
  };
}

type BuildUploadMetaResult =
  | { ok: true; meta: UploadMeta }
  | { ok: false; error: string };

interface CollectedDrop {
  files: File[];
  hadDirectory: boolean;
  truncated: boolean;
}

interface DropCollectionState {
  visited: number;
  hadDirectory: boolean;
  truncated: boolean;
}

interface FsEntryLike {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
}

interface FsFileEntryLike extends FsEntryLike {
  file(success: (file: File) => void, failure?: (error: unknown) => void): void;
}

interface FsDirectoryReaderLike {
  readEntries(
    success: (entries: FsEntryLike[]) => void,
    failure?: (error: unknown) => void,
  ): void;
}

interface FsDirectoryEntryLike extends FsEntryLike {
  createReader(): FsDirectoryReaderLike;
}

const STATUS_LABELS: Record<QueueStatus, string> = {
  queued: "Queued",
  uploading: "Uploading",
  done: "Done",
  error: "Error",
  skipped: "Skipped",
};

const inputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-60";

const searchInputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background ps-10 pe-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const labelClassName = "mb-2 block text-sm font-medium text-foreground";

const chipClassName =
  "inline-flex items-center whitespace-nowrap rounded-md border border-border bg-muted px-3 py-1 text-xs font-medium tabular-nums text-foreground";

const courseSuggestionsId = "council-upload-course-suggestions";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return "Something went wrong. Please try again.";
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = -1;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = units[unitIndex] ?? "KB";
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
}

function formatDateOnly(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

/**
 * File names arriving via drag-and-drop entries are data, not trusted
 * display text: strip control and bidi-override characters (U+202E
 * makes "evilfdp.pdf" render as a .pdf) and cap the length before the
 * name is painted into headings, tooltips and aria-labels.
 */
function safeDisplayName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
  const capped = Array.from(cleaned).slice(0, MAX_FILE_NAME_DISPLAY).join("");
  return capped.length > 0 ? capped : "Untitled file";
}

/**
 * Titles and course names become permanent library records shown to
 * every student. Neutralise control and bidi-override characters at
 * the point of submission (defense in depth behind the server checks)
 * so a spoofed name cannot visually reorder the delete confirmation
 * or the student-facing cards.
 */
function cleanMetaText(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g, " ")
    .trim();
}

function validatePdf(candidate: File): string | null {
  if (candidate.size === 0) {
    return "That file is empty. Choose another PDF.";
  }
  const candidateName = typeof candidate.name === "string" ? candidate.name : "";
  if (candidateName.length > 512) {
    return "That file name is too long. Rename the file and try again.";
  }
  const candidateType =
    typeof candidate.type === "string" ? candidate.type.toLowerCase() : "";
  const hasPdfType = candidateType === "application/pdf";
  const hasPdfName = candidateName.toLowerCase().endsWith(".pdf");
  if (!hasPdfType && !hasPdfName) {
    return "Only PDF files are allowed.";
  }
  if (candidateType && candidateType !== "application/pdf") {
    return "Only PDF files are allowed.";
  }
  if (candidate.size > MAX_PDF_BYTES) {
    return "PDF must be 50 MB or smaller.";
  }
  return null;
}

function isPdfFileForFolder(candidate: File): boolean {
  return (
    candidate.name.toLowerCase().endsWith(".pdf") ||
    candidate.type === "application/pdf"
  );
}

async function hasPdfHeader(candidate: File): Promise<boolean> {
  try {
    const buffer = await candidate.slice(0, 1024).arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const needle = [0x25, 0x50, 0x44, 0x46, 0x2d];
    if (bytes.length < needle.length) {
      return false;
    }
    outer: for (let i = 0; i <= bytes.length - needle.length; i += 1) {
      for (let j = 0; j < needle.length; j += 1) {
        if (bytes[i + j] !== needle[j]) {
          continue outer;
        }
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isFsEntry(value: unknown): value is FsEntryLike {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["isFile"] === "boolean" &&
    typeof value["isDirectory"] === "boolean" &&
    typeof value["name"] === "string"
  );
}

function isFsFileEntry(entry: FsEntryLike): entry is FsFileEntryLike {
  if (!entry.isFile) {
    return false;
  }
  const candidate: unknown = entry;
  return isRecord(candidate) && typeof candidate["file"] === "function";
}

function isFsDirectoryEntry(entry: FsEntryLike): entry is FsDirectoryEntryLike {
  if (!entry.isDirectory) {
    return false;
  }
  const candidate: unknown = entry;
  return isRecord(candidate) && typeof candidate["createReader"] === "function";
}

function webkitEntry(item: DataTransferItem): FsEntryLike | null {
  const candidate: unknown = item;
  if (!isRecord(candidate)) {
    return null;
  }
  const fn: unknown = candidate["webkitGetAsEntry"] ?? candidate["getAsEntry"];
  if (typeof fn !== "function") {
    return null;
  }
  try {
    const result: unknown = (fn as (this: DataTransferItem) => unknown).call(item);
    return isFsEntry(result) ? result : null;
  } catch {
    return null;
  }
}

function fileFromEntry(entry: FsFileEntryLike): Promise<File | null> {
  return new Promise<File | null>((resolve) => {
    let settled = false;
    const finish = (file: File | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(file);
    };
    // A spoofed entry that never calls back must not hang the drop
    // handler forever; treat it as an unreadable file after a generous
    // timeout (native entries answer immediately).
    const timer = window.setTimeout(() => finish(null), FILE_ENTRY_TIMEOUT_MS);
    try {
      entry.file(
        (file) => finish(file),
        () => finish(null),
      );
    } catch {
      finish(null);
    }
  });
}

function readDirectoryEntries(entry: FsDirectoryEntryLike): Promise<FsEntryLike[]> {
  return new Promise<FsEntryLike[]>((resolve) => {
    let reader: FsDirectoryReaderLike;
    try {
      reader = entry.createReader();
    } catch {
      resolve([]);
      return;
    }
    const all: FsEntryLike[] = [];
    const readNext = (): void => {
      try {
        reader.readEntries(
          (entries) => {
            if (entries.length === 0 || all.length >= MAX_DIRECTORY_ENTRIES) {
              resolve(all);
              return;
            }
            for (const child of entries) {
              if (all.length >= MAX_DIRECTORY_ENTRIES) {
                break;
              }
              if (isFsEntry(child)) {
                all.push(child);
              }
            }
            if (all.length >= MAX_DIRECTORY_ENTRIES) {
              resolve(all);
              return;
            }
            readNext();
          },
          () => resolve(all),
        );
      } catch {
        resolve(all);
      }
    };
    readNext();
  });
}

async function collectEntry(
  entry: FsEntryLike,
  files: File[],
  state: DropCollectionState,
  depth: number,
): Promise<void> {
  if (
    state.visited >= MAX_DROP_ENTRIES ||
    files.length >= MAX_COLLECTED_DROP_FILES
  ) {
    state.truncated = true;
    return;
  }
  state.visited += 1;
  if (entry.isDirectory) {
    state.hadDirectory = true;
    if (depth >= MAX_DROP_DEPTH) {
      state.truncated = true;
      return;
    }
    if (!isFsDirectoryEntry(entry)) {
      return;
    }
    const children = await readDirectoryEntries(entry);
    for (const child of children) {
      if (
        state.visited >= MAX_DROP_ENTRIES ||
        files.length >= MAX_COLLECTED_DROP_FILES
      ) {
        state.truncated = true;
        return;
      }
      await collectEntry(child, files, state, depth + 1);
    }
    return;
  }
  if (isFsFileEntry(entry)) {
    const file = await fileFromEntry(entry);
    if (file) {
      files.push(file);
    }
  }
}

function filesFromDataTransfer(dataTransfer: DataTransfer): File[] {
  try {
    return Array.from(dataTransfer.files ?? []);
  } catch {
    return [];
  }
}

async function collectDroppedFiles(
  dataTransfer: DataTransfer | null | undefined,
): Promise<CollectedDrop> {
  if (!dataTransfer) {
    return { files: [], hadDirectory: false, truncated: false };
  }
  const items: DataTransferItem[] = [];
  try {
    const list = dataTransfer.items;
    if (list) {
      for (let i = 0; i < list.length && items.length < MAX_DROP_ITEMS; i += 1) {
        const item = list[i];
        if (item) {
          items.push(item);
        }
      }
    }
  } catch {
    items.length = 0;
  }
  const entries: FsEntryLike[] = [];
  for (const item of items) {
    const entry = webkitEntry(item);
    if (entry) {
      entries.push(entry);
    }
  }
  if (entries.length > 0) {
    const files: File[] = [];
    const state: DropCollectionState = {
      visited: 0,
      hadDirectory: false,
      truncated: false,
    };
    for (const entry of entries) {
      if (
        state.visited >= MAX_DROP_ENTRIES ||
        files.length >= MAX_COLLECTED_DROP_FILES
      ) {
        state.truncated = true;
        break;
      }
      await collectEntry(entry, files, state, 0);
    }
    if (files.length === 0) {
      const fallback = filesFromDataTransfer(dataTransfer);
      if (fallback.length > 0) {
        return {
          files: fallback,
          hadDirectory: state.hadDirectory,
          truncated: state.truncated,
        };
      }
    }
    return {
      files,
      hadDirectory: state.hadDirectory,
      truncated: state.truncated,
    };
  }
  return {
    files: filesFromDataTransfer(dataTransfer),
    hadDirectory: false,
    truncated: false,
  };
}

function isExamKind(kind: DocKind): boolean {
  return kind === "past_exam" || kind === "mock_exam";
}

function effectiveExamType(row: UploadQueueRow): ExamType | null {
  if (!isExamKind(row.kind)) {
    return null;
  }
  return row.examType === "" ? null : row.examType;
}

function effectiveYear(row: UploadQueueRow): number | null {
  if (!isExamKind(row.kind)) {
    return null;
  }
  const trimmed = row.year.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) ? parsed : null;
}

function buildUploadMeta(row: UploadQueueRow): BuildUploadMetaResult {
  const trimmedTitle = cleanMetaText(row.title);
  if (trimmedTitle.length < 2) {
    return { ok: false, error: "Enter a title of at least 2 characters." };
  }
  if (trimmedTitle.length > 200) {
    return {
      ok: false,
      error: "The title is too long. Keep it under 200 characters.",
    };
  }
  if (!isLevelCode(row.semester)) {
    return {
      ok: false,
      error: "Choose a valid level (for example LS2, MS1 or Concours).",
    };
  }
  const trimmedCourse = cleanMetaText(row.course);
  if (!trimmedCourse) {
    return { ok: false, error: "Enter the course name." };
  }
  if (trimmedCourse.length > 120) {
    return {
      ok: false,
      error: "The course name is too long. Keep it under 120 characters.",
    };
  }

  let examType: ExamType | null = null;
  let parsedYear: number | null = null;
  if (isExamKind(row.kind)) {
    examType = row.examType === "" ? null : row.examType;
    const trimmedYear = row.year.trim();
    if (row.kind === "past_exam" && !trimmedYear) {
      return {
        ok: false,
        error: "Enter an exam year between 2000 and 2100.",
      };
    }
    if (trimmedYear) {
      parsedYear = Number(trimmedYear);
      if (
        !Number.isInteger(parsedYear) ||
        parsedYear < 2000 ||
        parsedYear > 2100
      ) {
        return {
          ok: false,
          error: "Enter an exam year between 2000 and 2100.",
        };
      }
    }
  }

  return {
    ok: true,
    meta: {
      title: trimmedTitle,
      semester: row.semester,
      track: row.track,
      course: trimmedCourse,
      kind: row.kind,
      exam_type: examType,
      year: parsedYear,
    },
  };
}

function normalizeCourseKey(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/‌/g, "")
    .replace(/[آأإٱ]/g, "ا")
    .replace(/ئ/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ی/g, "ي")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function duplicateKeyFor(input: {
  semester: string;
  track: Track;
  course: string;
  kind: DocKind;
  examType: ExamType | null;
  year: number | null;
}): string {
  return [
    input.semester,
    input.track,
    normalizeCourseKey(input.course),
    input.kind,
    input.examType ?? "",
    input.year === null ? "" : String(input.year),
  ].join("|");
}

function queueDuplicateKey(row: UploadQueueRow): string {
  return duplicateKeyFor({
    semester: row.semester,
    track: row.track,
    course: row.course,
    kind: row.kind,
    examType: effectiveExamType(row),
    year: effectiveYear(row),
  });
}

function documentDuplicateKey(doc: PortalDocument): string {
  return duplicateKeyFor({
    semester: doc.semester,
    track: doc.track,
    course: doc.course,
    kind: doc.kind,
    examType: isExamKind(doc.kind) ? doc.exam_type : null,
    year: isExamKind(doc.kind) ? doc.year : null,
  });
}

function hasExistingDuplicate(row: UploadQueueRow, documents: PortalDocument[]): boolean {
  if (!row.course.trim()) {
    return false;
  }
  const key = queueDuplicateKey(row);
  return documents.some((doc) => documentDuplicateKey(doc) === key);
}

function hasBatchDuplicate(
  row: UploadQueueRow,
  rows: UploadQueueRow[],
  index: number,
): boolean {
  if (!row.course.trim()) {
    return false;
  }
  const key = queueDuplicateKey(row);
  return rows.slice(0, index).some(
    (other) =>
      other.id !== row.id &&
      (other.status === "queued" ||
        other.status === "uploading" ||
        other.status === "done") &&
      queueDuplicateKey(other) === key,
  );
}

type ListCourseFacetsFunction =
  (filters?: DocumentFilters) => Promise<unknown>;

function listCourseFacetsFunction(): ListCourseFacetsFunction | null {
  const record: Record<string, unknown> =
    portalApi as unknown as Record<string, unknown>;
  const candidate: unknown = record["listCourseFacets"];
  if (typeof candidate !== "function") {
    return null;
  }
  return candidate as unknown as ListCourseFacetsFunction;
}

function facetCountValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.trunc(parsed));
    }
  }
  return null;
}

function facetCountFromRecord(
  record: Record<string, unknown>,
): number | null {
  const keys = ["doc_count", "count", "document_count", "total"] as const;
  for (const key of keys) {
    const count = facetCountValue(record[key]);
    if (count !== null) {
      return count;
    }
  }
  return null;
}

function facetTotalFromData(
  data: unknown,
  filters: DocumentFilters,
): number | null {
  const directCount = facetCountValue(data);
  if (directCount !== null) {
    return directCount;
  }
  if (Array.isArray(data)) {
    if (data.length === 0) {
      return 0;
    }
    let total = 0;
    let found = false;
    for (const entry of data) {
      if (!isRecord(entry)) {
        continue;
      }
      const count = facetCountFromRecord(entry);
      if (count === null) {
        continue;
      }
      if (
        filters.semester &&
        typeof entry["semester"] === "string" &&
        entry["semester"] !== filters.semester
      ) {
        continue;
      }
      if (
        filters.track &&
        typeof entry["track"] === "string" &&
        entry["track"] !== filters.track
      ) {
        continue;
      }
      if (
        filters.kind &&
        typeof entry["kind"] === "string" &&
        entry["kind"] !== filters.kind
      ) {
        continue;
      }
      if (
        filters.course &&
        typeof entry["course"] === "string" &&
        entry["course"] !== filters.course
      ) {
        continue;
      }
      if (
        filters.exam_type &&
        typeof entry["exam_type"] === "string" &&
        entry["exam_type"] !== filters.exam_type
      ) {
        continue;
      }
      found = true;
      total += count;
    }
    return found ? total : null;
  }
  if (isRecord(data)) {
    const recordCount = facetCountFromRecord(data);
    if (recordCount !== null) {
      return recordCount;
    }
    const keys = ["facets", "courses", "rows", "data"] as const;
    for (const key of keys) {
      const nested: unknown = data[key];
      if (Array.isArray(nested)) {
        return facetTotalFromData(nested, filters);
      }
    }
  }
  return null;
}

const duplicateBadgeClassName = cn(
  chipClassName,
  "border-destructive/40 bg-destructive/10 text-destructive",
);

function statusBadgeClassName(status: QueueStatus): string {
  switch (status) {
    case "uploading":
      return cn(chipClassName, "border-primary/40 bg-primary/10");
    case "done":
      return cn(chipClassName, "border-secondary/40 bg-secondary/10");
    case "error":
      return duplicateBadgeClassName;
    case "skipped":
      return cn(chipClassName, "text-muted-foreground");
    default:
      return chipClassName;
  }
}

interface UploadProgressProps {
  label: string;
  value: number;
  valueText: string;
  caption: ReactNode;
  className?: string;
}

function UploadProgress({
  label,
  value,
  valueText,
  caption,
  className,
}: UploadProgressProps) {
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={valueText}
        className="h-2.5 overflow-hidden rounded-full bg-muted"
      >
        <div
          className="h-full bg-primary motion-safe:transition-[width] motion-safe:duration-200"
          style={{ width: `${value}%` }}
        />
      </div>
      <p className="text-sm tabular-nums text-muted-foreground">{caption}</p>
    </div>
  );
}

function LevelSelectOptions({
  currentValue,
}: {
  currentValue?: string;
}) {
  const hasCurrentOutsideLevels =
    typeof currentValue === "string" &&
    currentValue.length > 0 &&
    !LEVELS.some((level) => level.code === currentValue);
  return (
    <>
      {hasCurrentOutsideLevels && currentValue && (
        <option value={currentValue}>{levelLabel(currentValue)}</option>
      )}
      {LEVEL_GROUPS.map((group) => (
        <optgroup key={group.label} label={group.label}>
          {group.options.map((level) => (
            <option key={level.code} value={level.code}>
              {levelLabel(level.code)}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

interface QueueRowProps {
  row: UploadQueueRow;
  rowNumber: number;
  showDuplicate: boolean;
  batchRunning: boolean;
  courseSuggestionsId: string;
  onTitleChange: (id: string, value: string) => void;
  onMetaChange: (id: string, patch: Partial<UploadQueueRow>) => void;
  onRemove: (id: string) => void;
  onToggleSkip: (id: string, skipped: boolean) => void;
  onRetry: (id: string) => void;
}

const QueueRow = memo(function QueueRow({
  row,
  rowNumber,
  showDuplicate,
  batchRunning,
  courseSuggestionsId,
  onTitleChange,
  onMetaChange,
  onRemove,
  onToggleSkip,
  onRetry,
}: QueueRowProps) {
  void batchRunning;
  const controlDisabled = row.status === "uploading" || row.status === "done";
  const displayName = safeDisplayName(row.file.name);
  const [detailsExpanded, setDetailsExpanded] = useState<boolean>(
    () => row.status === "error" || rowNumber <= 1,
  );

  useEffect(() => {
    if (row.status === "error") {
      setDetailsExpanded(true);
    }
  }, [row.status]);

  const summaryParts: string[] = [
    levelShort(row.semester),
    TRACK_LABELS[row.track],
    row.course.trim() || "No course yet",
    KIND_LABELS[row.kind],
  ];
  const examTypeValue = row.examType;
  if (isExamKind(row.kind) && examTypeValue) {
    summaryParts.push(EXAM_LABELS[examTypeValue]);
  }
  const yearValue = row.year.trim();
  if (isExamKind(row.kind) && yearValue) {
    summaryParts.push(yearValue);
  }
  const summaryText = summaryParts.join(" · ");

  return (
    <article className="min-w-0 max-w-full rounded-xl border border-border bg-background p-4">
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <h4
            dir="auto"
            title={displayName}
            className="break-all font-medium [overflow-wrap:anywhere]"
          >
            {displayName}
          </h4>
          <p className="mt-1 text-sm text-muted-foreground">
            {formatFileSize(row.file.size)}
          </p>
          <p dir="auto" className="mt-1 break-words text-sm text-muted-foreground">
            {summaryText}
          </p>
        </div>
        <Button
          type="button"
          id={`${row.id}-remove`}
          variant="ghost"
          disabled={controlDisabled}
          className="h-11 min-h-11 shrink-0 px-3"
          aria-label={`Remove ${displayName}`}
          onClick={() => onRemove(row.id)}
        >
          <X aria-hidden="true" />
          Remove
        </Button>
      </div>

      <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
        <span className={statusBadgeClassName(row.status)}>
          {STATUS_LABELS[row.status]}
          {row.status === "uploading" ? ` ${row.progress}%` : ""}
        </span>
        {showDuplicate && (
          <span className={duplicateBadgeClassName}>
            Possible duplicate
          </span>
        )}
      </div>

      <div className="mt-3 min-w-0">
        <Button
          type="button"
          variant="outline"
          aria-expanded={detailsExpanded}
          aria-controls={`${row.id}-details`}
          className="h-11 min-h-11 w-full justify-between px-3 sm:w-auto sm:min-w-44"
          onClick={() => setDetailsExpanded((value) => !value)}
        >
          <span>
            Document details
            <span className="sr-only"> for {displayName}</span>
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "shrink-0 motion-safe:transition-transform motion-safe:duration-200",
              detailsExpanded && "rotate-180",
            )}
          />
        </Button>
      </div>

      {row.status === "error" && row.error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {row.error}
        </p>
      )}

      {row.status === "uploading" && (
        <UploadProgress
          className="mt-3"
          label={`Upload progress for ${displayName}`}
          value={row.progress}
          valueText={`Uploading ${row.progress}%`}
          caption={<>Uploading… {row.progress}%</>}
        />
      )}

      {detailsExpanded && (
        <div
          id={`${row.id}-details`}
          className="mt-4 grid min-w-0 grid-cols-2 gap-3"
        >
          <div className="col-span-2 min-w-0">
            <label htmlFor={`${row.id}-title`} className={labelClassName}>
              Title {rowNumber}
              <span className="sr-only"> for {displayName}</span>
            </label>
            <input
              id={`${row.id}-title`}
              name={`${row.id}-title`}
              type="text"
              dir="auto"
              value={row.title}
              disabled={controlDisabled}
              onChange={(event) => onTitleChange(row.id, event.target.value)}
              placeholder="e.g. Calculus final exam 2024"
              autoComplete="off"
              maxLength={200}
              className={inputClassName}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${row.id}-semester`} className={labelClassName}>
              Level {rowNumber}
              <span className="sr-only"> for {displayName}</span>
            </label>
            <select
              id={`${row.id}-semester`}
              name={`${row.id}-semester`}
              value={row.semester}
              disabled={controlDisabled}
              onChange={(event) =>
                onMetaChange(row.id, { semester: event.target.value })
              }
              className={inputClassName}
            >
              <LevelSelectOptions currentValue={row.semester} />
            </select>
          </div>
          <div className="min-w-0">
            <label htmlFor={`${row.id}-track`} className={labelClassName}>
              Track {rowNumber}
              <span className="sr-only"> for {displayName}</span>
            </label>
            <select
              id={`${row.id}-track`}
              name={`${row.id}-track`}
              value={row.track}
              disabled={controlDisabled}
              onChange={(event) =>
                onMetaChange(row.id, { track: event.target.value as Track })
              }
              className={inputClassName}
            >
              {TRACK_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="col-span-2 min-w-0">
            <label htmlFor={`${row.id}-course`} className={labelClassName}>
              Course {rowNumber}
              <span className="sr-only"> for {displayName}</span>
            </label>
            <input
              id={`${row.id}-course`}
              name={`${row.id}-course`}
              type="text"
              dir="auto"
              value={row.course}
              disabled={controlDisabled}
              onChange={(event) =>
                onMetaChange(row.id, { course: event.target.value })
              }
              placeholder="e.g. Calculus"
              autoComplete="off"
              maxLength={120}
              list={courseSuggestionsId}
              className={inputClassName}
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={`${row.id}-kind`} className={labelClassName}>
              Kind {rowNumber}
              <span className="sr-only"> for {displayName}</span>
            </label>
            <select
              id={`${row.id}-kind`}
              name={`${row.id}-kind`}
              value={row.kind}
              disabled={controlDisabled}
              onChange={(event) =>
                onMetaChange(row.id, { kind: event.target.value as DocKind })
              }
              className={inputClassName}
            >
              {KIND_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          {isExamKind(row.kind) && (
            <div className="order-6 col-span-2 min-w-0">
              <label htmlFor={`${row.id}-exam-type`} className={labelClassName}>
                Exam session {rowNumber}
                <span className="sr-only"> for {displayName}</span>
              </label>
              <select
                id={`${row.id}-exam-type`}
                name={`${row.id}-exam-type`}
                value={row.examType}
                disabled={controlDisabled}
                onChange={(event) =>
                  onMetaChange(row.id, {
                    examType: event.target.value as "" | ExamType,
                  })
                }
                className={inputClassName}
              >
                <option value="">No session</option>
                {EXAM_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          {isExamKind(row.kind) && (
            <div className="order-5 min-w-0">
              <label htmlFor={`${row.id}-year`} className={labelClassName}>
                Exam year {rowNumber}
                <span className="sr-only"> for {displayName}</span>
              </label>
              <input
                id={`${row.id}-year`}
                name={`${row.id}-year`}
                type="number"
                inputMode="numeric"
                min={2000}
                max={2100}
                value={row.year}
                disabled={controlDisabled}
                onChange={(event) =>
                  onMetaChange(row.id, { year: event.target.value })
                }
                placeholder="2024"
                className={inputClassName}
              />
            </div>
          )}
        </div>
      )}

      <div className="mt-3 flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <label
          htmlFor={`${row.id}-skip`}
          className="inline-flex min-h-11 cursor-pointer touch-manipulation items-center gap-2 text-sm font-medium"
        >
          <input
            id={`${row.id}-skip`}
            name={`${row.id}-skip`}
            type="checkbox"
            checked={row.status === "skipped"}
            disabled={controlDisabled}
            onChange={(event) => onToggleSkip(row.id, event.target.checked)}
            className="h-5 w-5 shrink-0"
          />
          Skip this file
          <span className="sr-only">: {displayName}</span>
        </label>
        {row.status === "error" && (
          <Button
            type="button"
            variant="outline"
            disabled={batchRunning}
            className="h-11 min-h-11 w-full px-3 sm:w-auto"
            aria-label={`Retry ${displayName}`}
            onClick={() => onRetry(row.id)}
          >
            <RotateCcw aria-hidden="true" />
            Retry
          </Button>
        )}
      </div>
    </article>
  );
});

export default function FilesPanel() {
  const [documents, setDocuments] = useState<PortalDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [inferredTotal, setInferredTotal] = useState<number | null>(null);
  const [facetTotal, setFacetTotal] = useState<number | null>(null);

  const [search, setSearch] = useState("");
  const [filterSemester, setFilterSemester] = useState("");
  const [filterTrack, setFilterTrack] = useState<"" | Track>("");
  const [filterKind, setFilterKind] = useState<"" | DocKind>("");
  const [filterExamType, setFilterExamType] = useState<"" | ExamType>("");
  const [courseSuggestions, setCourseSuggestions] =
    useState<Awaited<ReturnType<typeof listCourses>>>([]);

  const [defaultSemester, setDefaultSemester] = useState("LS1");
  const [defaultTrack, setDefaultTrack] = useState<Track>("french");
  const [defaultCourse, setDefaultCourse] = useState("");
  const [defaultKind, setDefaultKind] = useState<DocKind>("past_exam");
  const [defaultExamType, setDefaultExamType] = useState<ExamType>("final");
  const [defaultYear, setDefaultYear] = useState(() =>
    String(new Date().getFullYear())
  );

  const [queue, setQueue] = useState<UploadQueueRow[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [uploadSummary, setUploadSummary] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const [docToDelete, setDocToDelete] = useState<PortalDocument | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef(0);
  const rowIdRef = useRef(0);
  const batchRunningRef = useRef(false);
  const documentsRequestRef = useRef(0);
  const facetRequestRef = useRef(0);
  const documentsFiltersRef = useRef<DocumentFilters>({});
  const courseRequestRef = useRef(0);
  const mountedRef = useRef(false);
  const queueRef = useRef<UploadQueueRow[]>([]);
  const pendingAddRef = useRef(0);
  const cancelledIdsRef = useRef<Set<string>>(new Set<string>());
  const cancelRequestedRef = useRef(false);
  const fetchedCountRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);
  const documentsRef = useRef<PortalDocument[]>([]);
  const hasMoreRef = useRef(false);
  const facetTotalRef = useRef<number | null>(null);
  const documentsLoadedRef = useRef(false);

  const mutateQueue = useCallback(
    (updater: (prev: UploadQueueRow[]) => UploadQueueRow[]) => {
      const next = updater(queueRef.current);
      if (next === queueRef.current) {
        return;
      }
      queueRef.current = next;
      if (mountedRef.current) {
        setQueue(next);
      }
    },
    [],
  );

  const updateRow = useCallback(
    (id: string, patch: Partial<UploadQueueRow>) => {
      mutateQueue((prev) => {
        let changed = false;
        const next = prev.map((row) => {
          if (row.id !== id) {
            return row;
          }
          changed = true;
          return { ...row, ...patch };
        });
        return changed ? next : prev;
      });
    },
    [mutateQueue],
  );

  const updateRowMeta = useCallback(
    (id: string, patch: Partial<UploadQueueRow>) => {
      updateRow(id, { ...patch, metaEdited: true, serverDuplicate: false });
    },
    [updateRow],
  );

  const handleTitleChange = useCallback(
    (id: string, value: string) => {
      updateRow(id, { title: value });
    },
    [updateRow],
  );

  const loadDocuments = useCallback(async () => {
    const requestId = ++documentsRequestRef.current;
    documentsLoadedRef.current = false;
    if (mountedRef.current) {
      setLoading(true);
      setLoadError(null);
      setLoadMoreError(null);
    }
    try {
      const data = await listDocuments({
        ...documentsFiltersRef.current,
        limit: UPLOADED_PAGE_SIZE,
        offset: 0,
      });
      if (requestId !== documentsRequestRef.current || !mountedRef.current) {
        return;
      }
      fetchedCountRef.current = data.length;
      documentsRef.current = data;
      documentsLoadedRef.current = true;
      setDocuments(data);
      const reachedFacetTotal =
        facetTotalRef.current !== null && data.length >= facetTotalRef.current;
      setHasMore(data.length === UPLOADED_PAGE_SIZE && !reachedFacetTotal);
      setInferredTotal(
        data.length < UPLOADED_PAGE_SIZE ? data.length : null,
      );
    } catch (error) {
      if (requestId !== documentsRequestRef.current || !mountedRef.current) {
        return;
      }
      setLoadError(errorMessage(error));
    } finally {
      if (requestId === documentsRequestRef.current && mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const loadFacetTotal = useCallback(async () => {
    const facetsFunction = listCourseFacetsFunction();
    if (!facetsFunction) {
      facetTotalRef.current = null;
      if (mountedRef.current) {
        setFacetTotal(null);
      }
      return;
    }
    const requestId = ++facetRequestRef.current;
    const filtersSnapshot: DocumentFilters = {
      ...documentsFiltersRef.current,
    };
    try {
      const data: unknown = await facetsFunction(filtersSnapshot);
      if (requestId !== facetRequestRef.current || !mountedRef.current) {
        return;
      }
      const total = facetTotalFromData(data, filtersSnapshot);
      facetTotalRef.current = total;
      setFacetTotal(total);
    } catch {
      if (requestId !== facetRequestRef.current || !mountedRef.current) {
        return;
      }
      facetTotalRef.current = null;
      setFacetTotal(null);
    }
  }, []);

  const loadMoreDocuments = useCallback(async () => {
    if (loadMoreInFlightRef.current) {
      return;
    }
    const generation = documentsRequestRef.current;
    const offset = fetchedCountRef.current;
    const filtersSnapshot: DocumentFilters = {
      ...documentsFiltersRef.current,
    };
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const data = await listDocuments({
        ...filtersSnapshot,
        limit: UPLOADED_PAGE_SIZE,
        offset,
      });
      if (generation !== documentsRequestRef.current || !mountedRef.current) {
        return;
      }
      fetchedCountRef.current += data.length;
      if (data.length > 0) {
        setDocuments((prev) => {
          const seen = new Set(prev.map((doc) => doc.id));
          const fresh = data.filter((doc) => !seen.has(doc.id));
          return fresh.length > 0 ? [...prev, ...fresh] : prev;
        });
      }
      const pageWasFull = data.length === UPLOADED_PAGE_SIZE;
      const reachedFacetTotal =
        facetTotalRef.current !== null &&
        fetchedCountRef.current >= facetTotalRef.current;
      setHasMore(pageWasFull && !reachedFacetTotal);
      if (!pageWasFull) {
        setInferredTotal(fetchedCountRef.current);
      }
    } catch (error) {
      if (generation !== documentsRequestRef.current || !mountedRef.current) {
        return;
      }
      setLoadMoreError(errorMessage(error));
    } finally {
      loadMoreInFlightRef.current = false;
      if (mountedRef.current) {
        setLoadingMore(false);
      }
    }
  }, []);

  const loadCourseSuggestions = useCallback(async () => {
    const requestId = ++courseRequestRef.current;
    try {
      const data = await listCourses();
      if (requestId === courseRequestRef.current && mountedRef.current) {
        setCourseSuggestions(data);
      }
    } catch {
      // Course suggestions are optional; the course field remains free text.
    }
  }, []);

  const checkServerDuplicate = useCallback(
    async (
      row: UploadQueueRow,
      duplicateKey: string,
      cache: Map<string, Promise<boolean>>,
    ): Promise<boolean> => {
      if (!row.course.trim() || !isLevelCode(row.semester)) {
        return false;
      }
      const cached = cache.get(duplicateKey);
      if (cached) {
        return cached;
      }
      const promise = (async (): Promise<boolean> => {
        const hasActiveListFilters =
          Object.keys(documentsFiltersRef.current).length > 0;
        const localListIsComplete =
          documentsLoadedRef.current &&
          !hasMoreRef.current &&
          !hasActiveListFilters &&
          (facetTotalRef.current === null ||
            documentsRef.current.length >= facetTotalRef.current);
        if (localListIsComplete) {
          return false;
        }
        try {
          const examType = effectiveExamType(row);
          const year = effectiveYear(row);
          const serverDocuments = await listDocuments({
            semester: row.semester,
            track: row.track,
            course: row.course.trim(),
            kind: row.kind,
            ...(examType !== null ? { exam_type: examType } : {}),
            ...(year !== null ? { year } : {}),
            limit: 50,
            offset: 0,
          });
          return serverDocuments.some(
            (doc) => documentDuplicateKey(doc) === duplicateKey,
          );
        } catch {
          return false;
        }
      })();
      cache.set(duplicateKey, promise);
      return promise;
    },
    [],
  );

  useEffect(() => {
    documentsRef.current = documents;
  }, [documents]);

  useEffect(() => {
    hasMoreRef.current = hasMore;
  }, [hasMore]);

  useEffect(() => {
    facetTotalRef.current = facetTotal;
    if (
      facetTotal !== null &&
      documentsLoadedRef.current &&
      documentsRef.current.length >= facetTotal
    ) {
      setHasMore(false);
    }
  }, [facetTotal]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRequestedRef.current = true;
    };
  }, []);

  useEffect(() => {
    const filters: DocumentFilters = {};
    if (search.trim()) {
      filters.search = search.trim();
    }
    if (filterSemester) {
      filters.semester = filterSemester;
    }
    if (filterTrack) {
      filters.track = filterTrack;
    }
    if (filterKind) {
      filters.kind = filterKind;
    }
    if (filterExamType) {
      filters.exam_type = filterExamType;
    }
    documentsFiltersRef.current = filters;

    const timer = window.setTimeout(() => {
      void loadDocuments();
      void loadFacetTotal();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [
    loadDocuments,
    loadFacetTotal,
    search,
    filterSemester,
    filterTrack,
    filterKind,
    filterExamType,
  ]);

  useEffect(() => {
    void loadCourseSuggestions();
  }, [loadCourseSuggestions]);

  useEffect(() => {
    const preventBrowserOpen = (event: Event) => {
      event.preventDefault();
    };
    window.addEventListener("dragover", preventBrowserOpen);
    window.addEventListener("drop", preventBrowserOpen);
    return () => {
      window.removeEventListener("dragover", preventBrowserOpen);
      window.removeEventListener("drop", preventBrowserOpen);
    };
  }, []);

  const courseNames = Array.from(
    new Set(courseSuggestions.map((entry) => entry.course)),
  ).sort((a, b) => a.localeCompare(b));

  const queuedCount = queue.filter((row) => row.status === "queued").length;
  const failedCount = queue.filter((row) => row.status === "error").length;
  const doneCount = queue.filter((row) => row.status === "done").length;
  const finishedCount = queue.filter(
    (row) => row.status === "done" || row.status === "skipped",
  ).length;
  const totalQueueSize = queue.reduce((sum, row) => sum + row.file.size, 0);
  const displayTotal = facetTotal ?? inferredTotal;
  const uploadedSummaryText = loading
    ? ""
    : displayTotal !== null
      ? `${displayTotal} ${displayTotal === 1 ? "document" : "documents"}${
          documents.length < displayTotal
            ? ` · ${documents.length} loaded`
            : ""
        }`
      : `${documents.length} ${
          documents.length === 1 ? "document" : "documents"
        } loaded`;
  const activeQueueCount = queue.filter(
    (row) => row.status !== "skipped",
  ).length;
  const overallProgress =
    activeQueueCount === 0
      ? 0
      : Math.round(
          queue.reduce(
            (sum, row) =>
              sum +
              (row.status === "done"
                ? 100
                : row.status === "uploading"
                  ? row.progress
                  : 0),
            0,
          ) / activeQueueCount,
        );

  const hasActiveFilters =
    search.trim() !== "" ||
    filterSemester !== "" ||
    filterTrack !== "" ||
    filterKind !== "" ||
    filterExamType !== "";

  function clearFilters() {
    setSearch("");
    setFilterSemester("");
    setFilterTrack("");
    setFilterKind("");
    setFilterExamType("");
  }

  async function addFiles(candidates: File[], notice?: string) {
    if (candidates.length === 0) {
      return;
    }
    if (batchRunningRef.current) {
      setBatchError(
        "Wait for the current uploads to finish before adding more files.",
      );
      return;
    }
    const room = Math.max(
      0,
      MAX_BATCH_FILES - queueRef.current.length - pendingAddRef.current,
    );
    if (room === 0) {
      setBatchError(
        "Maximum 100 files per batch. Clear finished files before adding more.",
      );
      return;
    }
    const selected = candidates.slice(0, room);
    let message: string | null = null;
    if (candidates.length > room) {
      message = `Maximum 100 files per batch. Only the first ${room} ${
        room === 1 ? "file was" : "files were"
      } added.`;
    } else if (notice) {
      message = notice;
    }
    setBatchError(message);
    setUploadSummary(null);

    pendingAddRef.current += selected.length;
    const newRows: UploadQueueRow[] = [];
    try {
      for (const candidate of selected) {
        const parsed = parseExamFilename(candidate.name);
        let fileError = validatePdf(candidate);
        if (!fileError && !(await hasPdfHeader(candidate))) {
          fileError = "That file doesn't look like a PDF. Choose a PDF file.";
        }
        rowIdRef.current += 1;
        newRows.push({
          id: `queue-${rowIdRef.current}`,
          file: candidate,
          title: cleanMetaText(parsed.title) || "Untitled document",
          semester: defaultSemester,
          track: parsed.track ?? defaultTrack,
          course: defaultCourse,
          kind: parsed.kind ?? defaultKind,
          examType: parsed.exam_type ?? defaultExamType,
          year: parsed.year !== null ? String(parsed.year) : defaultYear,
          status: fileError ? "error" : "queued",
          progress: 0,
          error: fileError,
          metaEdited: false,
          serverDuplicate: false,
        });
      }
      mutateQueue((prev) => [...prev, ...newRows]);
    } finally {
      pendingAddRef.current = Math.max(
        0,
        pendingAddRef.current - selected.length,
      );
    }
  }

  function resetDragging() {
    dragCounterRef.current = 0;
    setDragging(false);
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (batchRunningRef.current) {
      return;
    }
    dragCounterRef.current += 1;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.dataTransfer.dropEffect = batchRunningRef.current ? "none" : "copy";
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setDragging(false);
    }
  }

  async function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    resetDragging();
    if (batchRunningRef.current) {
      setBatchError(
        "Wait for the current uploads to finish before adding more files.",
      );
      return;
    }
    const collected = await collectDroppedFiles(event.dataTransfer);
    if (collected.files.length === 0) {
      if (collected.hadDirectory) {
        setBatchError(
          collected.truncated
            ? "That folder is large and no PDF files were collected."
            : "No PDF files were found in that folder.",
        );
      }
      return;
    }
    const candidates = collected.hadDirectory
      ? collected.files.filter(isPdfFileForFolder)
      : collected.files;
    if (candidates.length === 0) {
      setBatchError("No PDF files were found in that folder.");
      return;
    }
    const notice = collected.truncated
      ? "That folder is very large. Only the first files found were added."
      : undefined;
    await addFiles(candidates, notice);
  }

  function applyDefaultsToAll() {
    if (batchRunningRef.current) {
      return;
    }
    const courseDefault = defaultCourse;
    const yearDefault = defaultYear.trim();
    mutateQueue((prev) =>
      prev.map((row) => {
        if (
          row.status === "uploading" ||
          row.status === "done" ||
          row.metaEdited
        ) {
          return row;
        }
        return {
          ...row,
          semester: defaultSemester,
          track: defaultTrack,
          course: courseDefault.trim() ? courseDefault : row.course,
          kind: defaultKind,
          examType: defaultExamType,
          year: yearDefault ? defaultYear : row.year,
          serverDuplicate: false,
        };
      }),
    );
  }

  const removeRow = useCallback(
    (id: string) => {
      const current = queueRef.current;
      const index = current.findIndex((row) => row.id === id);
      if (index < 0) {
        return;
      }
      const row = current[index];
      if (!row || row.status === "uploading" || row.status === "done") {
        return;
      }
      if (batchRunningRef.current) {
        cancelledIdsRef.current.add(id);
      }
      const fallback = current[index + 1] ?? current[index - 1];
      mutateQueue((prev) => prev.filter((item) => item.id !== id));
      const targetId = fallback ? `${fallback.id}-remove` : "council-upload-file";
      const focusTarget = () => {
        document.getElementById(targetId)?.focus();
      };
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(focusTarget);
      } else {
        focusTarget();
      }
    },
    [mutateQueue],
  );

  const toggleSkipped = useCallback(
    (id: string, skipped: boolean) => {
      const row = queueRef.current.find((item) => item.id === id);
      if (!row || row.status === "uploading" || row.status === "done") {
        return;
      }
      if (skipped) {
        cancelledIdsRef.current.add(id);
        updateRow(id, {
          status: "skipped",
          error: null,
          progress: 0,
          serverDuplicate: false,
        });
        return;
      }
      const wasCancelled = cancelledIdsRef.current.has(id);
      cancelledIdsRef.current.delete(id);
      if (wasCancelled) {
        cancelRequestedRef.current = false;
      }
      updateRow(id, asQueued(row));
    },
    [updateRow],
  );

  const cancelRemaining = useCallback(() => {
    if (!batchRunningRef.current) {
      return;
    }
    cancelRequestedRef.current = true;
    mutateQueue((prev) =>
      prev.map((row) => {
        if (row.status !== "queued") {
          return row;
        }
        cancelledIdsRef.current.add(row.id);
        return {
          ...row,
          status: "skipped" as QueueStatus,
          error: null,
          progress: 0,
          serverDuplicate: false,
        };
      }),
    );
  }, [mutateQueue]);

  const uploadRows = useCallback(
    async (ids: string[]) => {
      if (batchRunningRef.current || ids.length === 0) {
        return;
      }
      batchRunningRef.current = true;
      cancelRequestedRef.current = false;
      cancelledIdsRef.current = new Set<string>();
      if (mountedRef.current) {
        setBatchRunning(true);
        setBatchError(null);
        setUploadSummary(null);
      }

      let uploaded = 0;
      let failed = 0;
      let cancelled = 0;
      const serverDuplicateCache = new Map<string, Promise<boolean>>();
      const progressMarks = new Map<string, { pct: number; at: number }>();
      const applyProgress = (id: string, rawPct: number) => {
        const pct = Math.min(100, Math.max(0, Math.round(rawPct)));
        const now = Date.now();
        const prevMark = progressMarks.get(id);
        if (
          prevMark &&
          (pct === prevMark.pct ||
            (pct - prevMark.pct < 3 && now - prevMark.at < 250))
        ) {
          return;
        }
        progressMarks.set(id, { pct, at: now });
        updateRow(id, { progress: pct });
      };

      try {
        let nextIndex = 0;
        async function worker(): Promise<void> {
          while (true) {
            const id = ids[nextIndex];
            nextIndex += 1;
            if (id === undefined) {
              return;
            }
            if (cancelRequestedRef.current || cancelledIdsRef.current.has(id)) {
              cancelled += 1;
              continue;
            }
            let latest = queueRef.current.find((row) => row.id === id);
            if (
              !latest ||
              latest.status === "skipped" ||
              cancelledIdsRef.current.has(id) ||
              cancelRequestedRef.current
            ) {
              cancelled += 1;
              continue;
            }
            const fileValidationError = validatePdf(latest.file);
            if (fileValidationError) {
              updateRow(latest.id, {
                status: "error",
                error: fileValidationError,
                progress: 0,
              });
              failed += 1;
              continue;
            }
            if (!(await hasPdfHeader(latest.file))) {
              updateRow(latest.id, {
                status: "error",
                error: "That file doesn't look like a PDF. Choose a PDF file.",
                progress: 0,
              });
              failed += 1;
              continue;
            }
            latest = queueRef.current.find((row) => row.id === id);
            if (
              !latest ||
              latest.status === "skipped" ||
              cancelledIdsRef.current.has(id) ||
              cancelRequestedRef.current
            ) {
              cancelled += 1;
              continue;
            }
            const checkedDuplicateKey = queueDuplicateKey(latest);
            const serverDuplicate = await checkServerDuplicate(
              latest,
              checkedDuplicateKey,
              serverDuplicateCache,
            );
            latest = queueRef.current.find((row) => row.id === id);
            if (
              !latest ||
              latest.status === "skipped" ||
              cancelledIdsRef.current.has(id) ||
              cancelRequestedRef.current
            ) {
              cancelled += 1;
              continue;
            }
            const built = buildUploadMeta(latest);
            if (!built.ok) {
              updateRow(latest.id, {
                status: "error",
                error: built.error,
                progress: 0,
              });
              failed += 1;
              continue;
            }
            const uploadId = latest.id;
            const uploadFile = latest.file;
            const finalDuplicateKey = queueDuplicateKey(latest);
            updateRow(uploadId, {
              status: "uploading",
              error: null,
              progress: 0,
              serverDuplicate:
                serverDuplicate && finalDuplicateKey === checkedDuplicateKey,
            });
            try {
              await uploadDocument(uploadFile, built.meta, (pct) => {
                applyProgress(uploadId, pct);
              });
              updateRow(uploadId, {
                status: "done",
                error: null,
                progress: 100,
              });
              uploaded += 1;
            } catch (error) {
              updateRow(uploadId, {
                status: "error",
                error: errorMessage(error),
                progress: 0,
              });
              failed += 1;
            }
          }
        }

        const workerCount = Math.min(UPLOAD_CONCURRENCY, ids.length);
        await Promise.all(
          Array.from({ length: workerCount }, () => worker()),
        );

        if (!mountedRef.current) {
          return;
        }
        const summary =
          cancelled > 0
            ? `${uploaded} uploaded, ${failed} failed, ${cancelled} not started`
            : `${uploaded} uploaded, ${failed} failed`;
        setUploadSummary(summary);
        if (failed > 0) {
          toast.error(summary);
        } else if (uploaded > 0) {
          toast.success(summary);
        } else if (cancelled > 0) {
          toast.info(summary);
        }
        void loadDocuments();
        void loadFacetTotal();
        void loadCourseSuggestions();
      } catch (error) {
        if (mountedRef.current) {
          setBatchError(errorMessage(error));
        }
      } finally {
        batchRunningRef.current = false;
        if (mountedRef.current) {
          setBatchRunning(false);
        }
      }
    },
    [
      updateRow,
      checkServerDuplicate,
      loadDocuments,
      loadFacetTotal,
      loadCourseSuggestions,
    ],
  );

  function handleUploadQueue() {
    if (batchRunningRef.current) {
      return;
    }
    const current = queueRef.current;
    const eligible = current
      .filter((row) => row.status === "queued")
      .map((row) => row.id);
    if (eligible.length === 0) {
      setUploadSummary(null);
      setBatchError(
        current.some((row) => row.status === "skipped")
          ? "All files are skipped or finished. Unskip a file to upload it."
          : "Choose at least one PDF file to upload.",
      );
      return;
    }
    void uploadRows(eligible);
  }

  function handleRetryFailed() {
    if (batchRunningRef.current) {
      return;
    }
    const failedIds = queueRef.current
      .filter((row) => row.status === "error")
      .map((row) => row.id);
    if (failedIds.length === 0) {
      return;
    }
    mutateQueue((prev) =>
      prev.map((row) => (row.status === "error" ? asQueued(row) : row)),
    );
    void uploadRows(failedIds);
  }

  const handleRetryRow = useCallback(
    (id: string) => {
      if (batchRunningRef.current) {
        return;
      }
      const row = queueRef.current.find((item) => item.id === id);
      if (!row || row.status !== "error") {
        return;
      }
      mutateQueue((prev) =>
        prev.map((item) => (item.id === id ? asQueued(item) : item)),
      );
      void uploadRows([id]);
    },
    [mutateQueue, uploadRows],
  );

  const handleClearFinished = useCallback(() => {
    mutateQueue((prev) =>
      prev.filter((row) => row.status !== "done" && row.status !== "skipped"),
    );
  }, [mutateQueue]);

  async function handleDelete() {
    if (!docToDelete || deleting) {
      return;
    }
    const deletedId = docToDelete.id;
    setDeleting(true);
    try {
      await deleteDocument(deletedId);
      toast.success(`Deleted “${docToDelete.title}”.`);
      setDocToDelete(null);
      setDocuments((prev) => prev.filter((doc) => doc.id !== deletedId));
      documentsRef.current = documentsRef.current.filter(
        (doc) => doc.id !== deletedId,
      );
      fetchedCountRef.current = Math.max(0, fetchedCountRef.current - 1);
      setInferredTotal((prev) => (prev === null ? prev : Math.max(0, prev - 1)));
      void loadFacetTotal();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="w-full max-w-full min-w-0 space-y-8">
      <section
        aria-labelledby="council-upload-heading"
        className="w-full max-w-full min-w-0 rounded-xl border border-border bg-card p-4 sm:p-6"
      >
        <h2 id="council-upload-heading" className="text-xl font-medium">
          Upload documents
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Upload many exam PDFs at once. Students can view uploaded PDFs in
          the browser with their name and email watermarked on every page.
        </p>

        <fieldset disabled={batchRunning} className="mt-5 min-w-0 max-w-full">
          <legend className="sr-only">Defaults for all files</legend>
          <h3 className="text-base font-medium">Defaults for all files</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Choose the level, track, course, kind, exam session and year once.
            File names fill in each row when they can.
          </p>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
            <div className="min-w-0">
              <label
                htmlFor="council-upload-default-semester"
                className={labelClassName}
              >
                Level
              </label>
              <select
                id="council-upload-default-semester"
                name="default-semester"
                value={defaultSemester}
                onChange={(event) => setDefaultSemester(event.target.value)}
                className={inputClassName}
              >
                <LevelSelectOptions currentValue={defaultSemester} />
              </select>
            </div>
            <div className="min-w-0">
              <label
                htmlFor="council-upload-default-track"
                className={labelClassName}
              >
                Track
              </label>
              <select
                id="council-upload-default-track"
                name="default-track"
                value={defaultTrack}
                onChange={(event) =>
                  setDefaultTrack(event.target.value as Track)
                }
                className={inputClassName}
              >
                {TRACK_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-2 min-w-0 lg:col-span-1">
              <label
                htmlFor="council-upload-default-course"
                className={labelClassName}
              >
                Course
              </label>
              <input
                id="council-upload-default-course"
                name="default-course"
                type="text"
                dir="auto"
                value={defaultCourse}
                onChange={(event) => setDefaultCourse(event.target.value)}
                placeholder="e.g. Calculus"
                autoComplete="off"
                maxLength={120}
                list={courseSuggestionsId}
                className={inputClassName}
              />
            </div>
            <div className="min-w-0">
              <label
                htmlFor="council-upload-default-kind"
                className={labelClassName}
              >
                Kind
              </label>
              <select
                id="council-upload-default-kind"
                name="default-kind"
                value={defaultKind}
                onChange={(event) => setDefaultKind(event.target.value as DocKind)}
                className={inputClassName}
              >
                {KIND_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="order-6 col-span-2 min-w-0 lg:order-none lg:col-span-1">
              <label
                htmlFor="council-upload-default-exam-type"
                className={labelClassName}
              >
                Exam session
              </label>
              <select
                id="council-upload-default-exam-type"
                name="default-exam-type"
                value={defaultExamType}
                onChange={(event) =>
                  setDefaultExamType(event.target.value as ExamType)
                }
                className={inputClassName}
              >
                {EXAM_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="order-5 min-w-0 lg:order-none">
              <label
                htmlFor="council-upload-default-year"
                className={labelClassName}
              >
                Exam year
              </label>
              <input
                id="council-upload-default-year"
                name="default-year"
                type="number"
                inputMode="numeric"
                min={2000}
                max={2100}
                value={defaultYear}
                onChange={(event) => setDefaultYear(event.target.value)}
                placeholder="2024"
                className={inputClassName}
              />
            </div>
          </div>
        </fieldset>
        <datalist id={courseSuggestionsId}>
          {courseNames.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>

        <div className="mt-3 flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <Button
            type="button"
            variant="outline"
            disabled={batchRunning || queue.length === 0}
            className="h-11 min-h-11 w-full px-4 sm:w-auto"
            onClick={applyDefaultsToAll}
          >
            Apply to all
          </Button>
          <p className="text-sm text-muted-foreground">
            Applies the defaults above to files you have not edited
            individually. Course and year only change when set above.
          </p>
        </div>

        <div
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDragEnd={resetDragging}
          onDrop={(event) => {
            void handleDrop(event);
          }}
          className={cn(
            "mt-5 min-w-0 max-w-full rounded-xl border-2 border-dashed p-4 text-center transition-colors sm:p-5",
            dragging
              ? "border-primary bg-primary/10"
              : "border-border bg-background",
            batchRunning ? "opacity-60" : undefined,
          )}
        >
          <input
            ref={fileInputRef}
            id="council-upload-file"
            name="files"
            type="file"
            accept="application/pdf,.pdf"
            multiple
            disabled={batchRunning}
            className="peer sr-only"
            aria-label="PDF files"
            aria-describedby="council-upload-file-help"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              void addFiles(files);
            }}
          />
          <FileText
            className="mx-auto h-4 w-4 text-muted-foreground"
            aria-hidden="true"
          />
          <p className="mt-2 font-medium sm:hidden">Upload PDFs</p>
          <p className="mt-2 hidden font-medium sm:block">
            Drag and drop PDFs here
          </p>
          <p
            id="council-upload-file-help"
            className="mt-1 text-sm text-muted-foreground"
          >
            PDF only, up to 50 MB each, up to 100 files. On desktop, folders are
            searched for PDF files.
          </p>
          <p className="mt-1 text-sm text-muted-foreground sm:hidden">
            Tap the button below to choose files.
          </p>
          <label
            htmlFor="council-upload-file"
            className="mt-4 inline-flex min-h-14 w-full cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-primary px-5 py-3 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-background sm:min-h-11 sm:w-auto sm:py-2 sm:text-sm"
          >
            {queue.length > 0 ? "Choose more PDFs" : "Choose PDFs"}
          </label>
        </div>

        {batchError && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {batchError}
          </p>
        )}

        {uploadSummary && (
          <p
            role="status"
            aria-live="polite"
            className="mt-4 rounded-lg border border-border bg-muted px-4 py-3 text-sm font-medium"
          >
            {uploadSummary}
          </p>
        )}

        {queue.length > 0 && (
          <div className="mt-6 min-w-0 max-w-full">
            <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-base font-medium">Files to upload</h3>
              <p className="text-sm tabular-nums text-muted-foreground">
                {queue.length} {queue.length === 1 ? "file" : "files"} ·{" "}
                {formatFileSize(totalQueueSize)} total
              </p>
            </div>

            <div className="mt-3 min-w-0 space-y-3">
              {queue.map((row, index) => {
                const rowNumber = index + 1;
                const showDuplicate =
                  row.status !== "done" &&
                  row.status !== "uploading" &&
                  (row.serverDuplicate ||
                    hasExistingDuplicate(row, documents) ||
                    hasBatchDuplicate(row, queue, index));
                return (
                  <QueueRow
                    key={row.id}
                    row={row}
                    rowNumber={rowNumber}
                    showDuplicate={showDuplicate}
                    batchRunning={batchRunning}
                    courseSuggestionsId={courseSuggestionsId}
                    onTitleChange={handleTitleChange}
                    onMetaChange={updateRowMeta}
                    onRemove={removeRow}
                    onToggleSkip={toggleSkipped}
                    onRetry={handleRetryRow}
                  />
                );
              })}
            </div>

            <div className="sticky bottom-0 z-20 mt-4 min-w-0 max-w-full rounded-xl border border-border bg-background p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-sm">
              {batchRunning && (
                <UploadProgress
                  className="mb-3"
                  label="Overall upload progress"
                  value={overallProgress}
                  valueText={`${doneCount} of ${activeQueueCount} files uploaded, ${overallProgress}% overall`}
                  caption={
                    <>
                      {doneCount} of {activeQueueCount}{" "}
                      {activeQueueCount === 1 ? "file" : "files"} uploaded ·
                      Uploading… {overallProgress}% overall
                    </>
                  }
                />
              )}
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                <Button
                  type="button"
                  disabled={batchRunning}
                  className="h-11 min-h-11 w-full touch-manipulation px-4 text-base sm:w-auto sm:text-sm"
                  onClick={handleUploadQueue}
                >
                  {batchRunning ? (
                    <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
                  ) : (
                    <Upload aria-hidden="true" />
                  )}
                  {batchRunning ? "Uploading…" : "Upload documents"}
                </Button>
                {batchRunning && (
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 min-h-11 w-full px-4 sm:w-auto"
                    onClick={cancelRemaining}
                  >
                    <X aria-hidden="true" />
                    Cancel remaining files
                  </Button>
                )}
                {failedCount > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={batchRunning}
                    className="h-11 min-h-11 w-full px-4 sm:w-auto"
                    onClick={handleRetryFailed}
                  >
                    <RotateCcw aria-hidden="true" />
                    Retry failed
                  </Button>
                )}
                {finishedCount > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="h-11 min-h-11 w-full px-4 sm:w-auto"
                    onClick={handleClearFinished}
                  >
                    Clear finished
                  </Button>
                )}
              </div>
              {batchRunning && (
                <p aria-live="polite" className="mt-2 text-sm text-muted-foreground">
                  Files already uploading will finish. Files not yet started can
                  be edited, skipped or removed.
                </p>
              )}
              {queuedCount === 0 && !batchRunning && (
                <p aria-live="polite" className="mt-2 text-sm text-muted-foreground">
                  No queued files. Edit a row, unskip a file, or add more PDFs.
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      <section
        aria-labelledby="council-files-list-heading"
        className="w-full max-w-full min-w-0"
      >
        <div className="min-w-0">
          <h2 id="council-files-list-heading" className="text-xl font-medium">
            Uploaded documents
          </h2>
          {uploadedSummaryText && (
            <p className="mt-1 text-sm tabular-nums text-muted-foreground">
              {uploadedSummaryText}
            </p>
          )}
        </div>

        <div className="mt-4 min-w-0 max-w-full space-y-3">
          <div className="min-w-0">
            <label htmlFor="council-files-search" className={labelClassName}>
              Search documents
            </label>
            <div className="relative min-w-0">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                id="council-files-search"
                name="search"
                type="search"
                dir="auto"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Title or course"
                autoComplete="off"
                className={searchInputClassName}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="min-w-0">
              <label
                htmlFor="council-files-filter-semester"
                className={labelClassName}
              >
                Level
              </label>
              <select
                id="council-files-filter-semester"
                name="filter-semester"
                value={filterSemester}
                onChange={(event) => setFilterSemester(event.target.value)}
                className={inputClassName}
              >
                <option value="">All levels</option>
                <LevelSelectOptions currentValue={filterSemester} />
              </select>
            </div>
            <div className="min-w-0">
              <label
                htmlFor="council-files-filter-track"
                className={labelClassName}
              >
                Track
              </label>
              <select
                id="council-files-filter-track"
                name="filter-track"
                value={filterTrack}
                onChange={(event) =>
                  setFilterTrack(event.target.value as "" | Track)
                }
                className={inputClassName}
              >
                <option value="">All tracks</option>
                {TRACK_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label
                htmlFor="council-files-filter-exam-type"
                className={labelClassName}
              >
                Exam session
              </label>
              <select
                id="council-files-filter-exam-type"
                name="filter-exam-type"
                value={filterExamType}
                onChange={(event) =>
                  setFilterExamType(event.target.value as "" | ExamType)
                }
                className={inputClassName}
              >
                <option value="">All sessions</option>
                {EXAM_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <label
                htmlFor="council-files-filter-kind"
                className={labelClassName}
              >
                Kind
              </label>
              <select
                id="council-files-filter-kind"
                name="filter-kind"
                value={filterKind}
                onChange={(event) =>
                  setFilterKind(event.target.value as "" | DocKind)
                }
                className={inputClassName}
              >
                <option value="">All kinds</option>
                {KIND_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {hasActiveFilters && (
            <Button
              type="button"
              variant="outline"
              className="h-11 min-h-11 w-full px-4 sm:w-auto"
              onClick={clearFilters}
            >
              Clear filters
            </Button>
          )}
        </div>

        {loadError && documents.length > 0 && (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
          >
            <p>{loadError}</p>
            <Button
              type="button"
              variant="outline"
              className="mt-3 h-11 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => void loadDocuments()}
            >
              Try again
            </Button>
          </div>
        )}

        {loading && documents.length === 0 ? (
          <div
            aria-busy="true"
            aria-label="Loading documents"
            className="mt-4 space-y-3"
          >
            <span role="status" className="sr-only">
              Loading documents…
            </span>
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-20 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : loadError && documents.length === 0 ? (
          <div
            role="alert"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-sm"
          >
            <p className="font-medium">We couldn’t load documents</p>
            <p className="mt-1 text-muted-foreground">{loadError}</p>
            <Button
              type="button"
              className="mt-3 h-11 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => void loadDocuments()}
            >
              Try again
            </Button>
          </div>
        ) : documents.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No documents found</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {hasActiveFilters
                ? "No documents match your filters."
                : "Upload the first PDF using the form above."}
            </p>
            {hasActiveFilters && (
              <Button
                type="button"
                variant="outline"
                className="mt-4 h-11 min-h-11 w-full px-4 sm:w-auto"
                onClick={clearFilters}
              >
                Clear filters
              </Button>
            )}
          </div>
        ) : (
          <>
            <div className="mt-4 min-w-0 max-w-full space-y-3 md:hidden">
              {documents.map((doc) => (
                <article
                  key={doc.id}
                  className="min-w-0 max-w-full rounded-xl border border-border bg-card p-4"
                >
                  <div className="flex min-w-0 items-start justify-between gap-2">
                    <h3
                      dir="auto"
                      title={doc.title}
                      className="min-w-0 break-words font-medium [overflow-wrap:anywhere]"
                    >
                      {doc.title}
                    </h3>
                    <span
                      className={cn(
                        chipClassName,
                        "max-w-[45%] shrink-0 truncate",
                      )}
                    >
                      {KIND_LABELS[doc.kind]}
                    </span>
                  </div>
                  <p
                    dir="auto"
                    title={levelLabel(doc.semester)}
                    className="mt-1 break-words text-sm text-muted-foreground [overflow-wrap:anywhere]"
                  >
                    {levelShort(doc.semester)} · {TRACK_LABELS[doc.track]} · {doc.course}
                  </p>
                  <dl className="mt-3 grid grid-cols-2 gap-3 text-sm tabular-nums">
                    <div className="min-w-0">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Exam
                      </dt>
                      <dd dir="auto" className="mt-1 break-words">
                        {doc.exam_type ? EXAM_LABELS[doc.exam_type] : "—"}
                        {doc.year ? ` · ${doc.year}` : ""}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Size
                      </dt>
                      <dd className="mt-1">{formatFileSize(doc.file_size)}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Uploaded
                      </dt>
                      <dd className="mt-1">{formatDateOnly(doc.created_at)}</dd>
                    </div>
                  </dl>
                  <Button
                    type="button"
                    variant="destructive"
                    className="mt-4 h-11 min-h-11 w-full touch-manipulation px-3"
                    aria-label={`Delete ${doc.title}`}
                    onClick={() => setDocToDelete(doc)}
                  >
                    <Trash2 aria-hidden="true" />
                    Delete
                  </Button>
                </article>
              ))}
            </div>

            <div className="mt-4 hidden min-w-0 max-w-full overflow-x-auto rounded-xl border border-border bg-card md:block">
              <table className="w-full min-w-[760px] text-start text-sm">
                <caption className="sr-only">Uploaded documents</caption>
                <thead>
                  <tr className="border-b border-border text-xs font-medium text-muted-foreground">
                    <th scope="col" className="px-4 py-3 font-medium">
                      Title
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Course
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Level
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Track
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Kind
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Exam
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Size
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Uploaded
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border tabular-nums">
                  {documents.map((doc) => (
                    <tr key={doc.id} className="hover:bg-muted/50">
                      <td className="max-w-[280px] px-4 py-3 font-medium">
                        <span className="block truncate" title={doc.title}>
                          {doc.title}
                        </span>
                      </td>
                      <td dir="auto" className="max-w-[240px] px-4 py-3 break-words">
                        {doc.course}
                      </td>
                      <td className="px-4 py-3">
                        <span title={levelLabel(doc.semester)}>
                          {levelShort(doc.semester)}
                        </span>
                      </td>
                      <td className="px-4 py-3">{TRACK_LABELS[doc.track]}</td>
                      <td className="px-4 py-3">
                        <span className={chipClassName}>
                          {KIND_LABELS[doc.kind]}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {doc.exam_type ? EXAM_LABELS[doc.exam_type] : "—"}
                        {doc.year ? ` · ${doc.year}` : ""}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {formatFileSize(doc.file_size)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {formatDateOnly(doc.created_at)}
                      </td>
                      <td className="px-4 py-3">
                        <Button
                          type="button"
                          variant="destructive"
                          className="h-11 min-h-11 whitespace-nowrap px-3"
                          aria-label={`Delete ${doc.title}`}
                          onClick={() => setDocToDelete(doc)}
                        >
                          <Trash2 aria-hidden="true" />
                          Delete
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {(hasMore || loadMoreError || displayTotal !== null) && (
              <div className="mt-4 min-w-0 space-y-3">
                {loadMoreError ? (
                  <div
                    role="alert"
                    className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
                  >
                    <p>{loadMoreError}</p>
                    <Button
                      type="button"
                      variant="outline"
                      className="mt-3 h-11 min-h-11 w-full px-4 sm:w-auto"
                      onClick={() => void loadMoreDocuments()}
                    >
                      Try again
                    </Button>
                  </div>
                ) : (
                  hasMore && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={loadingMore || loading}
                      className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                      onClick={() => void loadMoreDocuments()}
                    >
                      {loadingMore && (
                        <Loader2
                          className="motion-safe:animate-spin"
                          aria-hidden="true"
                        />
                      )}
                      {loadingMore
                        ? "Loading more documents…"
                        : "Load more documents"}
                    </Button>
                  )
                )}
                <p aria-live="polite" className="text-sm tabular-nums text-muted-foreground">
                  Showing {documents.length} loaded
                  {displayTotal !== null ? ` of ${displayTotal}` : ""}{" "}
                  documents
                </p>
              </div>
            )}
          </>
        )}
      </section>

      <AlertDialog
        open={docToDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDocToDelete(null);
          }
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-1rem)] w-full max-w-[calc(100vw-2rem)] overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-lg max-sm:inset-x-0 max-sm:left-0 max-sm:top-auto max-sm:bottom-0 max-sm:w-full max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete document?</AlertDialogTitle>
            <AlertDialogDescription
              dir="auto"
              className="break-words text-start [overflow-wrap:anywhere]"
            >
              {docToDelete
                ? `Delete “${docToDelete.title}”? Students will no longer be able to view this document. This cannot be undone.`
                : "This document will be deleted."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <AlertDialogCancel
              disabled={deleting}
              className="min-h-11 w-full sm:w-auto"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              className="min-h-11 w-full sm:w-auto"
              onClick={(event) => {
                event.preventDefault();
                void handleDelete();
              }}
            >
              {deleting && (
                <Loader2
                  className="motion-safe:animate-spin"
                  aria-hidden="true"
                />
              )}
              {deleting ? "Deleting…" : "Delete"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
