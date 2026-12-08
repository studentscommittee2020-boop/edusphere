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
