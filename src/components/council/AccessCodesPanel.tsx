import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Check, Copy, Download, Loader2, Plus, Shield } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { RegenerateCodeButton } from "./AccessIssueButtons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  createAccessCode,
  createAccessCodesBatch,
  listAccessCodes,
  setAccessCodeActive,
} from "@/services/portalApi";
import type {
  AccessCodeRow,
  BatchCodeInput,
  CreatedAccessCode,
} from "@/types/portal";
import { cn } from "@/lib/utils";

const INITIAL_VISIBLE_CODES = 50;
const MAX_BATCH_CODES = 300;
const MAX_PASTE_CHARS = 60000;
const MAX_STUDENT_NAME_CHARS = 80;
const MAX_EMAIL_CHARS = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const inputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const textareaClassName =
  "min-h-40 w-full min-w-0 resize-y rounded-lg border border-input bg-background px-3 py-3 text-base leading-6 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const labelClassName = "mb-2 block text-sm font-medium text-foreground";

type CreationTab = "one" | "many" | "group";

const CREATION_TABS: { key: CreationTab; label: string }[] = [
  { key: "one", label: "One student" },
  { key: "many", label: "Many students (paste list)" },
  { key: "group", label: "Group code (shared)" },
];

interface BatchResult {
  created: CreatedAccessCode[];
  failed: { email: string; error: string }[];
}

interface ParsedBatchRow {
  lineNumber: number;
  name: string;
  email: string;
}

interface BatchParseError {
  lineNumber: number;
  message: string;
}

interface BatchParseResult {
  errors: BatchParseError[];
  rows: ParsedBatchRow[];
}

function safeDisplayText(value: string): string {
  const cleaned = value
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 500).join("");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = safeDisplayText(error.message);
    if (message) {
      return message;
    }
  }
  return "Something went wrong. Please try again.";
}

function collapseSpaces(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function isValidEmail(value: string): boolean {
  if (
    !value ||
    value.length > MAX_EMAIL_CHARS ||
    /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u206F]/.test(value) ||
    !EMAIL_PATTERN.test(value)
  ) {
    return false;
  }
  const localPart = value.split("@")[0] ?? "";
  return localPart.length >= 1 && localPart.length <= 64;
}

function todayLocalIso(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function expiryToIso(value: string): {
  expiresAt?: string;
  error?: string;
} {
  if (!value) {
    return {};
  }
  const expiryDate = new Date(`${value}T23:59:59`);
  if (Number.isNaN(expiryDate.getTime())) {
    return { error: "Enter a valid expiry date." };
  }
  if (expiryDate.getTime() <= Date.now()) {
    return { error: "The expiry date must be in the future." };
  }
  return { expiresAt: expiryDate.toISOString() };
}

function formatDateOnly(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
    date,
  );
}

function isExpired(row: AccessCodeRow): boolean {
  return (
    row.expires_at !== null && new Date(row.expires_at).getTime() < Date.now()
  );
}

function isGroupCode(row: AccessCodeRow): boolean {
  return row.max_students === null;
}

function studentsUsed(row: AccessCodeRow): number {
  return Number.isFinite(row.students_used)
    ? Math.max(0, Math.trunc(row.students_used))
    : 0;
}

function studentsUsageLabel(row: AccessCodeRow): string {
  const used = studentsUsed(row);
  if (row.max_students === null) {
    return `${used} ${used === 1 ? "student" : "students"}`;
  }
  const max = Math.max(0, Math.trunc(row.max_students));
  return `${used} / ${max}${used >= max ? " · Full" : ""}`;
}

function statusBadge(row: AccessCodeRow) {
  if (isExpired(row)) {
    return (
      <span className="inline-flex items-center whitespace-nowrap rounded-full border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs font-medium text-foreground">
        Expired
      </span>
    );
  }
  if (row.active) {
    return (
      <span className="inline-flex items-center whitespace-nowrap rounded-full border border-secondary/40 bg-secondary/10 px-2 py-1 text-xs font-medium text-foreground">
        Active
      </span>
    );
  }
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-border bg-muted px-2 py-1 text-xs font-medium text-foreground">
      Inactive
    </span>
  );
}

function typeBadge(row: AccessCodeRow) {
  if (isGroupCode(row)) {
    return (
      <span className="inline-flex items-center whitespace-nowrap rounded-full border border-border bg-muted px-2 py-1 text-xs font-medium text-foreground">
        Group code (shared)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-secondary/40 bg-secondary/10 px-2 py-1 text-xs font-medium text-foreground">
      Personal
    </span>
  );
}

function parseBatchPaste(text: string): BatchParseResult {
  const rows: ParsedBatchRow[] = [];
  const errors: BatchParseError[] = [];
  const firstLineByEmail = new Map<string, number>();
  const lines = text.split(/\r\n|\r|\n/);

  lines.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const line = rawLine.trim();
    if (!line) {
      return;
    }

    const separator = Math.max(
      line.lastIndexOf("\t"),
      line.lastIndexOf(";"),
      line.lastIndexOf(","),
    );
    if (separator < 0) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: enter “Name, email” (comma, tab or semicolon).`,
      });
      return;
    }

    const name = collapseSpaces(line.slice(0, separator));
    const email = normalizeEmail(line.slice(separator + 1));

    if (!name) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: enter a student name before the separator.`,
      });
      return;
    }
    if (name.length < 2) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: the name must be at least 2 characters.`,
      });
      return;
    }
    if (name.length > MAX_STUDENT_NAME_CHARS) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: the name must be ${MAX_STUDENT_NAME_CHARS} characters or fewer.`,
      });
      return;
    }
    if (!email) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: enter an email address after the separator.`,
      });
      return;
    }
    if (!isValidEmail(email)) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: the email address is not a valid email address.`,
      });
      return;
    }

    const firstLine = firstLineByEmail.get(email);
    if (firstLine !== undefined) {
      errors.push({
        lineNumber,
        message: `Line ${lineNumber}: the same email already appeared on line ${firstLine}.`,
      });
      return;
    }

    firstLineByEmail.set(email, lineNumber);
    rows.push({ lineNumber, name, email });
  });

  return { errors, rows };
}

