import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  Bell,
  Bug,
  CalendarDays,
  Eye,
  FileText,
  LogIn,
  RefreshCw,
  Smartphone,
  UserCheck,
  Users,
  UserX,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { getStats } from "@/services/portalApi";
import type { DeviceInfo, DocKind, PortalStats } from "@/types/portal";

const KIND_ITEMS: { kind: DocKind; label: string }[] = [
  { kind: "past_exam", label: "Past exams" },
  { kind: "mock_exam", label: "Mock exams" },
  { kind: "guide", label: "Guides" },
  { kind: "notes", label: "Notes" },
  { kind: "other", label: "Other" },
];

const MAX_RECENT_LOGINS_RENDERED = 50;

const numberFormatter = new Intl.NumberFormat(undefined);

// Untrusted display strings (names, emails, device facts, error text) can
// carry control characters and bidirectional overrides (U+202E and kin)
// that make a value *look* like a different name or email on screen, and
// can be arbitrarily long. Strip the controls, collapse whitespace and
// bound the length before anything reaches the DOM. React already escapes
// the text; this stops visual spoofing and layout abuse, not markup.
const CONTROL_CHARS =
  /[\u0000-\u001f\u007f-‎‏‪-‮⁦-⁩﻿]/g;

function safeDisplay(
  value: string | null | undefined,
  max = 200
): string {
  if (!value) {
    return "";
  }
  const cleaned = value
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= max) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

function formatCount(value: number | null | undefined): string {
  const count = value ?? 0;
  return numberFormatter.format(Number.isFinite(count) ? count : 0);
}

