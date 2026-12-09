/**
 * Shared runtime types for the Cloudflare Pages Functions API.
 *
 * These types are the contract every route module codes against
 * (contract v5.10). Secrets arrive as bindings / `wrangler pages
 * secret` values or local `.dev.vars` entries and must never be
 * shipped to the client bundle.
 */

export interface Env {
  DB: D1Database;
  LIB: R2Bucket;
  SESSION_SECRET: string;
  ACCESS_CODE_PEPPER: string;
  TURNSTILE_SECRET?: string;
  ENVIRONMENT?: string;
  /** Kill switch for POST /api/track: the exact value '0' disables intake. */
  TRACK_ENABLED?: string;
  /** Pay guard (see payGuard.ts): '1' freezes opens and uploads. */
  PAY_GUARD_LOCK?: string;
  PAY_GUARD_MAX_OPENS_PER_DAY?: string;
  PAY_GUARD_MAX_UPLOADS_PER_DAY?: string;
  PAY_GUARD_MAX_UPLOAD_GB_PER_DAY?: string;
  PAY_GUARD_MAX_STORAGE_GB?: string;
}

export type Role = 'student' | 'council' | 'owner';

export interface Caller {
  userId: string;
  email: string;
  fullName: string;
  role: Role;
  sessionIdHash: string;
}

export type RouteHandler = (ctx: {
  env: Env;
  req: Request;
  url: URL;
  segments: string[];
  waitUntil: (p: Promise<unknown>) => void;
}) => Promise<Response | null>;