function csvEscape(value: string): string {
  return /[",\r\n]/.test(value)
    ? `"${value.replace(/"/g, '""')}"`
    : value;
}

function csvCell(value: string): string {
  const withoutControls = value
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g, "");
  const leftTrimmed = withoutControls.replace(/^\s+/, "");
  const first = leftTrimmed.charAt(0);
  const safeValue =
    first === "=" ||
    first === "+" ||
    first === "-" ||
    first === "@" ||
    first === "|"
      ? `'${leftTrimmed}`
      : withoutControls;
  return csvEscape(safeValue);
}

function buildBatchCsv(created: CreatedAccessCode[]): string {
  const lines = created.map((entry) =>
    [entry.label, entry.email ?? "", entry.code].map(csvCell).join(","),
  );
  return ["name,email,code", ...lines].join("\r\n") + "\r\n";
}

function buildBatchCopyText(created: CreatedAccessCode[]): string {
  return created
    .map(
      (entry) =>
        `${safeDisplayText(entry.label)}, ${safeDisplayText(entry.email ?? "")}, ${safeDisplayText(entry.code)}`,
    )
    .join("\n");
}

function downloadCreatedCodesCsv(created: CreatedAccessCode[]): void {
  const blob = new Blob([buildBatchCsv(created)], {
    type: "text/csv;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "student-access-codes.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function AccessCodesPanel() {
  const [codes, setCodes] = useState<AccessCodeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<CreationTab>("one");
  const tabButtonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const loadRequestRef = useRef(0);
  const oneCreatingRef = useRef(false);
  const manyCreatingRef = useRef(false);
  const groupCreatingRef = useRef(false);
  const toggleBusyRef = useRef(false);

  const [oneName, setOneName] = useState("");
  const [oneEmail, setOneEmail] = useState("");
  const [oneExpiry, setOneExpiry] = useState("");
  const [oneCreating, setOneCreating] = useState(false);
  const [oneError, setOneError] = useState<string | null>(null);

  const [manyText, setManyText] = useState("");
  const [manyExpiry, setManyExpiry] = useState("");
  const [manyCreating, setManyCreating] = useState(false);
  const [manyError, setManyError] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);
  const [copiedBatchId, setCopiedBatchId] = useState<string | null>(null);
  const [copiedBatchAll, setCopiedBatchAll] = useState(false);

  const [groupLabel, setGroupLabel] = useState("");
  const [customCode, setCustomCode] = useState("");
  const [groupExpiry, setGroupExpiry] = useState("");
  const [groupCreating, setGroupCreating] = useState(false);
  const [groupError, setGroupError] = useState<string | null>(null);

  const [busyCodeId, setBusyCodeId] = useState<string | null>(null);
  const [visibleCodeCount, setVisibleCodeCount] = useState(
    INITIAL_VISIBLE_CODES,
  );
  const [revealed, setRevealed] = useState<CreatedAccessCode | null>(null);
  const [copied, setCopied] = useState(false);

  const loadCodes = useCallback(async () => {
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await listAccessCodes();
      if (loadRequestRef.current !== requestId) {
        return;
      }
      setCodes(data);
    } catch (error) {
      if (loadRequestRef.current !== requestId) {
        return;
      }
      setLoadError(errorMessage(error));
    } finally {
      if (loadRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadCodes();
  }, [loadCodes]);

  const parsedBatch = useMemo(() => parseBatchPaste(manyText), [manyText]);
  const batchRows = parsedBatch.rows;
  const batchErrors = parsedBatch.errors;
  const canCreateBatch =
    !manyCreating &&
    batchRows.length > 0 &&
    batchErrors.length === 0 &&
    batchRows.length <= MAX_BATCH_CODES;

  const usableCount = codes.filter(
    (row) => row.active && !isExpired(row),
  ).length;

  const visibleCodes = codes.slice(0, visibleCodeCount);
  const remainingCodes = codes.length - visibleCodes.length;
  const today = todayLocalIso();

  function focusTab(index: number) {
    const count = CREATION_TABS.length;
    const nextIndex = ((index % count) + count) % count;
    const tab = CREATION_TABS[nextIndex];
    if (!tab) {
      return;
    }
    setActiveTab(tab.key);
    tabButtonsRef.current[nextIndex]?.focus();
  }

  function handleTabKeyDown(
    index: number,
    event: KeyboardEvent<HTMLButtonElement>,
  ) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = index + 1;
    } else if (event.key === "ArrowLeft") {
      nextIndex = index - 1;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = CREATION_TABS.length - 1;
    }
    if (nextIndex === null) {
      return;
    }
    event.preventDefault();
    focusTab(nextIndex);
  }

  function closeRevealedDialog() {
    setRevealed(null);
    setCopied(false);
  }

  async function handleCopy() {
    if (!revealed) {
      return;
    }
    try {
      await navigator.clipboard.writeText(revealed.code);
      setCopied(true);
      toast.success("Access code copied.");
    } catch {
      toast.error("Copying failed. Select the code and copy it manually.");
    }
  }

  async function handleCreateOne() {
    if (oneCreatingRef.current) {
      return;
    }
    setOneError(null);

    const name = collapseSpaces(oneName);
    if (name.length < 2) {
      setOneError("Enter the student’s full name (at least 2 characters).");
      return;
    }
    if (name.length > MAX_STUDENT_NAME_CHARS) {
      setOneError(
        `The student’s name must be ${MAX_STUDENT_NAME_CHARS} characters or fewer.`,
      );
      return;
    }

    const email = normalizeEmail(oneEmail);
    if (!isValidEmail(email)) {
      setOneError("Enter a valid student email address.");
      return;
    }

    const expiry = expiryToIso(oneExpiry);
    if (expiry.error) {
      setOneError(expiry.error);
      return;
    }

    oneCreatingRef.current = true;
    setOneCreating(true);
    try {
      const result = await createAccessCode({
        label: name,
        email,
        max_students: 1,
        ...(expiry.expiresAt ? { expires_at: expiry.expiresAt } : {}),
      });
      setRevealed(result);
      setCopied(false);
      setOneName("");
      setOneEmail("");
      setOneExpiry("");
      void loadCodes();
    } catch (error) {
      const message = errorMessage(error);
      setOneError(message);
      toast.error(message);
    } finally {
      oneCreatingRef.current = false;
      setOneCreating(false);
    }
  }

  async function handleCreateBatch() {
    if (manyCreatingRef.current) {
      return;
    }
    setManyError(null);

    if (batchErrors.length > 0) {
      setManyError("Fix the lines marked above, then create the codes.");
      return;
    }
    if (batchRows.length === 0) {
      setManyError("Paste at least one student as “Name, email”.");
      return;
    }
    if (batchRows.length > MAX_BATCH_CODES) {
      setManyError(
        `Paste at most ${MAX_BATCH_CODES} students at a time (${batchRows.length} valid rows found).`,
      );
      return;
    }

    const expiry = expiryToIso(manyExpiry);
    if (expiry.error) {
      setManyError(expiry.error);
      return;
    }

    const items: BatchCodeInput[] = batchRows.map((row) => ({
      name: row.name,
      email: row.email,
    }));

    manyCreatingRef.current = true;
    setManyCreating(true);
    try {
      const result = expiry.expiresAt
        ? await createAccessCodesBatch(items, expiry.expiresAt)
        : await createAccessCodesBatch(items);
      setBatchResult(result);
      setCopiedBatchId(null);
      setCopiedBatchAll(false);
      setManyText("");
      setManyExpiry("");
      void loadCodes();

      if (result.created.length > 0) {
        toast.success(
          `${result.created.length} ${
            result.created.length === 1 ? "code" : "codes"
          } created. Copy or download them now — they are shown only once.`,
        );
      }
      if (result.failed.length > 0) {
        toast.error(
          `${result.failed.length} ${
            result.failed.length === 1 ? "code was" : "codes were"
          } not created. See the details below.`,
        );
      }
      if (result.created.length === 0 && result.failed.length === 0) {
        toast.error("No access codes were created. Please try again.");
      }
    } catch (error) {
      const message = errorMessage(error);
      setManyError(message);
      toast.error(message);
    } finally {
      manyCreatingRef.current = false;
      setManyCreating(false);
    }
  }

  async function handleCreateGroup() {
    if (groupCreatingRef.current) {
      return;
    }
    setGroupError(null);

    const labelText = collapseSpaces(groupLabel);
    if (labelText.length < 2) {
      setGroupError("Enter a label of at least 2 characters.");
      return;
    }
    if (labelText.length > 120) {
      setGroupError("The label must be 120 characters or fewer.");
      return;
    }

    const trimmedCode = customCode.trim();
    if (trimmedCode && /\s/.test(trimmedCode)) {
      setGroupError("Codes can’t contain spaces — use hyphens instead.");
      return;
    }
    if (trimmedCode.length > 0 && trimmedCode.length < 4) {
      setGroupError("A custom code must be at least 4 characters.");
      return;
    }
    if (trimmedCode.length > 128) {
      setGroupError("A custom code must be 128 characters or fewer.");
      return;
    }

    const expiry = expiryToIso(groupExpiry);
    if (expiry.error) {
      setGroupError(expiry.error);
      return;
    }

    groupCreatingRef.current = true;
    setGroupCreating(true);
    try {
      const result = await createAccessCode({
        label: labelText,
        max_students: null,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        ...(expiry.expiresAt ? { expires_at: expiry.expiresAt } : {}),
      });
      setRevealed(result);
      setCopied(false);
      setGroupLabel("");
      setCustomCode("");
      setGroupExpiry("");
      void loadCodes();
    } catch (error) {
      const message = errorMessage(error);
      setGroupError(message);
      toast.error(message);
    } finally {
      groupCreatingRef.current = false;
      setGroupCreating(false);
    }
  }

  async function handleCopyBatchRow(created: CreatedAccessCode) {
    try {
      await navigator.clipboard.writeText(created.code);
      setCopiedBatchId(created.id);
      setCopiedBatchAll(false);
      toast.success("Access code copied.");
    } catch {
      toast.error("Copying failed. Select the code and copy it manually.");
    }
  }

  async function handleCopyAllBatch() {
    if (!batchResult || batchResult.created.length === 0) {
      return;
    }
    try {
      await navigator.clipboard.writeText(
        buildBatchCopyText(batchResult.created),
      );
      setCopiedBatchAll(true);
      setCopiedBatchId(null);
      toast.success(
        `${batchResult.created.length} codes copied. Keep them safe.`,
      );
    } catch {
      toast.error("Copying failed. Use Download CSV instead.");
    }
  }

  function handleDownloadBatchCsv() {
    if (!batchResult || batchResult.created.length === 0) {
      return;
    }
    try {
      downloadCreatedCodesCsv(batchResult.created);
      toast.success(
        "CSV downloaded. Keep it safe — it contains plain access codes.",
      );
    } catch {
      toast.error("Could not create the CSV download. Please try again.");
    }
  }

  function handleClearBatchResult() {
    setBatchResult(null);
    setCopiedBatchId(null);
    setCopiedBatchAll(false);
  }

  async function handleToggle(row: AccessCodeRow) {
    if (toggleBusyRef.current) {
      return;
    }
    const nextActive = !row.active;
    toggleBusyRef.current = true;
    setBusyCodeId(row.id);
    try {
      await setAccessCodeActive(row.id, nextActive);
      setCodes((previous) =>
        previous.map((entry) =>
          entry.id === row.id ? { ...entry, active: nextActive } : entry,
        ),
      );
      toast.success(
        nextActive
          ? `“${safeDisplayText(row.label)}” activated.`
          : `“${safeDisplayText(row.label)}” deactivated.`,
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      toggleBusyRef.current = false;
      setBusyCodeId(null);
    }
  }

  return (
    <div className="w-full max-w-full min-w-0 space-y-8">
      <section
        aria-labelledby="council-access-create-heading"
        className="w-full max-w-full min-w-0 rounded-xl border border-border bg-card p-4 sm:p-6"
      >
        <h2
          id="council-access-create-heading"
          className="text-xl font-semibold"
        >
          Create access codes
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Create a personal code for each paying student. Codes are stored
          hashed, so a plain code is shown only once when it is created.
        </p>

        <div
          role="tablist"
          aria-label="Access code type"
          className="h-scroll-x mt-5 flex min-w-0 max-w-full gap-2 pb-1"
        >
          {CREATION_TABS.map((tab, index) => {
            const active = tab.key === activeTab;
            return (
              <button
                key={tab.key}
                ref={(element) => {
                  tabButtonsRef.current[index] = element;
                }}
                type="button"
                role="tab"
                id={`council-access-tab-${tab.key}`}
                aria-selected={active}
                aria-controls={`council-access-panel-${tab.key}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveTab(tab.key)}
                onKeyDown={(event) => handleTabKeyDown(index, event)}
                className={cn(
                  "inline-flex min-h-11 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border px-4 text-sm font-medium touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                  active
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-background text-foreground hover:bg-muted",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {activeTab === "one" && (
          <form
            role="tabpanel"
            id="council-access-panel-one"
            aria-labelledby="council-access-tab-one"
            className="mt-5 min-w-0"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateOne();
            }}
          >
            <fieldset disabled={oneCreating} className="min-w-0">
              <legend className="sr-only">Create a personal access code</legend>
              <div className="min-w-0 space-y-4">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label
                      htmlFor="council-access-one-name"
                      className={labelClassName}
                    >
                      Full name
                    </label>
                    <input
                      id="council-access-one-name"
                      name="full_name"
                      type="text"
                      value={oneName}
                      onChange={(event) => setOneName(event.target.value)}
                      placeholder="e.g. Amina Alaoui"
                      autoComplete="off"
                      maxLength={MAX_STUDENT_NAME_CHARS}
                      className={inputClassName}
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor="council-access-one-email"
                      className={labelClassName}
                    >
                      Student email
                    </label>
                    <input
                      id="council-access-one-email"
                      name="email"
                      type="email"
                      inputMode="email"
                      value={oneEmail}
                      onChange={(event) => setOneEmail(event.target.value)}
                      placeholder="e.g. amina@example.com"
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      maxLength={MAX_EMAIL_CHARS}
                      aria-describedby="council-access-one-email-hint"
                      className={inputClassName}
                    />
                    <p
                      id="council-access-one-email-hint"
                      className="mt-2 text-sm text-muted-foreground"
                    >
                      This code can only be used with this email address.
                    </p>
                  </div>
                </div>

                <div className="min-w-0 sm:max-w-xs">
                  <label
                    htmlFor="council-access-one-expiry"
                    className={labelClassName}
                  >
                    Expiry date (optional)
                  </label>
                  <input
                    id="council-access-one-expiry"
                    name="expires_at"
                    type="date"
                    min={today}
                    value={oneExpiry}
                    onChange={(event) => setOneExpiry(event.target.value)}
                    className={inputClassName}
                  />
                </div>

                {oneError && (
                  <p
                    role="alert"
                    aria-live="polite"
                    className="text-sm text-destructive"
                  >
                    {oneError}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={oneCreating}
                  className="h-11 min-h-11 w-full touch-manipulation px-4 text-base sm:w-auto sm:text-sm"
                >
                  {oneCreating ? (
                    <Loader2
                      className="motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus aria-hidden="true" />
                  )}
                  {oneCreating ? "Creating…" : "Create code"}
                </Button>
              </div>
            </fieldset>
          </form>
        )}

        {activeTab === "many" && (
          <form
            role="tabpanel"
            id="council-access-panel-many"
            aria-labelledby="council-access-tab-many"
            className="mt-5 min-w-0"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateBatch();
            }}
          >
            <fieldset disabled={manyCreating} className="min-w-0">
              <legend className="sr-only">Create access codes for many students</legend>
              <div className="min-w-0 space-y-4">
                <div className="min-w-0">
                  <label
                    htmlFor="council-access-many-paste"
                    className={labelClassName}
                  >
                    Name, email — one student per line
                  </label>
                  <textarea
                    id="council-access-many-paste"
                    name="students"
                    value={manyText}
                    onChange={(event) => {
                      setManyText(event.target.value);
                      setManyError(null);
                    }}
                    placeholder={
                      "Amina Alaoui, amina@example.com\nYassine Bennani; yassine@example.com"
                    }
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    maxLength={MAX_PASTE_CHARS}
                    rows={8}
                    aria-describedby="council-access-many-hint"
                    className={textareaClassName}
                  />
                  <p
                    id="council-access-many-hint"
                    className="mt-2 text-sm text-muted-foreground"
                  >
                    Separate the name and email with a comma, a tab or a
                    semicolon. At most {MAX_BATCH_CODES} students at a time.
                  </p>
                </div>

                <div className="min-w-0 sm:max-w-xs">
                  <label
                    htmlFor="council-access-many-expiry"
                    className={labelClassName}
                  >
                    Expiry date (optional)
                  </label>
                  <input
                    id="council-access-many-expiry"
                    name="expires_at"
                    type="date"
                    min={today}
                    value={manyExpiry}
                    onChange={(event) => setManyExpiry(event.target.value)}
                    className={inputClassName}
                  />
                </div>

                <p
                  role="status"
                  aria-live="polite"
                  className="text-sm text-muted-foreground"
                >
                  {batchRows.length === 0 && batchErrors.length === 0
                    ? "Paste at least one student to preview the codes here."
                    : `${batchRows.length} valid ${
                        batchRows.length === 1 ? "student" : "students"
                      } · ${batchErrors.length} line${
                        batchErrors.length === 1 ? "" : "s"
                      } to fix`}
                  {batchRows.length > MAX_BATCH_CODES &&
                    ` · at most ${MAX_BATCH_CODES} per batch`}
                </p>

                {batchErrors.length > 0 && (
                  <div className="min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-3">
                    <p className="text-sm font-medium text-foreground">
                      Fix these lines
                    </p>
                    <ul className="mt-2 min-w-0 space-y-1 text-sm text-foreground">
                      {batchErrors.slice(0, 20).map((entry) => (
                        <li
                          key={entry.lineNumber}
                          className="min-w-0 break-words [overflow-wrap:anywhere]"
                        >
                          {safeDisplayText(entry.message)}
                        </li>
                      ))}
                    </ul>
                    {batchErrors.length > 20 && (
                      <p className="mt-2 text-sm text-muted-foreground">
                        +{batchErrors.length - 20} more lines need fixing.
                      </p>
                    )}
                  </div>
                )}

                {batchRows.length > 0 && (
                  <div className="min-w-0 overflow-hidden rounded-xl border border-border bg-background">
                    <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
                      <p className="text-sm font-medium text-foreground">
                        Preview
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {batchRows.length} ready
                      </p>
                    </div>
                    <div className="max-h-72 overflow-y-auto">
                      <ul className="divide-y divide-border">
                        {batchRows.map((row, index) => (
                          <li
                            key={`${row.lineNumber}-${row.email}`}
                            className="flex min-w-0 flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                          >
                            <span
                              dir="auto"
                              className="min-w-0 break-words font-medium text-foreground [overflow-wrap:anywhere]"
                            >
                              {index + 1}. {safeDisplayText(row.name)}
                            </span>
                            <span
                              dir="ltr"
                              className="min-w-0 break-all font-mono text-sm text-muted-foreground [overflow-wrap:anywhere]"
                            >
                              {safeDisplayText(row.email)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}

                {manyError && (
                  <p
                    role="alert"
                    aria-live="polite"
                    className="text-sm text-destructive"
                  >
                    {manyError}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={!canCreateBatch}
                  className="h-11 min-h-11 w-full touch-manipulation px-4 text-base sm:w-auto sm:text-sm"
                >
                  {manyCreating ? (
                    <Loader2
                      className="motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus aria-hidden="true" />
                  )}
                  {manyCreating
                    ? "Creating…"
                    : `Create ${batchRows.length} ${
                        batchRows.length === 1 ? "code" : "codes"
                      }`}
                </Button>
                {batchErrors.length > 0 && (
                  <p className="text-sm text-muted-foreground">
                    Fix the lines above to enable creation.
                  </p>
                )}
              </div>
            </fieldset>
          </form>
        )}

        {activeTab === "many" && batchResult && (
          <section
            aria-labelledby="council-access-batch-result-heading"
            className="mt-6 min-w-0 rounded-xl border border-border bg-background p-4"
          >
            <h3
              id="council-access-batch-result-heading"
              className="text-base font-semibold"
            >
              Created codes
            </h3>
            <div
              role="alert"
              aria-live="polite"
              className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground"
            >
              <p className="font-medium">
                These codes are shown only once and cannot be retrieved again.
              </p>
              <p className="mt-1 text-muted-foreground">
                Copy them or download the CSV now, and keep the file safe.
              </p>
            </div>
            <p className="mt-3 text-sm text-muted-foreground" role="status">
              {batchResult.created.length} created
              {batchResult.failed.length > 0
                ? ` · ${batchResult.failed.length} not created`
                : ""}
            </p>

            {batchResult.failed.length > 0 && (
              <div className="mt-3 min-w-0 rounded-lg border border-destructive/40 bg-destructive/10 p-3">
                <p className="text-sm font-medium text-foreground">
                  Not created
                </p>
                <ul className="mt-2 min-w-0 space-y-1 text-sm text-foreground">
                  {batchResult.failed.map((entry, index) => (
                    <li
                      key={`${entry.email}-${index}`}
                      className="min-w-0 break-words [overflow-wrap:anywhere]"
                    >
                      <span dir="ltr">
                        {safeDisplayText(entry.email) || "Unknown email"}
                      </span>
                      {" — "}
                      {safeDisplayText(entry.error)}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {batchResult.created.length > 0 && (
              <>
                <div className="mt-4 flex min-w-0 flex-col gap-2 sm:flex-row">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleCopyAllBatch()}
                    className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                  >
                    {copiedBatchAll ? (
                      <Check aria-hidden="true" />
                    ) : (
                      <Copy aria-hidden="true" />
                    )}
                    {copiedBatchAll ? "Copied all" : "Copy all"}
                  </Button>
                  <Button
                    type="button"
                    onClick={handleDownloadBatchCsv}
                    className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                  >
                    <Download aria-hidden="true" />
                    Download CSV
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleClearBatchResult}
                    className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                  >
                    Done — hide codes
                  </Button>
                </div>
                <p aria-live="polite" className="mt-2 text-sm text-muted-foreground">
                  {copiedBatchAll
                    ? "All codes copied."
                    : "The CSV contains only name, email and code."}
                </p>

                <div className="mt-4 w-full max-w-full min-w-0 space-y-3 md:hidden">
                  {batchResult.created.map((created) => {
                    const rowCopied = copiedBatchId === created.id;
                    const displayLabel = safeDisplayText(created.label);
                    const displayEmail = safeDisplayText(created.email ?? "");
                    return (
                      <article
                        key={created.id}
                        className="min-w-0 rounded-xl border border-border bg-card p-4"
                      >
                        <p
                          dir="auto"
                          className="min-w-0 break-words font-medium text-foreground [overflow-wrap:anywhere]"
                        >
                          {displayLabel}
                        </p>
                        <p
                          dir="ltr"
                          className="mt-1 min-w-0 break-all text-sm text-muted-foreground [overflow-wrap:anywhere]"
                        >
                          {displayEmail}
                        </p>
                        <code
                          dir="ltr"
                          lang="en"
                          className="mt-3 block min-w-0 select-text break-all rounded-lg border border-border bg-background px-3 py-2 font-mono text-base font-semibold tracking-wide text-foreground [overflow-wrap:anywhere]"
                        >
                          {created.code}
                        </code>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => void handleCopyBatchRow(created)}
                          className="mt-3 h-11 min-h-11 w-full touch-manipulation px-3"
                          aria-label={`Copy access code for ${displayLabel}`}
                        >
                          {rowCopied ? (
                            <Check aria-hidden="true" />
                          ) : (
                            <Copy aria-hidden="true" />
                          )}
                          {rowCopied ? "Copied" : "Copy code"}
                        </Button>
                      </article>
                    );
                  })}
                </div>

                <div className="mt-4 hidden w-full max-w-full min-w-0 overflow-x-auto rounded-xl border border-border bg-card md:block">
                  <table className="w-full min-w-[640px] text-left text-sm">
                    <caption className="sr-only">
                      Created student access codes
                    </caption>
                    <thead>
                      <tr className="border-b border-border text-xs text-muted-foreground">
                        <th scope="col" className="px-4 py-3 font-medium">
                          Student
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Email
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Code
                        </th>
                        <th scope="col" className="px-4 py-3 font-medium">
                          Copy
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {batchResult.created.map((created) => {
                        const rowCopied = copiedBatchId === created.id;
                        const displayLabel = safeDisplayText(created.label);
                        const displayEmail = safeDisplayText(created.email ?? "");
                        return (
                          <tr key={created.id} className="hover:bg-muted/50">
                            <td className="max-w-[220px] px-4 py-3 font-medium">
                              <span
                                dir="auto"
                                className="block break-words [overflow-wrap:anywhere]"
                              >
                                {displayLabel}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              <span
                                dir="ltr"
                                className="block max-w-[220px] break-all [overflow-wrap:anywhere]"
                              >
                                {displayEmail}
                              </span>
                            </td>
                            <td className="px-4 py-3">
                              <code
                                dir="ltr"
                                lang="en"
                                className="block select-text break-all font-mono text-sm font-semibold tracking-wide text-foreground [overflow-wrap:anywhere]"
                              >
                                {created.code}
                              </code>
                            </td>
                            <td className="px-4 py-3">
                              <Button
                                type="button"
                                variant="outline"
                                onClick={() =>
                                  void handleCopyBatchRow(created)
                                }
                                className="h-11 min-h-11 whitespace-nowrap touch-manipulation px-3"
                                aria-label={`Copy access code for ${displayLabel}`}
                              >
                                {rowCopied ? (
                                  <Check aria-hidden="true" />
                                ) : (
                                  <Copy aria-hidden="true" />
                                )}
                                {rowCopied ? "Copied" : "Copy"}
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {activeTab === "group" && (
          <form
            role="tabpanel"
            id="council-access-panel-group"
            aria-labelledby="council-access-tab-group"
            className="mt-5 min-w-0"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateGroup();
            }}
          >
            <fieldset disabled={groupCreating} className="min-w-0">
              <legend className="sr-only">Create a group access code</legend>
              <div className="min-w-0 space-y-4">
                <p className="text-sm leading-6 text-muted-foreground">
                  A group code can be shared by many students. Personal codes
                  are safer — use “One student” or “Many students” when you
                  know who paid.
                </p>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label
                      htmlFor="council-access-group-label"
                      className={labelClassName}
                    >
                      Label
                    </label>
                    <input
                      id="council-access-group-label"
                      name="label"
                      type="text"
                      value={groupLabel}
                      onChange={(event) => setGroupLabel(event.target.value)}
                      placeholder="e.g. LS1 Spring intake"
                      autoComplete="off"
                      maxLength={120}
                      className={inputClassName}
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor="council-access-group-code"
                      className={labelClassName}
                    >
                      Custom code (optional)
                    </label>
                    <input
                      id="council-access-group-code"
                      name="code"
                      type="text"
                      value={customCode}
                      onChange={(event) => setCustomCode(event.target.value)}
                      placeholder="Leave blank to generate one"
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      maxLength={128}
                      aria-describedby="council-access-group-code-hint"
                      className={inputClassName}
                    />
                    <p
                      id="council-access-group-code-hint"
                      className="mt-2 text-sm text-muted-foreground"
                    >
                      Example format: KITE-4821-MOSS. Codes are case-sensitive
                      — students must type it exactly as shown.
                    </p>
                  </div>
                </div>

                <div className="min-w-0 sm:max-w-xs">
                  <label
                    htmlFor="council-access-group-expiry"
                    className={labelClassName}
                  >
                    Expiry date (optional)
                  </label>
                  <input
                    id="council-access-group-expiry"
                    name="expires_at"
                    type="date"
                    min={today}
                    value={groupExpiry}
                    onChange={(event) => setGroupExpiry(event.target.value)}
                    className={inputClassName}
                  />
                </div>

                {groupError && (
                  <p
                    role="alert"
                    aria-live="polite"
                    className="text-sm text-destructive"
                  >
                    {groupError}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={groupCreating}
                  className="h-11 min-h-11 w-full touch-manipulation px-4 text-base sm:w-auto sm:text-sm"
                >
                  {groupCreating ? (
                    <Loader2
                      className="motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Plus aria-hidden="true" />
                  )}
                  {groupCreating ? "Creating…" : "Create code"}
                </Button>
              </div>
            </fieldset>
          </form>
        )}
      </section>

      <section
        aria-labelledby="council-access-list-heading"
        className="w-full max-w-full min-w-0"
      >
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
          <div className="min-w-0">
            <h2
              id="council-access-list-heading"
              className="text-xl font-semibold"
            >
              Access codes
            </h2>
            {!loading && (
              <p className="mt-1 text-sm text-muted-foreground">
                {usableCount} usable · {codes.length}{" "}
                {codes.length === 1 ? "code" : "codes"} total
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={loading}
            className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
            onClick={() => void loadCodes()}
          >
            {loading && (
              <Loader2
                className="motion-safe:animate-spin"
                aria-hidden="true"
              />
            )}
            Refresh
          </Button>
        </div>

        {loadError && codes.length > 0 && (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
          >
            <p>{loadError}</p>
          </div>
        )}

        {loading ? (
          <div
            aria-busy="true"
            aria-label="Loading access codes"
            className="mt-4 space-y-3"
          >
            <span role="status" className="sr-only">
              Loading access codes…
            </span>
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-20 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : loadError && codes.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-sm"
          >
            <p className="font-medium">We couldn’t load access codes</p>
            <p className="mt-1 text-muted-foreground">{loadError}</p>
            <Button
              type="button"
              className="mt-3 h-11 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => void loadCodes()}
            >
              Try again
            </Button>
          </div>
        ) : codes.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No access codes yet</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Create the first code using the form above — a personal code for
              one student, codes for many students, or a group code.
            </p>
          </div>
        ) : (
          <>
            <div className="mt-4 w-full max-w-full min-w-0 space-y-3 md:hidden">
              {visibleCodes.map((row) => {
                const busy = busyCodeId === row.id;
                const displayLabel = safeDisplayText(row.label);
                const displayEmail = row.bound_email
                  ? safeDisplayText(row.bound_email)
                  : null;
                return (
                  <article
                    key={row.id}
                    className="min-w-0 rounded-xl border border-border bg-card p-4"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <h3
                        dir="auto"
                        title={displayLabel}
                        className="min-w-0 max-w-full break-words font-medium [overflow-wrap:anywhere]"
                      >
                        {displayLabel}
                      </h3>
                      <span className="shrink-0">{statusBadge(row)}</span>
                    </div>
                    <div className="mt-2">{typeBadge(row)}</div>
                    <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Students
                        </dt>
                        <dd className="mt-1 break-words [overflow-wrap:anywhere]">
                          {studentsUsageLabel(row)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Expires
                        </dt>
                        <dd className="mt-1 break-words [overflow-wrap:anywhere]">
                          {row.expires_at
                            ? formatDateOnly(row.expires_at)
                            : "No expiry"}
                        </dd>
                      </div>
                      <div className="col-span-2 min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Bound email
                        </dt>
                        <dd className="mt-1 min-w-0">
                          {displayEmail ? (
                            <span
                              dir="ltr"
                              className="block break-all text-start [overflow-wrap:anywhere]"
                            >
                              {displayEmail}
                            </span>
                          ) : (
                            "Not bound to an email"
                          )}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Created
                        </dt>
                        <dd className="mt-1 break-words [overflow-wrap:anywhere]">
                          {formatDateOnly(row.created_at)}
                        </dd>
                      </div>
                    </dl>
                    <div className="mt-4 flex flex-col gap-2">
                      <Button
                        type="button"
                        variant={row.active ? "outline" : "secondary"}
                        disabled={busyCodeId !== null}
                        className="h-11 min-h-11 w-full touch-manipulation px-3"
                        aria-label={`${row.active ? "Deactivate" : "Activate"} ${displayLabel}`}
                        onClick={() => void handleToggle(row)}
                      >
                        {busy && (
                          <Loader2
                            className="motion-safe:animate-spin"
                            aria-hidden="true"
                          />
                        )}
                        {row.active ? "Deactivate" : "Activate"}
                      </Button>
                      {row.max_students === 1 && (
                        <RegenerateCodeButton
                          codeId={row.id}
                          label={displayLabel}
                          email={displayEmail}
                        />
                      )}
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="mt-4 hidden w-full max-w-full min-w-0 overflow-x-auto rounded-xl border border-border bg-card md:block">
              <table className="w-full min-w-[920px] text-left text-sm">
                <caption className="sr-only">Student access codes</caption>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th scope="col" className="px-4 py-3 font-medium">
                      Label
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Type
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Bound email
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Students
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Expires
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Created
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Active
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {visibleCodes.map((row) => {
                    const expired = isExpired(row);
                    const busy = busyCodeId === row.id;
                    const displayLabel = safeDisplayText(row.label);
                    const displayEmail = row.bound_email
                      ? safeDisplayText(row.bound_email)
                      : null;
                    return (
                      <tr key={row.id} className="hover:bg-muted/50">
                        <td className="max-w-[280px] px-4 py-3 font-medium">
                          <span
                            dir="auto"
                            title={displayLabel}
                            className="block break-words [overflow-wrap:anywhere]"
                          >
                            {displayLabel}
                          </span>
                        </td>
                        <td className="px-4 py-3">{typeBadge(row)}</td>
                        <td className="px-4 py-3">
                          {displayEmail ? (
                            <span
                              dir="ltr"
                              title={displayEmail}
                              className="block max-w-[220px] text-start break-all [overflow-wrap:anywhere]"
                            >
                              {displayEmail}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">
                              Not bound
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {studentsUsageLabel(row)}
                        </td>
                        <td className="px-4 py-3">{statusBadge(row)}</td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {row.expires_at
                            ? formatDateOnly(row.expires_at)
                            : "No expiry"}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {formatDateOnly(row.created_at)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant={row.active ? "outline" : "secondary"}
                              disabled={busyCodeId !== null}
                              className="h-11 min-h-11 whitespace-nowrap touch-manipulation px-3"
                              aria-label={`${row.active ? "Deactivate" : "Activate"} ${displayLabel}`}
                              onClick={() => void handleToggle(row)}
                            >
                              {busy && (
                                <Loader2
                                  className="motion-safe:animate-spin"
                                  aria-hidden="true"
                                />
                              )}
                              {row.active ? "Deactivate" : "Activate"}
                            </Button>
                            {row.max_students === 1 && (
                              <RegenerateCodeButton
                                codeId={row.id}
                                label={displayLabel}
                                email={displayEmail}
                              />
                            )}
                          </div>
                          {expired && (
                            <span className="sr-only">Expired</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {remainingCodes > 0 && (
              <div className="mt-4 flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                  aria-label={`Show more access codes, ${remainingCodes} remaining`}
                  onClick={() =>
                    setVisibleCodeCount(
                      (previous) => previous + INITIAL_VISIBLE_CODES,
                    )
                  }
                >
                  Show more access codes
                </Button>
                <p role="status" className="text-sm text-muted-foreground">
                  Showing {visibleCodes.length} of {codes.length} codes.
                </p>
              </div>
            )}
          </>
        )}
      </section>

      <Dialog
        open={revealed !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeRevealedDialog();
          }
        }}
      >
        <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Shield className="h-5 w-5 shrink-0" aria-hidden="true" />
              Access code created
            </DialogTitle>
            <DialogDescription>
              Copy this code now and share it with students offline. For
              security, the plain code is shown only once and is stored
              hashed on the server.
            </DialogDescription>
          </DialogHeader>
          {revealed && (
            <div className="min-w-0 space-y-3">
              <p
                dir="auto"
                title={safeDisplayText(revealed.label)}
                className="break-words text-sm text-muted-foreground [overflow-wrap:anywhere]"
              >
                {safeDisplayText(revealed.label)}
              </p>
              {revealed.max_students === null && (
                <p aria-live="polite" className="text-sm text-muted-foreground">
                  Type: Group code (shared)
                </p>
              )}
              {typeof revealed.max_students === "number" && (
                <p aria-live="polite" className="text-sm text-muted-foreground">
                  Type: Personal
                </p>
              )}
              {revealed.email && (
                <p className="min-w-0 break-words text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  Bound to:{" "}
                  <span dir="ltr" className="break-all text-start">
                    {safeDisplayText(revealed.email)}
                  </span>
                </p>
              )}
              <code
                dir="ltr"
                lang="en"
                className={cn(
                  "block min-w-0 select-text break-all rounded-lg border border-border bg-background px-3 py-3 text-center font-mono text-base font-semibold leading-relaxed tracking-wide text-foreground [overflow-wrap:anywhere]",
                )}
              >
                {revealed.code}
              </code>
              <p aria-live="polite" className="text-sm text-muted-foreground">
                {copied
                  ? "Copied."
                  : "Write it down or copy it before closing this dialog."}
              </p>
            </div>
          )}
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
              onClick={closeRevealedDialog}
            >
              Done
            </Button>
            <Button
              type="button"
              className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
              onClick={() => void handleCopy()}
            >
              {copied ? (
                <Check aria-hidden="true" />
              ) : (
                <Copy aria-hidden="true" />
              )}
              {copied ? "Copied" : "Copy code"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