function formatRelativeTime(value: string): string {
  const date = new Date(value);
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) {
    return "—";
  }

  const diffMs = Date.now() - timestamp;
  if (diffMs < 60_000) {
    return "Just now";
  }

  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) {
    return `${minutes} min ago`;
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours} hr ago`;
  }

  const days = Math.floor(hours / 24);
  if (days < 30) {
    return `${days} ${days === 1 ? "day" : "days"} ago`;
  }

  return date.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatAbsoluteTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function getInitials(name: string): string {
  const parts = name
    .trim()
    .slice(0, 80)
    .split(/\s+/)
    .filter(Boolean);
  const initials = parts
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
  return initials || "?";
}

function roleLabel(role: string): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "council":
      return "Council";
    case "student":
      return "Student";
    default:
      return safeDisplay(role, 32);
  }
}

function roleBadgeClass(role: string): string {
  switch (role) {
    case "owner":
      return "border-primary bg-primary text-primary-foreground";
    case "council":
      return "border-secondary bg-secondary text-secondary-foreground";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

function formatDeviceLine(
  device: DeviceInfo | null | undefined
): string | null {
  if (!device) {
    return null;
  }
  const country = safeDisplay(device.country, 16);
  const ip = safeDisplay(device.ip, 64);
  const locationParts: string[] = [];
  if (country) {
    locationParts.push(country);
  }
  if (ip) {
    locationParts.push(ip);
  }
  const location = locationParts.join(" ");
  const parts = [
    safeDisplay(device.browser, 48),
    safeDisplay(device.os, 48),
    safeDisplay(device.device_type, 32),
    location ? location : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(" · ") : null;
}

interface StatCardProps {
  label: string;
  value: number;
  description: string;
  icon: LucideIcon;
  className?: string;
  children?: ReactNode;
}

function StatCard({
  label,
  value,
  description,
  icon: Icon,
  className,
  children,
}: StatCardProps) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-xl border border-border bg-card p-3 sm:p-5",
        className
      )}
    >
      <div className="flex items-start justify-between gap-2 sm:gap-3">
        <p className="min-w-0 break-words text-sm font-medium leading-snug text-muted-foreground">
          {label}
        </p>
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm bg-muted text-muted-foreground"
          aria-hidden="true"
        >
          <Icon className="h-4 w-4" aria-hidden="true" />
        </span>
      </div>
      <p className="mt-3 break-words text-2xl font-semibold leading-tight tabular-nums text-foreground [overflow-wrap:anywhere] sm:text-3xl">
        {formatCount(value)}
      </p>
      <p className="mt-1 break-words text-sm leading-snug text-muted-foreground">
        {description}
      </p>
      {children}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div aria-busy="true" className="min-w-0 max-w-full">
      <p role="status" className="sr-only">
        Loading overview
      </p>
      <div
        className="mt-6 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3"
        aria-hidden="true"
      >
        {Array.from({ length: 11 }).map((_, index) => (
          <div
            key={index}
            className={cn(
              "min-w-0 animate-pulse rounded-xl border border-border bg-card p-3 motion-reduce:animate-none sm:p-5",
              index === 10 && "col-span-2"
            )}
          >
            <div className="h-4 w-24 max-w-full rounded bg-muted" />
            <div className="mt-4 h-8 w-16 max-w-full rounded bg-muted" />
            <div className="mt-3 h-4 w-36 max-w-full rounded bg-muted" />
          </div>
        ))}
      </div>
      <div
        className="mt-6 animate-pulse rounded-xl border border-border bg-card p-4 motion-reduce:animate-none sm:p-5"
        aria-hidden="true"
      >
        <div className="h-5 w-40 max-w-full rounded bg-muted" />
        <div className="mt-4 space-y-3">
          {Array.from({ length: 3 }).map((_, index) => (
            <div key={index} className="flex min-w-0 items-center gap-3">
              <div className="h-10 w-10 shrink-0 rounded-full bg-muted" />
              <div className="min-w-0 flex-1">
                <div className="h-4 w-40 max-w-full rounded bg-muted" />
                <div className="mt-2 h-4 w-56 max-w-full rounded bg-muted" />
              </div>
              <div className="h-6 w-16 shrink-0 rounded-full bg-muted" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface OverviewPanelProps {
  onOpenStudent?: (userId: string, name: string, email: string) => void;
  /**
   * Defence in depth for contract v3.9: the server already excludes owner
   * sign-ins for council callers, but when Council passes this for a
   * non-owner caller, any owner-role row is also filtered client-side so
   * the owner's email can never render in a council session. Owner
   * callers pass false (default) and see the unfiltered list.
   */
  hideOwnerLogins?: boolean;
}

export default function OverviewPanel({
  onOpenStudent,
  hideOwnerLogins = false,
}: OverviewPanelProps) {
  const [stats, setStats] = useState<PortalStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(async (isRefresh: boolean) => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const data = await getStats();
      if (requestRef.current !== requestId) {
        return;
      }
      setStats(data);
    } catch (err) {
      if (requestRef.current !== requestId) {
        return;
      }
      const message =
        err instanceof Error ? safeDisplay(err.message, 240) : "";
      setError(
        message || "We couldn't load the overview. Please try again."
      );
    } finally {
      if (requestRef.current === requestId) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    return () => {
      requestRef.current += 1;
    };
  }, [load]);

  const allRecentLogins = stats?.recent_logins ?? [];
  const recentLogins = (
    hideOwnerLogins
      ? allRecentLogins.filter(
          (entry) => (entry.role ?? "").trim().toLowerCase() !== "owner"
        )
      : allRecentLogins
  ).slice(0, MAX_RECENT_LOGINS_RENDERED);
  const documentsByKind = stats?.documents_by_kind;
  const isBusy = loading || refreshing;
  const refreshIconClassName = cn(
    "h-4 w-4",
    isBusy && "motion-safe:animate-spin"
  );

  return (
    <div className="min-w-0 max-w-full">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 max-w-full">
          <h2 className="text-xl font-semibold">Overview</h2>
          <p className="mt-1 max-w-2xl text-base leading-relaxed text-muted-foreground">
            A quick look at students, sign-ins and library activity.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => void load(true)}
          disabled={isBusy}
          className="min-h-11 shrink-0 self-start sm:self-auto"
        >
          <RefreshCw className={refreshIconClassName} aria-hidden="true" />
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {loading && !stats ? <OverviewSkeleton /> : null}

      {error && !stats ? (
        <div
          role="alert"
          className="mt-6 rounded-xl border border-destructive/40 bg-destructive/10 p-5"
        >
          <h3 className="font-semibold text-foreground">
            Couldn&apos;t load overview
          </h3>
          <p className="mt-1 break-words text-base text-foreground">{error}</p>
          <Button
            type="button"
            onClick={() => void load(false)}
            disabled={isBusy}
            className="mt-4 min-h-11"
          >
            <RefreshCw className={refreshIconClassName} aria-hidden="true" />
            Try again
          </Button>
        </div>
      ) : null}

      {stats ? (
        <>
          {error ? (
            <div
              role="alert"
              className="mt-6 flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <p className="min-w-0 break-words text-base text-foreground">
                {error} Showing the last loaded overview.
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => void load(true)}
                disabled={isBusy}
                className="min-h-11 shrink-0 self-start sm:self-auto"
              >
                Try again
              </Button>
            </div>
          ) : null}

          <div
            className="mt-6 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3"
            aria-busy={refreshing}
          >
            <StatCard
              label="Students total"
              value={stats.students_total}
              description="All registered students"
              icon={Users}
            />
            <StatCard
              label="Active students"
              value={stats.students_active}
              description="Students who can sign in"
              icon={UserCheck}
            />
            <StatCard
              label="Revoked students"
              value={stats.students_revoked}
              description="Students whose access was revoked"
              icon={UserX}
            />
            <StatCard
              label="Logins today"
              value={stats.logins_today}
              description="Successful sign-ins today"
              icon={LogIn}
            />
            <StatCard
              label="Logins in last 7 days"
              value={stats.logins_7d}
              description="Successful sign-ins in the last 7 days"
              icon={Activity}
            />
            <StatCard
              label="Active students in last 7 days"
              value={stats.active_students_7d}
              description="Unique students who signed in"
              icon={CalendarDays}
            />
            <StatCard
              label="Document views in last 7 days"
              value={stats.views_7d}
              description="Document views in the last 7 days"
              icon={Eye}
            />
            <StatCard
              label="Alerts open"
              value={stats.alerts_open ?? 0}
              description="Serious abuse flags in the last 24 hours"
              icon={Bell}
            />
            <StatCard
              label="Client errors (24 h)"
              value={stats.client_errors_24h ?? 0}
              description="Errors reported by the app in the last 24 hours"
              icon={Bug}
            />
            <StatCard
              label="Devices seen"
              value={stats.devices_total ?? 0}
              description="Distinct devices across all sign-ins"
              icon={Smartphone}
            />

            <StatCard
              label="Documents total"
              value={stats.documents_total}
              description="Files in the library, by kind"
              icon={FileText}
              className="col-span-2"
            >
              <dl className="mt-4 divide-y divide-border border-t border-border">
                {KIND_ITEMS.map((item) => (
                  <div
                    key={item.kind}
                    className="flex min-w-0 items-center justify-between gap-3 py-2"
                  >
                    <dt className="min-w-0 break-words text-sm text-muted-foreground">
                      {item.label}
                    </dt>
                    <dd className="shrink-0 text-base font-semibold tabular-nums text-foreground">
                      {formatCount(documentsByKind?.[item.kind] ?? 0)}
                    </dd>
                  </div>
                ))}
              </dl>
            </StatCard>
          </div>

          <section
            aria-labelledby="recent-signins-heading"
            className="mt-6 min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-card"
          >
            <div className="border-b border-border px-4 py-4 sm:px-5">
              <h3
                id="recent-signins-heading"
                className="font-semibold text-foreground"
              >
                Recent sign-ins
              </h3>
              <p className="mt-1 break-words text-base leading-relaxed text-muted-foreground">
                Latest successful sign-ins across students and council.
              </p>
            </div>

            {recentLogins.length === 0 ? (
              <p className="px-4 py-8 text-center text-base text-muted-foreground sm:px-5">
                No sign-ins recorded yet.
              </p>
            ) : (
              <ul className="grid max-w-full min-w-0 gap-3 p-3 sm:block sm:divide-y sm:divide-border sm:p-0">
                {recentLogins.map((entry, index) => {
                  const displayName =
                    safeDisplay(
                      entry.full_name?.trim() ? entry.full_name : entry.email,
                      200
                    ) || "Unknown user";
                  const displayEmail = safeDisplay(entry.email, 254);
                  const role = (entry.role ?? "student").trim().toLowerCase();
                  const deviceLine = formatDeviceLine(entry.device);
                  const userId = entry.user_id;
                  const canOpenActivity = Boolean(
                    userId && role === "student"
                  );
                  return (
                    <li
                      key={`${entry.email}-${entry.logged_at}-${index}`}
                      className="flex max-w-full min-w-0 flex-wrap items-start gap-x-3 gap-y-2 rounded-xl border border-border bg-background/40 p-3 sm:rounded-none sm:border-0 sm:bg-transparent sm:px-5 sm:py-3"
                    >
                      <span
                        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-semibold text-foreground"
                        aria-hidden="true"
                      >
                        {getInitials(displayName)}
                      </span>
                      {canOpenActivity && userId ? (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenStudent?.(userId, displayName, displayEmail);
                          }}
                          aria-label={`View activity for ${displayName}`}
                          className="min-h-11 min-w-0 flex-1 basis-0 touch-manipulation rounded-lg px-1 py-1 text-start transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          <span
                            dir="auto"
                            className="block break-words text-base font-medium leading-snug text-foreground"
                          >
                            {displayName}
                          </span>
                          <span
                            dir="auto"
                            className="block break-all text-sm leading-snug text-muted-foreground"
                          >
                            {displayEmail}
                          </span>
                          {deviceLine ? (
                            <span
                              dir="auto"
                              className="mt-1 block break-words text-sm leading-snug text-muted-foreground"
                            >
                              {deviceLine}
                            </span>
                          ) : null}
                        </button>
                      ) : (
                        <div className="min-w-0 flex-1 basis-0">
                          <p
                            dir="auto"
                            className="break-words text-base font-medium leading-snug text-foreground"
                          >
                            {displayName}
                          </p>
                          <p
                            dir="auto"
                            className="break-all text-sm leading-snug text-muted-foreground"
                          >
                            {displayEmail}
                          </p>
                          {deviceLine ? (
                            <p
                              dir="auto"
                              className="mt-1 break-words text-sm leading-snug text-muted-foreground"
                            >
                              {deviceLine}
                            </p>
                          ) : null}
                        </div>
                      )}
                      <div className="order-3 flex w-full min-w-0 items-center justify-between gap-3 ps-[52px] sm:order-none sm:w-auto sm:shrink-0 sm:flex-col sm:items-end sm:ps-0 lg:flex-row lg:items-center">
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center rounded border px-2 py-1 text-sm font-medium leading-none",
                            roleBadgeClass(role)
                          )}
                        >
                          {roleLabel(role)}
                        </span>
                        <time
                          dateTime={entry.logged_at}
                          title={formatAbsoluteTime(entry.logged_at)}
                          className="shrink-0 whitespace-nowrap text-sm tabular-nums text-muted-foreground"
                        >
                          {formatRelativeTime(entry.logged_at)}
                        </time>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      ) : null}

      {!loading && !stats && !error ? (
        <p className="mt-6 rounded-xl border border-border bg-card p-5 text-base text-muted-foreground">
          No overview data available yet.
        </p>
      ) : null}
    </div>
  );
}
