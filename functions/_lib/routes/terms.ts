// GET /api/terms, POST /api/terms/accept. The current terms version
// is 'v1' (bump CURRENT_TERMS_VERSION to force re-acceptance).
// Acceptance is recorded with the connecting IP (cf-connecting-ip
// only, validated as an IP literal) and the client device id
// (safe-id charset only), idempotently on (user_id, version).
// Only an active student may accept; staff are exempt and refused.
// There is no client-write path to terms_acceptances other than here.

import type { RouteHandler } from '../env';
import { assertSameSiteWrite, clientIp, fail, handleError, json, readJson } from '../http';
import { requireCaller } from '../auth';
import { cleanIp, cleanText, deviceFromRequest } from '../device';

const CURRENT_TERMS_VERSION = 'v1';
const MAX_BODY_BYTES = 8 * 1024;

type AcceptanceRow = { user_id: string };

const SAFE_DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function safeDeviceId(value: unknown): string | null {
  const cleaned = cleanText(value, 64);
  return cleaned && SAFE_DEVICE_ID_PATTERN.test(cleaned) ? cleaned : null;
}

function headerDeviceId(req: Request, client: unknown): string | null {
  try { return deviceFromRequest(req, client).device_id; } catch { return null; }
}

export const handle: RouteHandler = async (ctx) => {
  const { env, req, segments } = ctx;
  if (segments[0] !== 'terms' || segments.length > 2) return null;
  const isAccept = segments.length === 2 && segments[1] === 'accept';
  if (segments.length === 2 && !isAccept) return null;

  if (!isAccept) {
    if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
    try {
      const caller = await requireCaller(env, req);
      const row = await env.DB.prepare(
        'SELECT user_id FROM terms_acceptances WHERE user_id = ? AND version = ? LIMIT 1',
      ).bind(caller.userId, CURRENT_TERMS_VERSION).first<AcceptanceRow>();
      return json(200, { version: CURRENT_TERMS_VERSION, accepted: row !== null });
    } catch (error) {
      return handleError(error);
    }
  }

  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
  try {
    assertSameSiteWrite(req);
    const caller = await requireCaller(env, req);
    if (caller.role !== 'student') fail(403, 'Only students accept the terms.');

    const body = await readJson(req, MAX_BODY_BYTES);
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    if (version !== CURRENT_TERMS_VERSION) fail(400, 'Invalid terms version.');

    const deviceId =
      safeDeviceId(body.device) ??
      safeDeviceId(body.device_id) ??
      headerDeviceId(req, body.client);
    const ip = cleanIp(clientIp(req));

    await env.DB.prepare(
      'INSERT INTO terms_acceptances (user_id, version, accepted_at, ip, device_id) ' +
        'VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, version) DO NOTHING',
    ).bind(caller.userId, CURRENT_TERMS_VERSION, new Date().toISOString(), ip, deviceId).run();

    return json(200, { ok: true, version: CURRENT_TERMS_VERSION, accepted: true });
  } catch (error) {
    return handleError(error);
  }
};
