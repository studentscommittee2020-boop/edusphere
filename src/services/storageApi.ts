/**
 * Client for the staff-only storage hub (`/api/staff/storage/*`).
 * Always the real API (there is no mock for it). Every write carries
 * `X-Requested-With: portal`; uploads go in 16 MB chunks straight into
 * R2 through the Pages Function, so there is no practical size limit.
 */

export const STORAGE_CATEGORIES = [
  { id: "book", label: "Books" },
  { id: "course", label: "Course files" },
  { id: "extra", label: "Extras" },
  { id: "update", label: "Updates" },
  { id: "exam_source", label: "Exam sources" },
  { id: "other", label: "Other" },
] as const;

export type StorageCategory = (typeof STORAGE_CATEGORIES)[number]["id"];

export interface StorageItem {
  id: string;
  title: string;
  category: StorageCategory;
  course: string | null;
  semester: string | null;
  updated_at: string;
  version: number | null;
  size: number;
  original_name: string | null;
  version_at: string | null;
  links_total: number;
  links_review: number;
}

export interface StorageTotals {
  files: number;
  bytes: number;
  review: number;
}

export interface StorageVersion {
  version: number;
  original_name: string;
  size: number;
  note: string | null;
  created_at: string;
  purged_at: string | null;
  uploaded_by: string | null;
}

export interface StorageLink {
  document_id: string;
  title: string;
  course: string;
  semester: string;
  kind: string;
  year: number | null;
  needs_review: number;
  flagged_at: string | null;
  reviewed_at: string | null;
}

export interface StorageDetail {
  file: StorageItem;
  versions: StorageVersion[];
  links: StorageLink[];
}

export interface PortalDocumentRef {
  id: string;
  title: string;
  semester: string;
  course: string;
  kind: string;
  year: number | null;
}

export interface UploadMeta {
  title: string;
  category: StorageCategory;
  course?: string;
  semester?: string;
  note?: string;
  /** Add a new version to this file instead of creating a new one. */
  fileId?: string;
  keepPrevious?: boolean;
}

export interface UploadResult {
  file_id: string;
  version: number;
  flagged: number;
}

const NETWORK_MESSAGE = "Could not reach the server. Check your connection and try again.";
const MAX_HASH_BYTES = 400 * 1024 * 1024;

export class StorageError extends Error {
  constructor(message: string, public status: number, public code?: string, public fileId?: string) {
    super(message);
    this.name = "StorageError";
  }
}

async function call<T>(path: string, init: { method?: string; json?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = { "X-Requested-With": "portal" };
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.form) {
    body = init.form;
  }
  let res: Response;
  try {
    res = await fetch(path, { method: init.method ?? "GET", headers, body, credentials: "same-origin" });
  } catch {
    throw new StorageError(NETWORK_MESSAGE, 0);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  const record = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof record["error"] === "string" ? record["error"] : "Something went wrong. Please try again.";
    throw new StorageError(
      message,
      res.status,
      typeof record["code"] === "string" ? record["code"] : undefined,
      typeof record["file_id"] === "string" ? record["file_id"] : undefined,
    );
  }
  return data as T;
}

export function listStorage(filters: {
  q?: string;
  category?: StorageCategory | "";
  review?: boolean;
}): Promise<{ items: StorageItem[]; totals: StorageTotals }> {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.category) params.set("category", filters.category);
  if (filters.review) params.set("review", "1");
  const qs = params.toString();
  return call(`/api/staff/storage${qs ? `?${qs}` : ""}`);
}

export const getStorage = (id: string): Promise<StorageDetail> => call(`/api/staff/storage/${id}`);

export const updateStorage = (
  id: string,
  patch: { title?: string; category?: StorageCategory; course?: string; semester?: string },
): Promise<{ ok: true }> => call(`/api/staff/storage/${id}`, { method: "POST", json: patch });

export const deleteStorage = (id: string): Promise<{ ok: true }> =>
  call(`/api/staff/storage/${id}`, { method: "DELETE" });

export const addStorageLinks = (id: string, documentIds: string[]): Promise<{ linked: number }> =>
  call(`/api/staff/storage/${id}/links`, { method: "POST", json: { document_ids: documentIds } });

export const removeStorageLink = (id: string, documentId: string): Promise<{ ok: true }> =>
  call(`/api/staff/storage/${id}/links/${documentId}`, { method: "DELETE" });

export const markLinkReviewed = (id: string, documentId: string): Promise<{ ok: true }> =>
  call(`/api/staff/storage/${id}/links/${documentId}/reviewed`, { method: "POST", json: {} });

export const listPortalDocuments = (): Promise<PortalDocumentRef[]> => call("/api/documents?limit=500");

export const storageDownloadUrl = (id: string, version?: number): string =>
  `/api/staff/storage/${id}/download${version ? `?version=${version}` : ""}`;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

async function sha256Of(file: File): Promise<string | undefined> {
  if (file.size > MAX_HASH_BYTES || !globalThis.crypto?.subtle) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Chunked upload. `onProgress` receives 0..1. */
export async function uploadToStorage(
  file: File,
  meta: UploadMeta,
  onProgress: (fraction: number) => void,
): Promise<UploadResult> {
  onProgress(0);
  const sha256 = await sha256Of(file);
  const init = await call<{ token: string; part_size: number }>("/api/staff/storage/uploads", {
    method: "POST",
    json: {
      name: file.name,
      size: file.size,
      sha256,
      file_id: meta.fileId,
      title: meta.title,
      category: meta.category,
      course: meta.course || undefined,
      semester: meta.semester || undefined,
      note: meta.note || undefined,
      keep_previous: meta.keepPrevious === true,
    },
  });
  const parts: Array<{ partNumber: number; etag: string }> = [];
  try {
    const total = Math.max(1, Math.ceil(file.size / init.part_size));
    for (let index = 0; index < total; index += 1) {
      const chunk = file.slice(index * init.part_size, Math.min(file.size, (index + 1) * init.part_size));
      let done = false;
      let lastError: unknown = null;
      for (let attempt = 0; attempt < 3 && !done; attempt += 1) {
        try {
          const form = new FormData();
          form.set("token", init.token);
          form.set("number", String(index + 1));
          form.set("part", chunk, "part.bin");
          const part = await call<{ partNumber: number; etag: string }>("/api/staff/storage/uploads/part", {
            method: "POST",
            form,
          });
          parts.push(part);
          done = true;
        } catch (error) {
          lastError = error;
        }
      }
      if (!done) throw lastError instanceof Error ? lastError : new StorageError(NETWORK_MESSAGE, 0);
      onProgress((index + 1) / total);
    }
    return await call<UploadResult>("/api/staff/storage/uploads/complete", {
      method: "POST",
      json: { token: init.token, parts },
    });
  } catch (error) {
    try {
      await call("/api/staff/storage/uploads/abort", { method: "POST", json: { token: init.token } });
    } catch {
      // Nothing more to clean up from the browser.
    }
    throw error;
  }
}
