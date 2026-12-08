/**
 * Shared helpers for the EduSphere portal edge functions.
 *
 * Every function returns JSON with CORS headers, uses the service-role
 * client only inside the function runtime, and never logs credentials.
 *
 * CORS: `ALLOWED_ORIGIN` is a comma-separated allowlist. There is no
 * wildcard fallback; when it is unset (or the request Origin is not in
 * the list) no `Access-Control-Allow-Origin` header is sent. Callers
 * should pass the request to `json()` / `handleOptions()` so the
 * origin is resolved per request; that path never depends on shared
 * module state and is safe under concurrent requests in one isolate.
 * `setRequestOrigin()` is retained only for legacy callers that build
 * responses by spreading the exported `corsHeaders` object: it mutates
 * that shared object and a module-level origin, which is not
 * request-safe, so new code must not rely on it.
 *
 * Note on bans: getRole resolves the database role only. It does not look
 * at auth banned_until; functions that must refuse banned callers (for
 * example get-document and staff-admin) perform that check themselves.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

let currentRequestOrigin: string | null = null;

/**
 * Normalizes an origin to its serialized form (scheme://host[:port]) for
 * http/https origins only. Wildcards, the opaque origin "null", origins
 * with credentials, paths, query or fragment, and scheme-less values are
 * rejected (empty string) so a misconfigured allowlist fails closed
 * instead of matching something unintended. Surrounding whitespace and a
 * trailing slash in configuration are ignored (URL parsing), and scheme
 * and host case are normalized, so a configured
 * "https://App.Example.com/" still matches the browser-sent Origin
 * "https://app.example.com".
 */
function normalizeOrigin(value: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed === "*" ||
    trimmed.toLowerCase() === "null"
  ) {
    return "";
  }

  try {
    const url = new URL(trimmed);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== ""
    ) {
      return "";
    }
    if (
      url.search !== "" ||
      url.hash !== "" ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      return "";
    }
    return url.origin.toLowerCase();
  } catch {
    return "";
  }
}

function allowedOrigins(): string[] {
  const configured = (Deno.env.get("ALLOWED_ORIGIN") ?? "")
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
  return [...new Set(configured)];
}

function resolveAllowedOrigin(
  origin: string | null | undefined,
): string | null {
  const allowed = allowedOrigins();
  if (allowed.length === 0) {
    return null;
  }

  const candidate = origin?.trim() ?? "";
  if (candidate) {
    const normalized = normalizeOrigin(candidate);
    return normalized !== "" && allowed.includes(normalized)
      ? normalized
      : null;
  }

  return allowed.length === 1 ? (allowed[0] ?? null) : null;
}

function buildCorsHeaders(
  origin: string | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type, x-device-id, x-session-id",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    // The response varies by Origin; shared caches must key on it so
    // an allow-origin granted to one site is never served to another.
    Vary: "Origin",
  };

  const resolved = resolveAllowedOrigin(origin);
  if (resolved) {
    headers["Access-Control-Allow-Origin"] = resolved;
  }

  return headers;
}

export const corsHeaders: Record<string, string> = buildCorsHeaders(null);

/**
 * Legacy helper for callers still spreading the exported `corsHeaders`
 * object. Prefer passing the request to `json()` / `handleOptions()`,
 * which resolve CORS from that request alone.
 */
export function setRequestOrigin(req: Request): void {
  const origin = req.headers.get("Origin")?.trim() ?? "";
  currentRequestOrigin = origin ? origin : null;

  const resolved = resolveAllowedOrigin(currentRequestOrigin);
  if (resolved) {
    corsHeaders["Access-Control-Allow-Origin"] = resolved;
  } else {
    Reflect.deleteProperty(corsHeaders, "Access-Control-Allow-Origin");
  }
}

function corsHeadersForRequest(req?: Request): Record<string, string> {
  // When a request is supplied, resolve from that request only. In
  // particular, never fall back to the module-level origin left over
  // from a different, concurrent request.
  if (req !== undefined) {
    return buildCorsHeaders(req.headers.get("Origin"));
  }
  return buildCorsHeaders(currentRequestOrigin);
}

export function json(status: number, body: unknown, req?: Request): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeadersForRequest(req),
      // Auth, code-issuing and admin JSON must never be stored by a
      // browser or intermediary cache, whoever the caller is.
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
    },
  });
}

export function handleOptions(req: Request): Response | null {
  if (req.method !== "OPTIONS") {
    return null;
  }
  return new Response(null, {
    headers: {
      ...corsHeadersForRequest(req),
      "Access-Control-Max-Age": "86400",
    },
  });
}

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new Error(`${name} is not configured`);
  }
  return value;
}

export function adminClient(): SupabaseClient {
  return createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    },
  );
}

export function anonClient(): SupabaseClient {
  return createClient(
    requireEnv("SUPABASE_URL"),
    requireEnv("SUPABASE_ANON_KEY"),
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    },
  );
}

export async function getCaller(
  req: Request,
): Promise<{ userId: string; email: string } | null> {
  const authorization = req.headers.get("Authorization")?.trim() ?? "";
  // The auth scheme is case-insensitive and may be followed by any
  // run of spaces/tabs; clients are not all sending exactly "Bearer ".
  const match = /^Bearer[ \t]+(.+)$/i.exec(authorization);
  const token = match?.[1]?.trim() ?? "";
  // A JWT contains no whitespace; anything else is malformed input, not
  // a token with trailing decoration.
  if (!token || /\s/.test(token)) {
    return null;
  }

  try {
    const { data, error } = await adminClient().auth.getUser(token);
    if (error || !data.user) {
      return null;
    }
    return {
      userId: data.user.id,
      email: data.user.email ?? "",
    };
  } catch {
    return null;
  }
}

export async function getRole(
  userId: string,
): Promise<"owner" | "council" | "student" | null> {
  if (!userId) {
    return null;
  }

  try {
    const admin = adminClient();

    const { data: roleData, error: roleError } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();

    // Fail closed: a failed staff lookup must never fall through to
    // the student check, where a stale students row could
    // misclassify a staff account.
    if (roleError) {
      return null;
    }

    if (roleData) {
      const role: unknown = roleData.role;
      return role === "owner" || role === "council" ? role : null;
    }

    // Student iff the students row is active AND its access code is still
    // active and unexpired. `student_access_active` (service role only, see
    // migration 100 and the contract) encodes that rule; edge functions use
    // the service role, which bypasses the RLS helper `is_active_student()`.
    const { data: accessActive, error: accessError } = await admin.rpc(
      "student_access_active",
      { p_user_id: userId },
    );

    return !accessError && accessActive === true ? "student" : null;
  } catch {
    return null;
  }
}
