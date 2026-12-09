import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FilePlus2,
  Link2,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
  Upload,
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  STORAGE_CATEGORIES,
  addStorageLinks,
  deleteStorage,
  formatBytes,
  getStorage,
  listPortalDocuments,
  listStorage,
  markLinkReviewed,
  removeStorageLink,
  storageDownloadUrl,
  uploadToStorage,
  type PortalDocumentRef,
  type StorageCategory,
  type StorageDetail,
  type StorageItem,
  type StorageTotals,
} from "@/services/storageApi";
import { cn } from "@/lib/utils";

const inputClass =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const buttonClass = "h-11 min-h-11 px-4 text-base";

function categoryLabel(id: string): string {
  return STORAGE_CATEGORIES.find((c) => c.id === id)?.label ?? id;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? "—"
    : new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(date);
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong. Please try again.";
}

interface QueueEntry {
  key: string;
  file: File;
  title: string;
  category: StorageCategory;
  course: string;
  semester: string;
  progress: number;
  status: "ready" | "uploading" | "done" | "error";
  message?: string;
}

let queueCounter = 0;

function titleFromName(name: string): string {
  return name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim() || name;
}

export default function StorageHub() {
  const [items, setItems] = useState<StorageItem[]>([]);
  const [totals, setTotals] = useState<StorageTotals>({ files: 0, bytes: 0, review: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [category, setCategory] = useState<StorageCategory | "">("");
  const [reviewOnly, setReviewOnly] = useState(false);
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [uploading, setUploading] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [versionFor, setVersionFor] = useState<StorageItem | null>(null);
  const [toDelete, setToDelete] = useState<StorageItem | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const versionInput = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await listStorage({ q: q.trim() || undefined, category, review: reviewOnly });
      setItems(data.items);
      setTotals(data.totals);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setLoading(false);
    }
  }, [q, category, reviewOnly]);

  useEffect(() => {
    const handle = window.setTimeout(() => void load(), q ? 250 : 0);
    return () => window.clearTimeout(handle);
  }, [load, q]);

  const addFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const entries: QueueEntry[] = Array.from(files).map((file) => ({
      key: `q${(queueCounter += 1)}`,
      file,
      title: titleFromName(file.name),
      category: "book",
      course: "",
      semester: "",
      progress: 0,
      status: "ready",
    }));
    setQueue((current) => [...current, ...entries]);
  };

  const patchEntry = (key: string, patch: Partial<QueueEntry>) =>
    setQueue((current) => current.map((entry) => (entry.key === key ? { ...entry, ...patch } : entry)));

  const startUpload = async () => {
    setUploading(true);
    let stored = 0;
    for (const entry of queue.filter((e) => e.status === "ready" || e.status === "error")) {
      patchEntry(entry.key, { status: "uploading", progress: 0, message: undefined });
      try {
        await uploadToStorage(
          entry.file,
          { title: entry.title, category: entry.category, course: entry.course, semester: entry.semester },
          (fraction) => patchEntry(entry.key, { progress: fraction }),
        );
        patchEntry(entry.key, { status: "done", progress: 1 });
        stored += 1;
      } catch (e) {
        patchEntry(entry.key, { status: "error", message: messageOf(e) });
      }
    }
    setUploading(false);
    if (stored > 0) {
      toast.success(stored === 1 ? "File stored." : `${stored} files stored.`);
      void load();
    }
  };

  const uploadVersion = async (file: File, item: StorageItem) => {
    const id = toast.loading(`Uploading the new version of "${item.title}"…`);
    try {
      const result = await uploadToStorage(
        file,
        { title: item.title, category: item.category, fileId: item.id },
        () => undefined,
      );
      toast.success(
        result.flagged > 0
          ? `Version ${result.version} stored. ${result.flagged} linked document${result.flagged === 1 ? "" : "s"} to review.`
          : `Version ${result.version} stored.`,
        { id },
      );
      void load();
    } catch (e) {
      toast.error(messageOf(e), { id });
    }
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    const target = toDelete;
    setToDelete(null);
    try {
      await deleteStorage(target.id);
      toast.success("File deleted.");
      void load();
    } catch (e) {
      toast.error(messageOf(e));
    }
  };

  const pending = queue.filter((e) => e.status === "ready" || e.status === "error").length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Storage</h2>
          <p className="mt-1 text-base text-muted-foreground">
            Books, course files and extras. Only staff can see this page; students never see these files.
          </p>
          <p className="mt-2 text-sm text-muted-foreground">
            {totals.files} file{totals.files === 1 ? "" : "s"} · {formatBytes(totals.bytes)} used
            {totals.review > 0 ? ` · ${totals.review} document${totals.review === 1 ? "" : "s"} to review` : ""}
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" className={buttonClass} onClick={() => void load()} aria-label="Refresh">
            <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} aria-hidden="true" />
          </Button>
          <Button className={buttonClass} onClick={() => fileInput.current?.click()}>
            <Upload className="h-4 w-4" aria-hidden="true" />
            Add files
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            className="sr-only"
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <input
            ref={versionInput}
            type="file"
            className="sr-only"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file && versionFor) void uploadVersion(file, versionFor);
              setVersionFor(null);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {queue.length > 0 && (
        <section aria-label="Files to upload" className="rounded-xl border border-border bg-card p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-semibold text-foreground">Ready to upload</h3>
            <div className="flex gap-2">
              <Button
                variant="ghost"
                className={buttonClass}
                disabled={uploading}
                onClick={() => setQueue((c) => c.filter((e) => e.status === "uploading"))}
              >
                Clear
              </Button>
              <Button className={buttonClass} disabled={uploading || pending === 0} onClick={() => void startUpload()}>
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Upload className="h-4 w-4" aria-hidden="true" />}
                {uploading ? "Uploading…" : `Upload ${pending}`}
              </Button>
            </div>
          </div>
          <ul className="space-y-4">
            {queue.map((entry) => (
              <li key={entry.key} className="rounded-lg border border-border p-3">
                <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_1fr]">
                  <label className="min-w-0 text-sm text-muted-foreground">
                    Title
                    <input
                      className={cn(inputClass, "mt-1")}
                      value={entry.title}
                      disabled={entry.status === "uploading" || entry.status === "done"}
                      onChange={(e) => patchEntry(entry.key, { title: e.target.value })}
                    />
                  </label>
                  <label className="min-w-0 text-sm text-muted-foreground">
                    Type
                    <select
                      className={cn(inputClass, "mt-1")}
                      value={entry.category}
                      disabled={entry.status === "uploading" || entry.status === "done"}
                      onChange={(e) => patchEntry(entry.key, { category: e.target.value as StorageCategory })}
                    >
                      {STORAGE_CATEGORIES.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="min-w-0 text-sm text-muted-foreground">
                    Course
                    <input
                      className={cn(inputClass, "mt-1")}
                      value={entry.course}
                      disabled={entry.status === "uploading" || entry.status === "done"}
                      onChange={(e) => patchEntry(entry.key, { course: e.target.value })}
                    />
                  </label>
                  <label className="min-w-0 text-sm text-muted-foreground">
                    Semester
                    <input
                      className={cn(inputClass, "mt-1")}
                      placeholder="LS3"
                      value={entry.semester}
                      disabled={entry.status === "uploading" || entry.status === "done"}
                      onChange={(e) => patchEntry(entry.key, { semester: e.target.value })}
                    />
                  </label>
                </div>
                <div className="mt-3 flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                    {entry.file.name} · {formatBytes(entry.file.size)}
                  </span>
                  {entry.status === "uploading" && (
                    <div className="h-2 w-40 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(entry.progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                      <div className="h-full bg-primary transition-all" style={{ width: `${Math.round(entry.progress * 100)}%` }} />
                    </div>
                  )}
                  {entry.status === "done" && (
                    <span className="inline-flex items-center gap-1 text-sm text-secondary">
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Stored
                    </span>
                  )}
                  {entry.status === "error" && <span className="text-sm text-destructive">{entry.message}</span>}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-0 flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            className={cn(inputClass, "pl-9")}
            placeholder="Search title or course"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search storage"
          />
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by type">
          {[{ id: "", label: "All" }, ...STORAGE_CATEGORIES].map((c) => (
            <button
              key={c.id || "all"}
              type="button"
              onClick={() => setCategory(c.id as StorageCategory | "")}
              aria-pressed={category === c.id}
              className={cn(
                "h-11 min-h-11 rounded-full border px-4 text-base transition-colors",
                category === c.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-background text-foreground hover:bg-muted",
              )}
            >
              {c.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setReviewOnly((v) => !v)}
            aria-pressed={reviewOnly}
            className={cn(
              "h-11 min-h-11 rounded-full border px-4 text-base transition-colors",
              reviewOnly
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background text-foreground hover:bg-muted",
            )}
          >
            Needs review{totals.review > 0 ? ` (${totals.review})` : ""}
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-base text-destructive">
          {error}
        </p>
      )}

      {!error && !loading && items.length === 0 && (
        <p className="rounded-xl border border-dashed border-border p-10 text-center text-base text-muted-foreground">
          {q || category || reviewOnly ? "Nothing matches these filters." : "No files yet. Use “Add files” to store your first book."}
        </p>
      )}

      <ul className="space-y-3">
        {items.map((item) => (
          <li key={item.id} className="rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => setOpenId(item.id)}
                  className="block max-w-full truncate text-start text-lg font-semibold text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {item.title}
                </button>
                <p className="mt-1 text-sm text-muted-foreground">
                  {categoryLabel(item.category)}
                  {item.course ? ` · ${item.course}` : ""}
                  {item.semester ? ` · ${item.semester}` : ""}
                  {` · v${item.version ?? 1} · ${formatBytes(item.size)} · updated ${formatDate(item.updated_at)}`}
                </p>
                <p className="mt-2 flex flex-wrap items-center gap-3 text-sm">
                  {item.links_review > 0 ? (
                    <span className="inline-flex items-center gap-1 font-medium text-primary">
                      <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                      {item.links_review} linked document{item.links_review === 1 ? "" : "s"} to check
                    </span>
                  ) : item.links_total > 0 ? (
                    <span className="inline-flex items-center gap-1 text-secondary">
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      {item.links_total} linked, all checked
                    </span>
                  ) : (
                    <span className="text-muted-foreground">No linked documents</span>
                  )}
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" className={buttonClass}>
                  <a href={storageDownloadUrl(item.id)}>
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Download
                  </a>
                </Button>
                <Button
                  variant="outline"
                  className={buttonClass}
                  onClick={() => {
                    setVersionFor(item);
                    window.setTimeout(() => versionInput.current?.click(), 0);
                  }}
                >
                  <FilePlus2 className="h-4 w-4" aria-hidden="true" />
                  New version
                </Button>
                <Button variant="ghost" className={buttonClass} onClick={() => setOpenId(item.id)}>
                  <Link2 className="h-4 w-4" aria-hidden="true" />
                  Details
                </Button>
                <Button variant="ghost" className={cn(buttonClass, "text-destructive")} onClick={() => setToDelete(item)} aria-label={`Delete ${item.title}`}>
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>

      <DetailDialog id={openId} onClose={() => setOpenId(null)} onChanged={() => void load()} />

      <AlertDialog open={toDelete !== null} onOpenChange={(open) => !open && setToDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this file?</AlertDialogTitle>
            <AlertDialogDescription>
              “{toDelete?.title}” and its stored bytes will be removed for good. Linked student documents stay as they are.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className={buttonClass}>Cancel</AlertDialogCancel>
            <AlertDialogAction className={buttonClass} onClick={() => void confirmDelete()}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function DetailDialog({
  id,
  onClose,
  onChanged,
}: {
  id: string | null;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<StorageDetail | null>(null);
  const [docs, setDocs] = useState<PortalDocumentRef[] | null>(null);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!id) return;
    try {
      setDetail(await getStorage(id));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [id]);

  useEffect(() => {
    setDetail(null);
    setSearch("");
    if (id) void refresh();
  }, [id, refresh]);

  const linkedIds = useMemo(() => new Set(detail?.links.map((l) => l.document_id) ?? []), [detail]);

  const loadDocs = async () => {
    if (docs) return;
    try {
      setDocs(await listPortalDocuments());
    } catch (e) {
      setError(messageOf(e));
    }
  };

  const matches = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!docs || needle.length < 2) return [];
    return docs
      .filter((d) => !linkedIds.has(d.id) && `${d.title} ${d.course} ${d.semester}`.toLowerCase().includes(needle))
      .slice(0, 8);
  }, [docs, search, linkedIds]);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      await refresh();
      onChanged();
    } catch (e) {
      toast.error(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={id !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{detail?.file.title ?? "File details"}</DialogTitle>
          <DialogDescription>
            {detail
              ? `${categoryLabel(detail.file.category)} · version ${detail.file.version ?? 1} · ${formatBytes(detail.file.size)}`
              : "Loading…"}
          </DialogDescription>
        </DialogHeader>
        {error && <p role="alert" className="text-base text-destructive">{error}</p>}
        {detail && (
          <div className="space-y-6">
            <section>
              <h3 className="mb-2 text-base font-semibold text-foreground">Linked student documents</h3>
              <p className="mb-3 text-sm text-muted-foreground">
                When this file gets a new version, every linked document is flagged here until you mark it as checked.
              </p>
              {detail.links.length === 0 ? (
                <p className="text-base text-muted-foreground">No documents linked yet.</p>
              ) : (
                <ul className="space-y-2">
                  {detail.links.map((link) => (
                    <li key={link.document_id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3">
                      <div className="min-w-0">
                        <p className="truncate text-base text-foreground">{link.title}</p>
                        <p className="text-sm text-muted-foreground">
                          {link.semester} · {link.course}
                          {link.needs_review ? ` · flagged ${formatDate(link.flagged_at)}` : link.reviewed_at ? ` · checked ${formatDate(link.reviewed_at)}` : ""}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        {link.needs_review ? (
                          <Button className="h-11 min-h-11 px-4 text-base" disabled={busy} onClick={() => void run(() => markLinkReviewed(detail.file.id, link.document_id))}>
                            Mark checked
                          </Button>
                        ) : null}
                        <Button variant="ghost" className="h-11 min-h-11 px-4 text-base" disabled={busy} onClick={() => void run(() => removeStorageLink(detail.file.id, link.document_id))}>
                          Unlink
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-4">
                <label className="text-sm text-muted-foreground">
                  Link an exam, mock exam or summary
                  <input
                    className={cn(inputClass, "mt-1")}
                    placeholder="Type at least 2 letters of its title or course"
                    value={search}
                    onFocus={() => void loadDocs()}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </label>
                {matches.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {matches.map((doc) => (
                      <li key={doc.id}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setSearch("");
                            void run(() => addStorageLinks(detail.file.id, [doc.id]));
                          }}
                          className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg border border-border px-3 text-start text-base hover:bg-muted"
                        >
                          <span className="truncate">{doc.title}</span>
                          <span className="shrink-0 text-sm text-muted-foreground">{doc.semester} · {doc.course}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
            <section>
              <h3 className="mb-2 text-base font-semibold text-foreground">Versions</h3>
              <ul className="space-y-2">
                {detail.versions.map((v) => (
                  <li key={v.version} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border p-3 text-base">
                    <div className="min-w-0">
                      <p className="truncate text-foreground">v{v.version} · {v.original_name}</p>
                      <p className="text-sm text-muted-foreground">
                        {formatBytes(v.size)} · {formatDate(v.created_at)}
                        {v.purged_at ? " · replaced, bytes removed" : ""}
                      </p>
                    </div>
                    {!v.purged_at && (
                      <Button asChild variant="outline" className="h-11 min-h-11 px-4 text-base">
                        <a href={storageDownloadUrl(detail.file.id, v.version)}>
                          <Download className="h-4 w-4" aria-hidden="true" />
                          Download
                        </a>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
