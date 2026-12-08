import type { Env } from "./env";
import { uuid as randomUuid } from "./crypto";
import { isUuid } from "./validate";

/**
 * D1-backed delivery grants: single-use, expiring, bound to user +
 * document + device. Consumption is one atomic UPDATE ... RETURNING,
 * so exactly one caller can win. Timestamps are ISO-8601 UTC strings,
 * which compare correctly lexicographically.
 *
 * Device ids are client-supplied (cookie/header), so this layer
 * re-validates them instead of trusting the caller: an issued grant
 * stores only a clean id or NULL, and a presented invalid id becomes
 * a sentinel that can never equal a stored id (the issued-id
 * alphabet has no spaces, so the sentinel itself is unissuable).
 * Presenting no device at all keeps the contract semantics
 * (device_id IS NULL OR presented IS NULL OR equal).
 */

const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const INVALID_DEVICE_SENTINEL = "invalid device";

function nowIso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function clampTtl(ttlSeconds?: number): number {
  return ttlSeconds !== undefined && Number.isFinite(ttlSeconds) && ttlSeconds > 0
    ? Math.min(300, Math.max(1, Math.floor(ttlSeconds)))
    : 60;
}

function normalizeDeviceId(deviceId: string | null): string | null {
  if (deviceId === null) return null;
  const cleaned = deviceId.trim();
  if (!cleaned) return null;
  return DEVICE_ID_PATTERN.test(cleaned) ? cleaned : null;
}

function normalizePresentedDeviceId(deviceId: string | null): string | null {
  if (deviceId === null) return null;
  const cleaned = deviceId.trim();
  if (!cleaned) return null;
  return DEVICE_ID_PATTERN.test(cleaned) ? cleaned : INVALID_DEVICE_SENTINEL;
}

export async function issueGrant(
  env: Env,
  userId: string,
  documentId: string,
  deviceId: string | null,
  ttlSeconds?: number,
): Promise<string> {
  if (!isUuid(userId) || !isUuid(documentId)) {
    throw new Error("issueGrant: invalid grant subject");
  }
  const ttl = clampTtl(ttlSeconds);

  const id = randomUuid();
  const device = normalizeDeviceId(deviceId);
  const result = await env.DB.prepare(
    "INSERT INTO delivery_grants (id, user_id, document_id, device_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(id, userId, documentId, device, nowIso(), nowIso(ttl * 1000))
    .run();

  if (result.meta.changes !== 1) {
    throw new Error("issueGrant: insert did not create a grant");
  }
  return id;
}

export interface GrantLimits {
  /** Refuse when delivered views in the last hour + live unused
   *  grants already reach this number. */
  maxActivePerHour?: number;
  /** Refuse when distinct documents granted inside the window
   *  already reach this number. */
  maxDistinctDocuments?: number;
  distinctWindowMinutes?: number;
}

/**
 * Issue a grant only if the caller's current usage is below the
 * given limits, enforced inside the single INSERT ... SELECT
 * statement itself. Two concurrent issuances therefore cannot both
 * pass a check-then-insert window: SQLite serialises the statement,
 * and the loser sees the winner's row in its COUNT subqueries.
 * Returns null when a limit is already reached.
 */
export async function tryIssueGrant(
  env: Env,
  userId: string,
  documentId: string,
  deviceId: string | null,
  ttlSeconds: number | undefined,
  limits: GrantLimits,
): Promise<string | null> {
  if (!isUuid(userId) || !isUuid(documentId)) {
    throw new Error("tryIssueGrant: invalid grant subject");
  }
  const ttl = clampTtl(ttlSeconds);

  const clauses: string[] = [];
  const whereParams: Array<string | number> = [];

  const maxActive =
    limits.maxActivePerHour !== undefined &&
    Number.isInteger(limits.maxActivePerHour) &&
    limits.maxActivePerHour > 0
      ? limits.maxActivePerHour
      : null;
  if (maxActive !== null) {
    clauses.push(
      "(SELECT COUNT(*) FROM document_views WHERE user_id = ? AND viewed_at >= ?) + (SELECT COUNT(*) FROM delivery_grants WHERE user_id = ? AND used_at IS NULL AND expires_at > ?) < ?",
    );
    whereParams.push(userId, nowIso(-60 * 60 * 1000), userId, nowIso(), maxActive);
  }

  const maxDistinct =
    limits.maxDistinctDocuments !== undefined &&
    Number.isInteger(limits.maxDistinctDocuments) &&
    limits.maxDistinctDocuments > 0
      ? limits.maxDistinctDocuments
      : null;
  if (maxDistinct !== null) {
    const windowMinutes =
      limits.distinctWindowMinutes !== undefined &&
      Number.isFinite(limits.distinctWindowMinutes)
        ? Math.max(0, Math.min(10080, Math.floor(limits.distinctWindowMinutes)))
        : 10;
    clauses.push(
      "(SELECT COUNT(DISTINCT document_id) FROM delivery_grants WHERE user_id = ? AND created_at > ?) < ?",
    );
    whereParams.push(userId, nowIso(-windowMinutes * 60_000), maxDistinct);
  }

  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const id = randomUuid();
  const device = normalizeDeviceId(deviceId);
  const result = await env.DB.prepare(
    `INSERT INTO delivery_grants (id, user_id, document_id, device_id, created_at, expires_at) SELECT ?, ?, ?, ?, ?, ?${whereSql}`,
  )
    .bind(id, userId, documentId, device, nowIso(), nowIso(ttl * 1000), ...whereParams)
    .run();

  return result.meta.changes === 1 ? id : null;
}

export async function consumeGrant(
  env: Env,
  grantId: string,
  userId: string,
  documentId: string,
  deviceId: string | null,
): Promise<boolean> {
  if (!isUuid(grantId) || !isUuid(userId) || !isUuid(documentId)) {
    return false;
  }
  const now = nowIso();
  const device = normalizePresentedDeviceId(deviceId);
  const row = await env.DB.prepare(
    "UPDATE delivery_grants SET used_at = ? WHERE id = ? AND user_id = ? AND document_id = ? AND used_at IS NULL AND expires_at > ? AND (device_id IS NULL OR ? IS NULL OR device_id = ?) RETURNING id",
  )
    .bind(now, grantId, userId, documentId, now, device, device)
    .first<{ id: string }>();
  return !!row;
}

export async function recentDistinctDocs(
  env: Env,
  userId: string,
  minutes?: number,
): Promise<number> {
  if (!isUuid(userId)) {
    return 0;
  }
  let windowMinutes = 10;
  if (minutes !== undefined && Number.isFinite(minutes)) {
    windowMinutes = Math.max(0, Math.min(10080, Math.floor(minutes)));
  }
  const row = await env.DB.prepare(
    "SELECT COUNT(DISTINCT document_id) AS c FROM delivery_grants WHERE user_id = ? AND created_at > ?",
  )
    .bind(userId, nowIso(-windowMinutes * 60_000))
    .first<{ c: number }>();
  const value = Number(row?.c);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
