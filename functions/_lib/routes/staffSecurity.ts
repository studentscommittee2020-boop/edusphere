/**
 * Account security for owner and council: authenticator-app two-factor and a protected password change.
 * A password can be changed only (1) from a device this account has signed in from before, (2) with the
 * current password and (3) with a fresh authenticator code. Every other session of the account is then ended.
 */
import type { Env, RouteHandler } from '../env';
import { assertSameSiteWrite, fail, handleError, HttpError, json, readJson } from '../http';
import { registerAttempt, requireCaller } from '../auth';
import { logActivity } from '../activity';
import { deviceFromRequest } from '../device';
import { hashPassword, verifyPassword } from '../crypto';
import { decryptSecret, encryptSecret, newTotpSecret, otpauthUri, verifyTotp } from '../totp';

type RouteCtx = Parameters<RouteHandler>[0];
const nowIso = (): string => new Date().toISOString();
const MIN_PASSWORD = 12;
const MAX_PASSWORD = 200;

interface TotpRow { secret_enc: string; enabled: number; last_counter: number }

async function totpRow(env: Env, userId: string): Promise<TotpRow | null> {
  return env.DB.prepare('SELECT secret_enc, enabled, last_counter FROM staff_totp WHERE user_id = ?').bind(userId).first<TotpRow>();
}

/** The device must have a login record for this account that is older than the current session. */
async function deviceSignedInBefore(env: Env, userId: string, deviceId: string | null, sessionIdHash: string): Promise<boolean> {
  if (!deviceId) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS found FROM login_events
       WHERE user_id = ? AND device_id = ?
         AND logged_at < (SELECT created_at FROM sessions WHERE id_hash = ?)
       LIMIT 1`,
  ).bind(userId, deviceId, sessionIdHash).first<{ found: number }>();
  return !!row;
}

async function audit(env: Env, req: Request, userId: string, action: string): Promise<void> {
  await logActivity(env, [{ event: 'staff_action', user_id: userId, detail: { action }, device: deviceFromRequest(req) }]);
}

async function handleStatus(ctx: RouteCtx): Promise<Response> {
  const caller = await requireCaller(ctx.env, ctx.req, ['council', 'owner']);
  const row = await totpRow(ctx.env, caller.userId);
  const device = deviceFromRequest(ctx.req);
  const known = await deviceSignedInBefore(ctx.env, caller.userId, device.device_id, caller.sessionIdHash);
  return json(200, { totp_enabled: !!row?.enabled, totp_pending: !!row && !row.enabled, device_recognised: known });
}

async function handleSetup(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  const existing = await totpRow(env, caller.userId);
  if (existing?.enabled) return json(409, { error: 'Two-factor is already on. Ask the owner to reset it.' });
  const secret = newTotpSecret();
  const enc = await encryptSecret(env, secret);
  await env.DB.prepare(
    `INSERT INTO staff_totp (user_id, secret_enc, enabled, last_counter, created_at) VALUES (?, ?, 0, 0, ?)
       ON CONFLICT(user_id) DO UPDATE SET secret_enc = excluded.secret_enc, enabled = 0, last_counter = 0, created_at = excluded.created_at`,
  ).bind(caller.userId, enc, nowIso()).run();
  return json(200, { secret, otpauth_uri: otpauthUri(caller.email, secret) });
}

async function handleEnable(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  const body = await readJson(req);
  const row = await totpRow(env, caller.userId);
  if (!row || row.enabled) return json(409, { error: 'Start the two-factor setup first.' });
  if (!(await registerAttempt(env, `totp-enable|${caller.userId}`, 10, 3600))) return json(429, { error: 'Too many attempts. Try again later.' });
  const counter = await verifyTotp(await decryptSecret(env, row.secret_enc), String(body.code ?? ''), row.last_counter);
  if (counter === null) return json(400, { error: 'That code is not right. Check the time on your phone and try the next code.' });
  await env.DB.prepare('UPDATE staff_totp SET enabled = 1, last_counter = ?, enabled_at = ? WHERE user_id = ?').bind(counter, nowIso(), caller.userId).run();
  await audit(env, req, caller.userId, 'totp_enabled');
  return json(200, { ok: true });
}

async function handlePassword(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  const body = await readJson(req);
  const current = typeof body.current_password === 'string' ? body.current_password : '';
  const next = typeof body.new_password === 'string' ? body.new_password : '';
  if (!current || next.length < MIN_PASSWORD || next.length > MAX_PASSWORD || next === current || next !== next.trim()) {
    return json(400, { error: `The new password must be ${MIN_PASSWORD}+ characters, different from the old one, with no space at the start or end.` });
  }
  if (!(await registerAttempt(env, `pwchange|${caller.userId}`, 5, 3600))) return json(429, { error: 'Too many attempts. Try again in an hour.' });

  const device = deviceFromRequest(req);
  if (!(await deviceSignedInBefore(env, caller.userId, device.device_id, caller.sessionIdHash))) {
    await audit(env, req, caller.userId, 'password_change_refused_new_device');
    return json(403, { error: 'For safety the password can only be changed from a device this account has signed in from before. Sign in again from this device later, or use a known device.', code: 'new_device' });
  }
  const row = await totpRow(env, caller.userId);
  if (!row?.enabled) return json(403, { error: 'Turn on two-factor first, then change the password.', code: 'totp_required' });

  const user = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(caller.userId).first<{ password_hash: string | null }>();
  if (!user?.password_hash || !(await verifyPassword(current, user.password_hash))) {
    await audit(env, req, caller.userId, 'password_change_bad_current');
    return json(403, { error: 'The current password or the code is wrong.', code: 'bad_credentials' });
  }
  const counter = await verifyTotp(await decryptSecret(env, row.secret_enc), String(body.code ?? ''), row.last_counter);
  if (counter === null) {
    await audit(env, req, caller.userId, 'password_change_bad_code');
    return json(403, { error: 'The current password or the code is wrong.', code: 'bad_credentials' });
  }
  const hash = await hashPassword(next);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, caller.userId),
    env.DB.prepare('UPDATE staff_totp SET last_counter = ? WHERE user_id = ?').bind(counter, caller.userId),
    env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id_hash <> ?').bind(nowIso(), caller.userId, caller.sessionIdHash),
  ]);
  await audit(env, req, caller.userId, 'password_changed');
  return json(200, { ok: true });
}

export const handle: RouteHandler = async (ctx) => {
  try {
    const s = ctx.segments;
    if (s[0] !== 'staff' || s[1] !== 'security') return null;
    const m = ctx.req.method;
    if (s.length === 2 && m === 'GET') return await handleStatus(ctx);
    if (s.length === 4 && s[2] === 'totp' && s[3] === 'setup' && m === 'POST') return await handleSetup(ctx);
    if (s.length === 4 && s[2] === 'totp' && s[3] === 'enable' && m === 'POST') return await handleEnable(ctx);
    if (s.length === 3 && s[2] === 'password' && m === 'POST') return await handlePassword(ctx);
    return fail(404, 'Not found.');
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('staff_security_unhandled');
    return handleError(error);
  }
};
