import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushTracker, track } from "@/lib/tracker";
import { getTermsStatus } from "@/services/portalApi";
import { getMockSession, onMockSessionChange } from "@/services/portalMock";
import type { Role, TermsStatus } from "@/types/portal";

/**
 * The signed-in user as the portal UI sees it.
 *
 * Real mode derives this from `GET /api/me` (CONTRACT v5.4), which
 * returns `{ role, email, full_name }`; the session itself lives in
 * the HttpOnly `es_session` cookie and is never readable from
 * JavaScript. `id` is the server-supplied user id when the payload
 * carries one (`user_id`/`id`), otherwise the account email, which is
 * stable for the signed-in account and is what sequence guards below
 * compare. `email` keeps the previous optional-string shape callers
 * were written against; `full_name` is the display name.
 */
export interface AuthUser {
  id: string;
  email: string | undefined;
  full_name: string | null;
  aud: string;
  role: string;
  app_metadata: Readonly<Record<string, unknown>>;
  user_metadata: {
    full_name?: string;
    name?: string;
  };
  created_at: string;
  updated_at: string;
}

export type PortalAuthUser = AuthUser;
export type SessionUser = AuthUser;

export interface AuthContextValue {
  user: AuthUser | null;
  role: Role | null;
  isStudent: boolean;
  isCouncil: boolean;
  isOwner: boolean;
  isStaff: boolean;
  fullName: string | null;
  email: string | null;
  isLoading: boolean;
  /** Current terms version for students; null for staff and signed-out users. */
  termsVersion: string | null;
  /**
   * Whether the signed-in student has accepted the current terms. `null`
   * means the status is not known yet (still loading, or the lookup failed
   * and `termsError` explains why). Staff are exempt and report `true`.
   */
  termsAccepted: boolean | null;
  isTermsLoading: boolean;
  termsError: string | null;
  refreshTerms: () => Promise<void>;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const isMockMode: boolean = import.meta.env.VITE_PORTAL_MOCK === "1";
const DEVICE_WARNING_STORAGE_KEY = "es_device_warning";

interface MockSessionInfo {
  userId: string;
  email: string | null;
  fullName: string | null;
  role: Role;
}

interface MeInfo {
  role: Role;
  email: string | null;
  fullName: string | null;
  identity: string;
}

function isRole(value: unknown): value is Role {
  return value === "student" || value === "council" || value === "owner";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function pickString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function parseTermsStatus(value: unknown): TermsStatus | null {
  const record = asRecord(value);
  if (!record) return null;

  const version: unknown = record.version;
  const accepted: unknown = record.accepted;
  if (typeof version !== "string" || !version.trim()) return null;
  if (typeof accepted !== "boolean") return null;

  return { version: version.trim(), accepted };
}

function parseMeResponse(value: unknown): MeInfo | null {
  const record = asRecord(value);
  if (!record) return null;

  const roleCandidate: unknown = record.role;
  if (!isRole(roleCandidate)) return null;

  const email = pickString(record.email);
  const fullName = pickString(record.full_name, record.fullName, record.name);
  const identity =
    pickString(record.user_id, record.id, record.sub) ??
    (email !== null ? email.toLowerCase() : "signed-in-user");

  return { role: roleCandidate, email, fullName, identity };
}

function makeAuthUser(info: {
  id: string;
  email: string | null;
  fullName: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}): AuthUser {
  const now = new Date().toISOString();
  return {
    id: info.id,
    email: info.email ?? undefined,
    full_name: info.fullName,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: info.fullName
      ? { full_name: info.fullName, name: info.fullName }
      : {},
    created_at: info.createdAt ?? now,
    updated_at: info.updatedAt ?? now,
  };
}

function extractMockSession(raw: unknown): MockSessionInfo | null {
  const session = asRecord(raw);
  if (!session) return null;

  const nestedUser = asRecord(session.user);
  const roleCandidate =
    session.role ?? session.user_role ?? nestedUser?.role ?? nestedUser?.user_role;
  if (!isRole(roleCandidate)) return null;

  const userId =
    pickString(
      nestedUser?.id,
      nestedUser?.user_id,
      nestedUser?.userId,
      session.user_id,
      session.userId,
      session.id,
      session.sub,
    ) ?? "mock-user";
  const email = pickString(nestedUser?.email, session.email);
  const fullName = pickString(
    nestedUser?.full_name,
    nestedUser?.fullName,
    nestedUser?.name,
    session.full_name,
    session.fullName,
    session.name,
  );

  return { userId, email, fullName, role: roleCandidate };
}

function makeMockUser(info: MockSessionInfo): AuthUser {
  return makeAuthUser({
    id: info.userId,
    email: info.email,
    fullName: info.fullName,
  });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [role, setRole] = useState<Role | null>(null);
  const [fullName, setFullName] = useState<string | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [termsVersion, setTermsVersion] = useState<string | null>(null);
  const [termsAccepted, setTermsAccepted] = useState<boolean | null>(null);
  const [isTermsLoading, setIsTermsLoading] = useState(true);
  const [termsError, setTermsError] = useState<string | null>(null);
  const resolutionSeq = useRef(0);
  const termsSeqRef = useRef(0);
  // Identity key of the last account we successfully resolved (user id
  // when the server sends one, otherwise the account email). Used to
  // drop a previous account's role immediately when a different
  // account signs in, instead of showing the old role while the new
  // lookup is in flight.
  const identityRef = useRef<string | null>(null);

  const clearTermsState = useCallback((loading: boolean) => {
    // Invalidates any terms lookup still in flight for the old identity.
    termsSeqRef.current += 1;
    setTermsVersion(null);
    setTermsAccepted(null);
    setTermsError(null);
    setIsTermsLoading(loading);
  }, []);

  const clearState = useCallback(() => {
    identityRef.current = null;
    setUser(null);
    setRole(null);
    setFullName(null);
    setEmail(null);
    clearTermsState(false);
  }, [clearTermsState]);

  const fetchTermsStatusForUser = useCallback(
    async (identityKey: string): Promise<void> => {
      const seq = (termsSeqRef.current += 1);
      setIsTermsLoading(true);
      setTermsError(null);

      try {
        const status = parseTermsStatus(await getTermsStatus());
        if (seq !== termsSeqRef.current || identityRef.current !== identityKey) {
          return;
        }
        if (!status) {
          throw new Error("Invalid terms status response");
        }
        setTermsVersion(status.version);
        setTermsAccepted(status.accepted);
        setTermsError(null);
      } catch {
        if (seq !== termsSeqRef.current || identityRef.current !== identityKey) {
          return;
        }
        // Keep any previously verified accepted/version values: a transient
        // refresh failure must not bounce an already-accepted student back
        // to /terms. On a first load those values are still null, so the
        // guard fails closed and shows its retry panel instead of the
        // protected page.
        setTermsError(
          "We could not check the terms status. Please try again.",
        );
      } finally {
        if (seq === termsSeqRef.current && identityRef.current === identityKey) {
          setIsTermsLoading(false);
        }
      }
    },
    [],
  );

  const refreshTerms = useCallback(async (): Promise<void> => {
    const identityKey = identityRef.current;
    if (!identityKey) {
      setIsTermsLoading(false);
      return;
    }
    if (role !== "student") {
      return;
    }
    await fetchTermsStatusForUser(identityKey);
  }, [fetchTermsStatusForUser, role]);

  const applyMockSession = useCallback(
    (raw: unknown) => {
      const info = extractMockSession(raw);
      if (!info) {
        clearState();
      } else {
        const previousIdentity = identityRef.current;
        identityRef.current = info.userId;
        setUser(makeMockUser(info));
        setRole(info.role);
        setFullName(info.fullName);
        setEmail(info.email);

        if (info.role === "student") {
          if (previousIdentity !== info.userId) {
            setTermsVersion(null);
            setTermsAccepted(null);
            setTermsError(null);
            setIsTermsLoading(true);
          }
          void fetchTermsStatusForUser(info.userId);
        } else {
          // Staff are exempt from the student terms gate.
          termsSeqRef.current += 1;
          setTermsVersion(null);
          setTermsAccepted(true);
          setTermsError(null);
          setIsTermsLoading(false);
        }
      }
      setIsLoading(false);
    },
    [clearState, fetchTermsStatusForUser],
  );

  const resolveFromMe = useCallback(async (): Promise<void> => {
    const seq = ++resolutionSeq.current;

    let response: Response;
    try {
      response = await fetch("/api/me", {
        credentials: "same-origin",
        headers: { "X-Requested-With": "portal" },
      });
    } catch {
      // A network failure is not evidence the account is signed out.
      // Keep any previously verified identity for this same user.
      if (seq !== resolutionSeq.current) return;
      setIsLoading(false);
      if (identityRef.current === null) {
        setIsTermsLoading(false);
      }
      return;
    }
    if (seq !== resolutionSeq.current) return;

    if (response.status === 401) {
      // No valid session cookie: signed out, whatever we showed before.
      clearState();
      setIsLoading(false);
      return;
    }
    if (!response.ok) {
      // A 5xx from /api/me is transient, not a sign-out.
      setIsLoading(false);
      if (identityRef.current === null) {
        setIsTermsLoading(false);
      }
      return;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      if (seq !== resolutionSeq.current) return;
      setIsLoading(false);
      if (identityRef.current === null) {
        setIsTermsLoading(false);
      }
      return;
    }
    if (seq !== resolutionSeq.current) return;

    const me = parseMeResponse(payload);
    if (!me) {
      // A 200 with no usable role is a contract violation; fail closed
      // to the signed-out state rather than guessing a role.
      clearState();
      setIsLoading(false);
      return;
    }

    const previousIdentity = identityRef.current;
    if (previousIdentity !== null && previousIdentity !== me.identity) {
      // A different account is becoming active: never keep showing the
      // previous account's role or terms state while its replacement
      // is being looked up.
      termsSeqRef.current += 1;
      setUser(null);
      setRole(null);
      setFullName(null);
      setEmail(null);
      setTermsVersion(null);
      setTermsAccepted(null);
      setTermsError(null);
      setIsTermsLoading(me.role === "student");
    }

    identityRef.current = me.identity;
    const record = asRecord(payload);
    setUser(
      makeAuthUser({
        id: me.identity,
        email: me.email,
        fullName: me.fullName,
        createdAt: pickString(record?.created_at),
        updatedAt: pickString(record?.updated_at),
      }),
    );
    setRole(me.role);
    setEmail(me.email);
    setFullName(me.fullName);
    setIsLoading(false);

    if (me.role === "student") {
      // The terms guard in App.tsx waits for this lookup instead of
      // flashing the library (or bouncing to /terms) prematurely.
      await fetchTermsStatusForUser(me.identity);
    } else {
      // Staff are exempt from the student terms gate.
      termsSeqRef.current += 1;
      setTermsVersion(null);
      setTermsAccepted(true);
      setTermsError(null);
      setIsTermsLoading(false);
    }
  }, [clearState, fetchTermsStatusForUser]);

  const refresh = useCallback(async () => {
    if (isMockMode) {
      applyMockSession(getMockSession());
      return;
    }
    await resolveFromMe();
  }, [applyMockSession, resolveFromMe]);

  const signOut = useCallback(async () => {
    resolutionSeq.current += 1;
    termsSeqRef.current += 1;

    // A device warning belongs to the account that earned it; never leak
    // it into the next account sharing this browser and tab session.
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.removeItem(DEVICE_WARNING_STORAGE_KEY);
      }
    } catch {
      // Storage can be unavailable in restricted browsing contexts.
    }

    // Queue the logout event and give it a bounded chance to reach the
    // server while the session cookie is still valid. The track
    // endpoint accepts logout only from authenticated callers, so
    // discarding the session first would silently reclassify it as
    // anonymous and drop it. The bound keeps a dead network from
    // hanging sign-out.
    if (identityRef.current !== null) {
      try {
        track({ event: "logout" });
      } catch {
        // Tracking must never prevent sign-out.
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          flushTracker().catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => resolve(), 2000);
          }),
        ]);
      } catch {
        // Sign-out proceeds regardless of tracking outcome.
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
      }
    }

    try {
      const portalApi = await import("@/services/portalApi");
      await portalApi.logout();
    } catch {
      // The server-side session may already be gone or unreachable;
      // local state is cleared below either way so the UI leaves
      // protected routes and a stale cookie cannot resurrect it.
    } finally {
      clearState();
      setIsLoading(false);
    }
  }, [clearState]);

  useEffect(() => {
    if (isMockMode) {
      try {
        applyMockSession(getMockSession());
      } catch {
        clearState();
        setIsLoading(false);
      }
      const unsubscribe: unknown = onMockSessionChange((session: unknown) => {
        applyMockSession(session);
      });
      return () => {
        if (typeof unsubscribe === "function") {
          (unsubscribe as () => void)();
          return;
        }
        const record = asRecord(unsubscribe);
        const unsubscribeFn = record?.unsubscribe;
        if (typeof unsubscribeFn === "function") {
          (unsubscribeFn as () => void).call(record);
        }
      };
    }

    void resolveFromMe();
    return () => {
      // Invalidate any resolution still in flight for this mount.
      resolutionSeq.current += 1;
      termsSeqRef.current += 1;
    };
  }, [applyMockSession, clearState, resolveFromMe]);

  const value: AuthContextValue = {
    user,
    role,
    isStudent: role === "student",
    isCouncil: role === "council",
    isOwner: role === "owner",
    isStaff: role === "council" || role === "owner",
    fullName,
    email,
    isLoading,
    termsVersion,
    termsAccepted,
    isTermsLoading,
    termsError,
    refreshTerms,
    refresh,
    signOut,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <AuthProvider>");
  }
  return ctx;
}
