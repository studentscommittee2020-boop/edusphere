/**
 * Pay guard: a circuit breaker that keeps the portal inside the free
 * tiers so it can never produce a bill.
 *
 * On the Cloudflare free plan the only thing that can ever be billed is
 * R2 (storage above 10 GB, Class A writes above 1 M a month, Class B
 * reads above 10 M a month); Workers and D1 simply stop at their daily
 * limits. R2 has no hard spend cap of its own, so this module refuses
 * the two actions that touch R2 once a conservative daily or storage
 * ceiling is reached:
 *
 *   - opening a document (one R2 read per open), and
 *   - uploading a document (one R2 write, adds storage).
 *
 * Staff storage uploads (books, course files) count against the same
 * storage ceiling but have no per-account or daily caps.
 *
 * Usage is derived from rows the portal already stores (document_views
 * and documents), read in ONE D1 batch and cached per isolate for a
 * short time, so the guard costs a handful of indexed reads a minute,
 * never a write. Every ceiling can be changed with a plain variable and
 * the whole library can be frozen with PAY_GUARD_LOCK=1.
 */
import type { Env } from './env';
import { fail } from './http';

export interface PayGuardLimits {
  locked: boolean;
  maxOpensPerDay: number;
  maxUploadsPerDay: number;
  maxUploadBytesPerDay: number;
  maxStorageBytes: number;
}

export interface PayGuardUsage {
  opensToday: number;
  uploadsToday: number;
  uploadBytesToday: number;
  storageBytes: number;
}

export type PayGuardState = 'ok' | 'warning' | 'locked';

export interface PayGuardStatus {
  state: PayGuardState;
  locked: boolean;
  usage: PayGuardUsage;
  limits: PayGuardLimits;
  percent: { opens: number; uploads: number; storage: number };
  checkedAt: string;
}

const GIB = 1024 * 1024 * 1024;
const CACHE_MS = 30_000;
const WARN_AT = 0.8;

const DEFAULT_OPENS_PER_DAY = 300_000; // ~9 M a month, under the free 10 M reads; 1,800 students can open 150 documents a day each
const DEFAULT_UPLOADS_PER_DAY = 300; // ~9 k a month, free tier is 1 M writes
const DEFAULT_UPLOAD_GIB_PER_DAY = 3;
const DEFAULT_STORAGE_GIB = 8; // free tier is 10 GB

export const OPEN_BLOCKED_MESSAGE =
  'The library is very busy right now. Please try again later.';
export const UPLOAD_BLOCKED_MESSAGE =
  'Uploads are paused to protect the storage limits. Try again tomorrow.';
export const STORAGE_FULL_MESSAGE =
  'Storage is full. Raise the storage ceiling (PAY_GUARD_MAX_STORAGE_GB) or delete files first.';
export const LOCKED_MESSAGE =
  'The library is temporarily unavailable. Please try again later.';

function positiveNumber(value: unknown, fallback: number): number {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readLimits(env: Env): PayGuardLimits {
  const raw = env as unknown as Record<string, unknown>;
  return {
    locked: raw['PAY_GUARD_LOCK'] === '1',
    maxOpensPerDay: Math.floor(positiveNumber(raw['PAY_GUARD_MAX_OPENS_PER_DAY'], DEFAULT_OPENS_PER_DAY)),
    maxUploadsPerDay: Math.floor(positiveNumber(raw['PAY_GUARD_MAX_UPLOADS_PER_DAY'], DEFAULT_UPLOADS_PER_DAY)),
    maxUploadBytesPerDay: Math.floor(
      positiveNumber(raw['PAY_GUARD_MAX_UPLOAD_GB_PER_DAY'], DEFAULT_UPLOAD_GIB_PER_DAY) * GIB,
    ),
    maxStorageBytes: Math.floor(positiveNumber(raw['PAY_GUARD_MAX_STORAGE_GB'], DEFAULT_STORAGE_GIB) * GIB),
  };
}

interface CacheEntry {
  at: number;
  day: string;
  usage: PayGuardUsage;
}

const caches = new WeakMap<object, CacheEntry>();

function utcDayStart(nowMs: number): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

async function loadUsage(env: Env, nowMs: number): Promise<PayGuardUsage> {
  const since = utcDayStart(nowMs);
  const results = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS n FROM document_views WHERE viewed_at >= ?').bind(since),
    env.DB.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS bytes FROM documents WHERE created_at >= ?',
    ).bind(since),
    env.DB.prepare(
      'SELECT (SELECT COALESCE(SUM(file_size), 0) FROM documents) + ' +
        '(SELECT COALESCE(SUM(size), 0) FROM storage_versions WHERE purged_at IS NULL) AS bytes',
    ),
  ]);
  const opens = (results[0]?.results?.[0] ?? {}) as Record<string, unknown>;
  const uploads = (results[1]?.results?.[0] ?? {}) as Record<string, unknown>;
  const storage = (results[2]?.results?.[0] ?? {}) as Record<string, unknown>;
  return {
    opensToday: num(opens['n']),
    uploadsToday: num(uploads['n']),
    uploadBytesToday: num(uploads['bytes']),
    storageBytes: num(storage['bytes']),
  };
}

