// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import { HttpError } from '../http';
import {
  LOCKED_MESSAGE,
  OPEN_BLOCKED_MESSAGE,
  UPLOAD_BLOCKED_MESSAGE,
  assertPayGuard,
  getPayGuardStatus,
  readLimits,
} from '../payGuard';

const GIB = 1024 * 1024 * 1024;

interface Usage {
  opens: number;
  uploads: number;
  uploadBytes: number;
  storage: number;
}

function makeEnv(usage: Usage, extra: Record<string, string> = {}, fail = false): { env: Env; reads: () => number } {
  let batches = 0;
  const stmt = { bind: () => stmt };
  const DB = {
    prepare: () => stmt,
    batch: async () => {
      batches += 1;
      if (fail) throw new Error('d1 down');
      return [
        { results: [{ n: usage.opens }] },
        { results: [{ n: usage.uploads, bytes: usage.uploadBytes }] },
        { results: [{ bytes: usage.storage }] },
      ];
    },
  };
  return { env: { DB, ...extra } as unknown as Env, reads: () => batches };
}

async function status(promise: Promise<void>): Promise<number | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof HttpError) return error.status;
    throw error;
  }
}

const idle: Usage = { opens: 0, uploads: 0, uploadBytes: 0, storage: 0 };

describe('pay guard', () => {
  it('lets normal traffic through', async () => {
    const { env } = makeEnv(idle);
    expect(await status(assertPayGuard(env, 'open'))).toBeNull();
    expect(await status(assertPayGuard(env, 'upload', 1_000_000))).toBeNull();
  });

  it('blocks opens at the daily ceiling with a 503', async () => {
    const { env } = makeEnv({ ...idle, opens: 300_000 });
    let thrown: HttpError | null = null;
    try {
      await assertPayGuard(env, 'open');
    } catch (error) {
      if (error instanceof HttpError) thrown = error;
    }
    expect(thrown?.status).toBe(503);
    expect(thrown?.message).toBe(OPEN_BLOCKED_MESSAGE);
  });

  it('honours a lower ceiling set by variable', async () => {
    const { env } = makeEnv({ ...idle, opens: 10 }, { PAY_GUARD_MAX_OPENS_PER_DAY: '10' });
    expect(await status(assertPayGuard(env, 'open'))).toBe(503);
  });

  it('counts opens it allowed between cache refreshes', async () => {
    const { env, reads } = makeEnv({ ...idle, opens: 8 }, { PAY_GUARD_MAX_OPENS_PER_DAY: '10' });
    expect(await status(assertPayGuard(env, 'open'))).toBeNull(); // 9
    expect(await status(assertPayGuard(env, 'open'))).toBeNull(); // 10
    expect(await status(assertPayGuard(env, 'open'))).toBe(503);
    expect(reads()).toBe(1);
  });

  it('blocks uploads over the storage, byte and count ceilings', async () => {
    expect(await status(assertPayGuard(makeEnv({ ...idle, storage: 8 * GIB - 100 }).env, 'upload', 200))).toBe(503);
    expect(await status(assertPayGuard(makeEnv({ ...idle, uploadBytes: 3 * GIB - 100 }).env, 'upload', 200))).toBe(503);
    expect(await status(assertPayGuard(makeEnv({ ...idle, uploads: 300 }).env, 'upload', 10))).toBe(503);
    let message = '';
    try {
      await assertPayGuard(makeEnv({ ...idle, uploads: 300 }).env, 'upload', 10);
    } catch (error) {
      if (error instanceof HttpError) message = error.message;
    }
    expect(message).toBe(UPLOAD_BLOCKED_MESSAGE);
  });

  it('a manual lock freezes both actions', async () => {
    const { env } = makeEnv(idle, { PAY_GUARD_LOCK: '1' });
    let message = '';
    try {
      await assertPayGuard(env, 'open');
    } catch (error) {
      if (error instanceof HttpError) message = error.message;
    }
    expect(message).toBe(LOCKED_MESSAGE);
    expect(await status(assertPayGuard(env, 'upload', 1))).toBe(503);
  });

  it('does not block students when usage cannot be read', async () => {
    const { env } = makeEnv(idle, {}, true);
    expect(await status(assertPayGuard(env, 'open'))).toBeNull();
  });

  it('ignores nonsense limit values', () => {
    const limits = readLimits({ PAY_GUARD_MAX_OPENS_PER_DAY: 'abc', PAY_GUARD_MAX_STORAGE_GB: '-4' } as unknown as Env);
    expect(limits.maxOpensPerDay).toBe(300_000);
    expect(limits.maxStorageBytes).toBe(8 * GIB);
  });

  it('reports state and percentages for the status endpoint', async () => {
    const warn = await getPayGuardStatus(makeEnv({ ...idle, opens: 255_000 }).env);
    expect(warn.state).toBe('warning');
    expect(warn.percent.opens).toBe(85);
    const full = await getPayGuardStatus(makeEnv({ ...idle, storage: 9 * GIB }).env);
    expect(full.state).toBe('locked');
    const ok = await getPayGuardStatus(makeEnv(idle).env);
    expect(ok.state).toBe('ok');
  });
  it('staff storage ignores the daily caps and only checks total storage', async () => {
    const busy = makeEnv({ ...idle, uploads: 5000, uploadBytes: 50 * GIB, opens: 100_000 }).env;
    expect(await status(assertPayGuard(busy, 'storage', 200 * 1024 * 1024))).toBeNull();
    const nearlyFull = makeEnv({ ...idle, storage: 8 * GIB - 100 }).env;
    expect(await status(assertPayGuard(nearlyFull, 'storage', 200))).toBe(503);
    const locked = makeEnv(idle, { PAY_GUARD_LOCK: '1' }).env;
    expect(await status(assertPayGuard(locked, 'storage', 1))).toBe(503);
    const raised = makeEnv({ ...idle, storage: 12 * GIB }, { PAY_GUARD_MAX_STORAGE_GB: '40' }).env;
    expect(await status(assertPayGuard(raised, 'storage', 1_000_000))).toBeNull();
  });
});
