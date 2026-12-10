/**
 * Single Pages Function entry for /api/* (contract v5.1/v5.10).
 * Tries each route module in the contract order; a module returns
 * null for paths that are not its own. Unknown paths are a generic
 * 404; a known path with the wrong method is a 405. Handler errors
 * are funnelled through handleError so no stack, SQL or bound value
 * ever reaches the client. Segments are decoded one at a time and
 * separator/dot/control tricks (%2F, %5C, %2e%2e) are rejected with
 * 404 instead of being reinterpreted as new path structure.
 */
import type { Env, RouteHandler } from '../_lib/env';
import { handleError, json } from '../_lib/http';
import { handle as auth } from '../_lib/routes/auth';
import { handle as track } from '../_lib/routes/track';
import { handle as terms } from '../_lib/routes/terms';
import { handle as documents } from '../_lib/routes/documents';
import { handle as staffDocuments } from '../_lib/routes/staffDocuments';
import { handle as staffReissue } from '../_lib/routes/staffReissue';
import { handle as staffPeople } from '../_lib/routes/staffPeople';
import { handle as staffInsights } from '../_lib/routes/staffInsights';
import { handle as staffStorage } from '../_lib/routes/staffStorage';
import { handle as staffSecurity } from '../_lib/routes/staffSecurity';

const HANDLERS: readonly RouteHandler[] = [
  auth, track, terms, documents, staffDocuments, staffReissue, staffPeople, staffInsights, staffStorage, staffSecurity,
];

type KnownRoute = { parts: readonly string[]; methods: readonly string[] };

/** '*' matches exactly one non-empty segment (an id). */
const KNOWN_ROUTES: readonly KnownRoute[] = [
  { parts: ['auth', 'signin'], methods: ['POST'] },
  { parts: ['auth', 'signout'], methods: ['POST'] },
  { parts: ['me'], methods: ['GET'] },
  { parts: ['auth', 'me'], methods: ['GET'] },
  { parts: ['track'], methods: ['POST'] },
  { parts: ['terms'], methods: ['GET'] },
  { parts: ['terms', 'accept'], methods: ['POST'] },
  { parts: ['documents'], methods: ['GET'] },
  { parts: ['courses'], methods: ['GET'] },
  { parts: ['documents', 'grant'], methods: ['POST'] },
  { parts: ['documents', 'open'], methods: ['POST'] },
  { parts: ['staff', 'documents'], methods: ['POST'] },
  { parts: ['staff', 'documents', '*'], methods: ['DELETE', 'PATCH'] },
  { parts: ['staff', 'students'], methods: ['GET'] },
  { parts: ['staff', 'students', '*', 'status'], methods: ['POST'] },
  { parts: ['staff', 'students', '*', 'reset-devices'], methods: ['POST'] },
  { parts: ['staff', 'students', '*', 'resend-code'], methods: ['POST'] },
  { parts: ['staff', 'codes'], methods: ['GET', 'POST'] },
  { parts: ['staff', 'codes', 'batch'], methods: ['POST'] },
  { parts: ['staff', 'codes', '*', 'active'], methods: ['POST'] },
  { parts: ['staff', 'codes', '*', 'regenerate'], methods: ['POST'] },
  { parts: ['staff', 'council'], methods: ['GET'] },
  { parts: ['staff', 'stats'], methods: ['GET'] },
  { parts: ['staff', 'activity'], methods: ['GET'] },
  { parts: ['staff', 'devices', '*'], methods: ['GET'] },
  { parts: ['staff', 'abuse-flags'], methods: ['GET'] },
  { parts: ['staff', 'pay-guard'], methods: ['GET'] },
  { parts: ['staff', 'storage'], methods: ['GET'] },
  { parts: ['staff', 'storage', 'review'], methods: ['GET'] },
  { parts: ['staff', 'storage', 'uploads'], methods: ['POST'] },
  { parts: ['staff', 'storage', 'uploads', '*'], methods: ['POST'] },
  { parts: ['staff', 'storage', '*'], methods: ['GET', 'POST', 'DELETE'] },
  { parts: ['staff', 'storage', '*', 'download'], methods: ['GET'] },
  { parts: ['staff', 'storage', '*', 'links'], methods: ['POST'] },
  { parts: ['staff', 'storage', '*', 'links', '*'], methods: ['DELETE'] },
  { parts: ['staff', 'storage', '*', 'links', '*', 'reviewed'], methods: ['POST'] },
  { parts: ['staff', 'error-summary'], methods: ['GET'] },
  { parts: ['staff', 'security'], methods: ['GET'] },
  { parts: ['staff', 'security', 'totp', 'setup'], methods: ['POST'] },
  { parts: ['staff', 'security', 'totp', 'enable'], methods: ['POST'] },
  { parts: ['staff', 'security', 'password'], methods: ['POST'] },
  { parts: ['owner', 'council'], methods: ['POST'] },
  { parts: ['owner', 'council', '*'], methods: ['DELETE'] },
  { parts: ['owner', 'council', '*', 'reset-password'], methods: ['POST'] },
];

interface PagesRequestContext {
  request?: Request;
  req?: Request;
  env?: Env;
  params?: Record<string, string | string[]>;
  waitUntil?: (promise: Promise<unknown>) => void;
  [key: string]: unknown;
}

function matchesKnownRoute(segments: readonly string[]): KnownRoute | null {
  for (const route of KNOWN_ROUTES) {
    if (route.parts.length !== segments.length) continue;
    let matches = true;
    for (let i = 0; i < route.parts.length; i += 1) {
      const expected = route.parts[i] ?? '';
      const actual = segments[i] ?? '';
      if (expected !== '*' && expected !== actual) {
        matches = false;
        break;
      }
    }
    if (matches) return route;
  }
  return null;
}

function parseSegments(url: URL): string[] | null {
  const path = url.pathname;
  if (path === '/api') return [];
  if (!path.startsWith('/api/')) return null;
  const rawSegments = path.slice(5).split('/').filter((s) => s.length > 0);
  if (rawSegments.length > 8) return null;
  const segments: string[] = [];
  for (const raw of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (
      !decoded || decoded === '.' || decoded === '..' ||
      /[\\/\u0000-\u001F\u007F]/.test(decoded)
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
}

export async function onRequest(ctx: PagesRequestContext): Promise<Response> {
  const req = ctx.request ?? ctx.req;
  const env = ctx.env;
  if (!req || !env) return json(404, { error: 'Not found.' });

  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return json(404, { error: 'Not found.' });
  }
  const segments = parseSegments(url);
  if (segments === null) return json(404, { error: 'Not found.' });

  const waitUntil = (promise: Promise<unknown>): void => {
    try {
      ctx.waitUntil?.(promise);
    } catch {
      // A broken waitUntil double must never break the request.
    }
  };

  try {
    for (const handler of HANDLERS) {
      const result = await handler({ env, req, url, segments, waitUntil });
      if (result !== null) return result;
    }
  } catch (error) {
    return handleError(error);
  }

  const known = matchesKnownRoute(segments);
  if (known !== null && !known.methods.includes(req.method.toUpperCase())) {
    return json(405, { error: 'Method not allowed' });
  }
  return json(404, { error: 'Not found.' });
}