/** Cached usage; on a read failure falls back to the last known value. */
async function usageOf(env: Env, force = false): Promise<PayGuardUsage | null> {
  const nowMs = Date.now();
  const day = utcDayStart(nowMs);
  const cached = caches.get(env.DB);
  if (!force && cached && cached.day === day && nowMs - cached.at < CACHE_MS) {
    return cached.usage;
  }
  try {
    const usage = await loadUsage(env, nowMs);
    caches.set(env.DB, { at: nowMs, day, usage });
    return usage;
  } catch {
    console.error('pay_guard_usage_failed');
    return cached && cached.day === day ? cached.usage : null;
  }
}

function pct(value: number, limit: number): number {
  return limit > 0 ? Math.min(100, Math.round((value / limit) * 100)) : 0;
}

/**
 * Throws a 503 when the action must not run. 'open' is checked before
 * the R2 read, 'upload' before the R2 write. When the usage cannot be
 * read and there is no earlier value the guard lets the request pass
 * (the per-account limits still apply); a manual lock always wins.
 */
export async function assertPayGuard(
  env: Env,
  kind: 'open' | 'upload' | 'storage',
  incomingBytes = 0,
): Promise<void> {
  const limits = readLimits(env);
  if (limits.locked) fail(503, LOCKED_MESSAGE, 'pay_guard_locked');
  const usage = await usageOf(env);
  if (usage === null) return;
  if (kind === 'open') {
    if (usage.opensToday >= limits.maxOpensPerDay) fail(503, OPEN_BLOCKED_MESSAGE, 'pay_guard_opens');
    usage.opensToday += 1; // keep the cached figure honest between refreshes
    return;
  }
  if (kind === 'storage') {
    // Staff storage has no per-account or daily caps: only the total
    // storage ceiling (and the manual lock above) applies.
    if (usage.storageBytes + incomingBytes > limits.maxStorageBytes) {
      fail(503, STORAGE_FULL_MESSAGE, 'pay_guard_storage');
    }
    usage.storageBytes += incomingBytes;
    return;
  }
  if (
    usage.uploadsToday >= limits.maxUploadsPerDay ||
    usage.uploadBytesToday + incomingBytes > limits.maxUploadBytesPerDay ||
    usage.storageBytes + incomingBytes > limits.maxStorageBytes
  ) {
    fail(503, UPLOAD_BLOCKED_MESSAGE, 'pay_guard_uploads');
  }
  usage.uploadsToday += 1;
  usage.uploadBytesToday += incomingBytes;
  usage.storageBytes += incomingBytes;
}

/** Fresh figures for the staff status endpoint. */
export async function getPayGuardStatus(env: Env): Promise<PayGuardStatus> {
  const limits = readLimits(env);
  const usage = (await usageOf(env, true)) ?? {
    opensToday: 0,
    uploadsToday: 0,
    uploadBytesToday: 0,
    storageBytes: 0,
  };
  const percent = {
    opens: pct(usage.opensToday, limits.maxOpensPerDay),
    uploads: pct(usage.uploadsToday, limits.maxUploadsPerDay),
    storage: pct(usage.storageBytes, limits.maxStorageBytes),
  };
  const top = Math.max(percent.opens, percent.uploads, percent.storage);
  const state: PayGuardState = limits.locked || top >= 100 ? 'locked' : top >= WARN_AT * 100 ? 'warning' : 'ok';
  return { state, locked: limits.locked, usage, limits, percent, checkedAt: new Date().toISOString() };
}
