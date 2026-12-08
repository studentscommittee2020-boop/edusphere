import { useEffect, useState } from "react";
import { Bug, RefreshCw, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getAbuseFlags, getErrorSummary } from "@/services/portalApi";
import type {
  AbuseFlag,
  AbuseFlagKind,
  ClientErrorSummary,
} from "@/types/portal";
import StudentActivityDrawer from "./StudentActivityDrawer";

const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_KEYS_EXAMINED = 24;
const MAX_FLAGS_RENDERED = 100;
const MAX_ERROR_GROUPS_RENDERED = 50;

const selectClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const numberFormatter = new Intl.NumberFormat(undefined);

// Flag identities, client-error messages, paths and detail values are all
// attacker-influenced (a student controls the error text and device facts
// their browser reports). Strip control / bidirectional-override
// characters and bound lengths before rendering so one student's text
// cannot visually impersonate another value or freeze a phone layout.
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

function formatCount(value: number): string {
  return numberFormatter.format(Number.isFinite(value) ? value : 0);
}

function errorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message ? error.message : fallback;
  return safeDisplay(raw, 240) || fallback;
}

function formatAbsoluteTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function formatRelativeTime(iso: string): string {
  const date = new Date(iso);
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) {
    return "—";
  }
  const diffMs = Date.now() - timestamp;
  if (diffMs < 0) {
    return formatAbsoluteTime(iso);
  }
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
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

function humanizeKey(key: string): string {
  return key.replace(/[_-]+/g, " ").trim();
}

type DetailEntryValue = string | number;

function detailEntries(
  detail: Record<string, string | number | boolean | null>
): [string, DetailEntryValue][] {
  const entries: [string, DetailEntryValue][] = [];
  let examined = 0;
  for (const [rawKey, value] of Object.entries(detail)) {
    if (entries.length >= MAX_DETAIL_ENTRIES || examined >= MAX_DETAIL_KEYS_EXAMINED) {
      break;
    }
    examined += 1;
    const key = safeDisplay(rawKey, 40);
    if (!key) {
      continue;
    }
    if (value === null) {
      continue;
    }
    if (typeof value === "boolean") {
      entries.push([key, value ? "Yes" : "No"]);
      continue;
    }
    if (typeof value === "number") {
      entries.push([key, Number.isFinite(value) ? value : 0]);
      continue;
    }
    const text = safeDisplay(value, 160);
    if (!text) {
      continue;
    }
    entries.push([key, text]);
  }
  return entries;
}

function DetailList({
  detail,
  className,
}: {
  detail: Record<string, string | number | boolean | null>;
  className?: string;
}) {
  const entries = detailEntries(detail);
  if (entries.length === 0) {
    return null;
  }
  return (
    <dl className={`flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm leading-5 ${className ?? ""}`}>
      {entries.map(([key, value], index) => (
        <div key={`${key}-${index}`} className="flex min-w-0 max-w-full gap-1">
          <dt className="shrink-0 text-muted-foreground">{humanizeKey(key)}:</dt>
          <dd
            dir="auto"
            className="min-w-0 break-all text-foreground [overflow-wrap:anywhere]"
            title={String(value)}
          >
            {String(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function detailNumber(
  detail: Record<string, string | number | boolean | null>,
  keys: string[]
): string | null {
  for (const key of keys) {
    const value = detail[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return formatCount(value);
    }
    if (typeof value === "string" && value.trim()) {
      return safeDisplay(value, 40) || null;
    }
    if (typeof value === "boolean") {
      return value ? "Yes" : "No";
    }
  }
  return null;
}

function windowPhrase(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) {
    return "in this period";
  }
  if (hours === 24) {
    return "in 24 h";
  }
  if (hours === 168) {
    return "in 7 days";
  }
  if (hours > 24 && hours % 24 === 0) {
    const days = hours / 24;
    return `in ${formatCount(days)} ${days === 1 ? "day" : "days"}`;
  }
  return `in ${formatCount(hours)} ${hours === 1 ? "hour" : "hours"}`;
}

const FLAG_TITLES: Record<AbuseFlagKind, string> = {
  many_devices: "Many devices",
  many_ips: "Many IP addresses",
  many_countries: "Many countries",
  heavy_viewing: "Heavy document viewing",
  many_documents: "Many documents viewed",
  violations: "Protection violations",
  failed_logins: "Failed sign-ins",
  shared_device: "Shared device",
};

function explainFlag(flag: AbuseFlag): string {
  const count = formatCount(flag.count);
  const phrase = windowPhrase(flag.window_hours);
  switch (flag.flag) {
    case "many_devices": {
      const value =
        detailNumber(flag.detail, ["devices", "device_count", "distinct_devices"]) ?? count;
      return `Signed in from ${value} different devices ${phrase}.`;
    }
    case "many_ips": {
      const value =
        detailNumber(flag.detail, ["ips", "ip_count", "distinct_ips", "ip_addresses"]) ?? count;
      return `Signed in from ${value} different IP addresses ${phrase}.`;
    }
    case "many_countries": {
      const value =
        detailNumber(flag.detail, ["countries", "country_count", "distinct_countries"]) ??
        count;
      return `Signed in from ${value} different countries ${phrase}.`;
    }
    case "heavy_viewing": {
      const value =
        detailNumber(flag.detail, ["views", "doc_views", "view_count", "count"]) ?? count;
      return `Viewed documents ${value} times ${phrase}.`;
    }
    case "many_documents": {
      const value =
        detailNumber(flag.detail, ["documents", "distinct_documents", "doc_count", "count"]) ??
        count;
      return `Viewed ${value} different documents ${phrase}.`;
    }
    case "violations": {
      const value =
        detailNumber(flag.detail, ["violations", "violation_count", "count"]) ?? count;
      return `Triggered protection violations ${value} times ${phrase}.`;
    }
    case "failed_logins": {
      const value =
        detailNumber(flag.detail, ["attempts", "failed_logins", "failures", "count"]) ?? count;
      return `${value} failed sign-in attempts for this email ${phrase}.`;
    }
    case "shared_device": {
      const value =
        detailNumber(flag.detail, [
          "students",
          "users",
          "accounts",
          "people",
          "distinct_students",
          "count",
        ]) ?? count;
      return `One device was shared by ${value} different students ${phrase}.`;
    }
  }
}

function SeverityBadge({ severity }: { severity: AbuseFlag["severity"] }) {
  if (severity === 2) {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-destructive/60 bg-destructive/10 px-2.5 py-1 text-xs font-medium text-foreground">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-destructive" />
        Act now
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-secondary/60 bg-secondary/10 px-2.5 py-1 text-xs font-medium text-foreground">
      <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-secondary" />
      Watch
    </span>
  );
}

function joinNonEmpty(values: (string | null | undefined)[]): string | null {
  const parts = values
    .map((value) => safeDisplay(value, 64))
    .filter((value) => value.length > 0);
  return parts.length > 0 ? parts.join(" · ") : null;
}

interface SelectedStudent {
  userId: string;
  name: string;
  email: string;
}

export default function AlertsPanel() {
  const [flags, setFlags] = useState<AbuseFlag[]>([]);
  const [flagsLoading, setFlagsLoading] = useState(true);
  const [flagsError, setFlagsError] = useState<string | null>(null);
  const [flagsReloadKey, setFlagsReloadKey] = useState(0);
  const [windowHours, setWindowHours] = useState<24 | 168>(24);

  const [clientErrors, setClientErrors] = useState<ClientErrorSummary[]>([]);
  const [errorsLoading, setErrorsLoading] = useState(true);
  const [errorsError, setErrorsError] = useState<string | null>(null);
  const [errorsReloadKey, setErrorsReloadKey] = useState(0);

  const [selected, setSelected] = useState<SelectedStudent | null>(null);

  useEffect(() => {
    let cancelled = false;
    setFlagsLoading(true);
    setFlagsError(null);
    getAbuseFlags(windowHours)
      .then((data) => {
        if (!cancelled) {
          setFlags(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setFlagsError(errorMessage(err, "We couldn’t load abuse flags."));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setFlagsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [windowHours, flagsReloadKey]);

  useEffect(() => {
    let cancelled = false;
    setErrorsLoading(true);
    setErrorsError(null);
    getErrorSummary(168)
      .then((data) => {
        if (!cancelled) {
          setClientErrors(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorsError(errorMessage(err, "We couldn’t load client errors."));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setErrorsLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [errorsReloadKey]);

  function refreshAll() {
    setFlagsReloadKey((key) => key + 1);
    setErrorsReloadKey((key) => key + 1);
  }

  function openFlagActivity(flag: AbuseFlag) {
    if (!flag.user_id) {
      return;
    }
    const name =
      safeDisplay(flag.full_name, 200) ||
      safeDisplay(flag.email, 254) ||
      "Student";
    setSelected({
      userId: flag.user_id,
      name,
      email: safeDisplay(flag.email, 254),
    });
  }

  const isRefreshing = flagsLoading || errorsLoading;
  const totalClientErrors = clientErrors.reduce(
    (sum, entry) => sum + (Number.isFinite(entry.count) ? entry.count : 0),
    0
  );
  const visibleFlags = flags.slice(0, MAX_FLAGS_RENDERED);
  const visibleErrors = clientErrors.slice(0, MAX_ERROR_GROUPS_RENDERED);

  return (
    <div className="min-w-0 max-w-full">
      <section aria-labelledby="council-alerts-heading" className="min-w-0 max-w-full">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="council-alerts-heading" className="text-xl font-medium">
              Alerts
            </h2>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Abuse signals from sign-ins and document viewing, plus grouped
              client errors that may point to bugs
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={refreshAll}
            disabled={isRefreshing}
            className="min-h-11 shrink-0 px-4"
            aria-label="Refresh alerts"
          >
            <RefreshCw
              className={`h-4 w-4 ${isRefreshing ? "motion-safe:animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>

        <div className="mt-6 flex min-w-0 max-w-full flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span
              aria-hidden="true"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground"
            >
              <Shield className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h3 className="font-medium text-foreground">Abuse flags</h3>
              <p className="text-sm text-muted-foreground">
                Act on red flags first; watch the green-tinted ones
              </p>
            </div>
          </div>
          <div className="w-full min-w-0 sm:w-48">
            <label
              htmlFor="alerts-window-filter"
              className="mb-2 block text-sm font-medium text-foreground"
            >
              Flag window
            </label>
            <select
              id="alerts-window-filter"
              name="flagWindow"
              value={String(windowHours)}
              onChange={(event) => {
                setWindowHours(Number(event.target.value) === 168 ? 168 : 24);
              }}
              className={selectClassName}
            >
              <option value="24">Last 24 h</option>
              <option value="168">Last 7 days</option>
            </select>
          </div>
        </div>

        {flagsLoading && flags.length === 0 ? (
          <div aria-busy="true" aria-label="Loading abuse flags" className="mt-4 space-y-3">
            <span role="status" className="sr-only">
              Loading abuse flags…
            </span>
            {[0, 1].map((index) => (
              <div
                key={index}
                className="h-36 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : flagsError && flags.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm sm:p-5"
          >
            <p className="font-medium">We couldn’t load abuse flags.</p>
            <p className="mt-1 min-w-0 break-words text-muted-foreground">{flagsError}</p>
            <Button
              type="button"
              className="mt-3 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => setFlagsReloadKey((key) => key + 1)}
            >
              Try again
            </Button>
          </div>
        ) : flags.length === 0 ? (
          <div className="mt-4 min-w-0 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No alerts. Good.</p>
            <p className="mt-1 text-sm text-muted-foreground">
              No abuse flags found in this window.
            </p>
          </div>
        ) : (
          <>
            {flagsError && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <p className="min-w-0 break-words text-sm">
                  {flagsError} Showing the last loaded flags.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setFlagsReloadKey((key) => key + 1)}
                  disabled={flagsLoading}
                  className="min-h-11 w-full shrink-0 px-4 sm:w-auto"
                >
                  Try again
                </Button>
              </div>
            )}
            <div className="mt-4 min-w-0 max-w-full space-y-3">
              {visibleFlags.map((flag, index) => {
                const identityName =
                  safeDisplay(flag.full_name, 200) ||
                  safeDisplay(flag.email, 254) ||
                  "Unknown user";
                const identityEmail = safeDisplay(flag.email, 254);
                const entries = detailEntries(flag.detail);
                const accentClass =
                  flag.severity === 2 ? "border-l-destructive" : "border-l-secondary";
                return (
                  <article
                    key={`${flag.flag}-${flag.user_id ?? flag.email ?? "unknown"}-${flag.last_at}-${index}`}
                    className={`min-w-0 max-w-full rounded-xl border border-border border-l-4 bg-card p-4 [content-visibility:auto] [contain-intrinsic-size:auto_200px] sm:p-5 ${accentClass}`}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <SeverityBadge severity={flag.severity} />
                      <span className="min-w-0 break-words text-sm font-medium text-foreground">
                        {FLAG_TITLES[flag.flag]}
                      </span>
                      <time
                        dateTime={flag.last_at}
                        title={formatAbsoluteTime(flag.last_at)}
                        className="ms-auto min-w-0 break-words text-xs text-muted-foreground"
                      >
                        {formatRelativeTime(flag.last_at)} · {formatAbsoluteTime(flag.last_at)}
                      </time>
                    </div>

                    {flag.user_id ? (
                      <button
                        type="button"
                        onClick={() => openFlagActivity(flag)}
                        aria-label={`Open activity for ${identityName}`}
                        className="mt-2 flex min-h-11 w-full min-w-0 flex-col justify-center rounded-lg py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                      >
                        <span
                          dir="auto"
                          className="block min-w-0 break-words font-medium text-foreground hover:underline"
                        >
                          {identityName}
                        </span>
                        {identityEmail && identityEmail !== identityName && (
                          <span
                            dir="auto"
                            className="mt-0.5 block min-w-0 break-all text-sm text-muted-foreground [overflow-wrap:anywhere]"
                          >
                            {identityEmail}
                          </span>
                        )}
                      </button>
                    ) : (
                      <div className="mt-3 min-w-0 py-1">
                        <p
                          dir="auto"
                          className="min-w-0 break-words font-medium text-foreground"
                        >
                          {identityName}
                        </p>
                        {identityEmail && identityEmail !== identityName && (
                          <p
                            dir="auto"
                            className="mt-0.5 min-w-0 break-all text-sm text-muted-foreground [overflow-wrap:anywhere]"
                          >
                            {identityEmail}
                          </p>
                        )}
                      </div>
                    )}

                    <p
                      dir="auto"
                      className="mt-2 min-w-0 break-words text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]"
                    >
                      {explainFlag(flag)}
                    </p>

                    {entries.length > 0 ? (
                      <DetailList detail={flag.detail} className="mt-3" />
                    ) : (
                      <p className="mt-3 text-xs text-muted-foreground">
                        Count:{" "}
                        <span className="font-medium tabular-nums text-foreground">
                          {formatCount(flag.count)}
                        </span>
                      </p>
                    )}

                    {flag.user_id ? (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => openFlagActivity(flag)}
                        aria-label={`Open activity for ${identityName}`}
                        className="mt-4 min-h-11 w-full px-4 sm:w-auto"
                      >
                        Open activity
                      </Button>
                    ) : (
                      <p className="mt-4 break-words text-xs text-muted-foreground">
                        This flag is not tied to a single account, so there is no
                        single activity page to open.
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
            {flags.length > visibleFlags.length && (
              <p className="mt-3 text-sm text-muted-foreground">
                Showing the first {formatCount(visibleFlags.length)} of{" "}
                {formatCount(flags.length)} flags.
              </p>
            )}
          </>
        )}

        <div className="mt-8 flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground"
          >
            <Bug className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h3 className="font-medium text-foreground">Client errors</h3>
            <p className="text-sm text-muted-foreground">
              Browser errors grouped by message, from the last 7 days.
              {!errorsLoading && clientErrors.length > 0 && (
                <span>
                  {" "}
                  {formatCount(totalClientErrors)}{" "}
                  {totalClientErrors === 1 ? "error" : "errors"} in{" "}
                  {formatCount(clientErrors.length)}{" "}
                  {clientErrors.length === 1 ? "group" : "groups"}.
                </span>
              )}
            </p>
          </div>
        </div>

        {errorsLoading && clientErrors.length === 0 ? (
          <div aria-busy="true" aria-label="Loading client errors" className="mt-4 space-y-3">
            <span role="status" className="sr-only">
              Loading client errors…
            </span>
            {[0, 1].map((index) => (
              <div
                key={index}
                className="h-24 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : errorsError && clientErrors.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm sm:p-5"
          >
            <p className="font-medium">We couldn’t load client errors.</p>
            <p className="mt-1 min-w-0 break-words text-muted-foreground">{errorsError}</p>
            <Button
              type="button"
              className="mt-3 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => setFlagsReloadKey((key) => key + 1)}
            >
              Try again
            </Button>
          </div>
        ) : clientErrors.length === 0 ? (
          <div className="mt-4 min-w-0 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No client errors recorded.</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Browser errors will appear here grouped by message.
            </p>
          </div>
        ) : (
          <>
            {errorsError && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <p className="min-w-0 break-words text-sm">
                  {errorsError} Showing the last loaded errors.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setErrorsReloadKey((key) => key + 1)}
                  disabled={errorsLoading}
                  className="min-h-11 w-full shrink-0 px-4 sm:w-auto"
                >
                  Try again
                </Button>
              </div>
            )}

            {clientErrors.length > visibleErrors.length && (
              <p className="mt-3 text-sm text-muted-foreground">
                Showing the first {formatCount(visibleErrors.length)} of{" "}
                {formatCount(clientErrors.length)} error groups.
              </p>
            )}

            <div className="mt-4 min-w-0 max-w-full space-y-3 sm:hidden">
              {visibleErrors.map((item, index) => {
                const pathText = safeDisplay(item.path, 500) || "—";
                const browserOs = joinNonEmpty([item.browser, item.os]);
                const displayMessage =
                  safeDisplay(item.message, 500) || "Error";
                return (
                  <article
                    key={`${item.message}-${item.last_at}-${index}`}
                    className="min-w-0 max-w-full rounded-xl border border-border bg-card p-4 [content-visibility:auto] [contain-intrinsic-size:auto_180px]"
                  >
                    <p
                      dir="auto"
                      className="min-w-0 break-words font-medium text-foreground [overflow-wrap:anywhere]"
                      title={displayMessage}
                    >
                      {displayMessage}
                    </p>
                    <dl className="mt-3 grid min-w-0 grid-cols-2 gap-3 text-sm">
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Count
                        </dt>
                        <dd className="mt-0.5 break-words font-medium tabular-nums">
                          {formatCount(item.count)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Users
                        </dt>
                        <dd className="mt-0.5 break-words font-medium tabular-nums">
                          {formatCount(item.users)}
                        </dd>
                      </div>
                    </dl>
                    <p className="mt-3 min-w-0 text-xs text-muted-foreground">
                      <span>Last seen</span>
                      <time
                        dateTime={item.last_at}
                        title={formatAbsoluteTime(item.last_at)}
                        className="mt-0.5 block min-w-0 break-words text-xs text-foreground"
                      >
                        {formatRelativeTime(item.last_at)} ·{" "}
                        {formatAbsoluteTime(item.last_at)}
                      </time>
                    </p>
                    <p
                      dir="auto"
                      className="mt-3 min-w-0 break-all font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      title={pathText}
                    >
                      {pathText}
                    </p>
                    {browserOs && (
                      <p
                        dir="auto"
                        className="mt-1 min-w-0 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      >
                        {browserOs}
                      </p>
                    )}
                  </article>
                );
              })}
            </div>

            <div className="mt-4 hidden min-w-0 max-w-full overflow-x-auto rounded-xl border border-border bg-card sm:block">
              <table className="w-full min-w-[680px] text-left text-sm">
                <caption className="sr-only">Client errors grouped by message</caption>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th scope="col" className="px-4 py-3 font-medium">
                      Error
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Count
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Users
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Last seen
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Path
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Browser / OS
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {visibleErrors.map((item, index) => {
                    const pathText = safeDisplay(item.path, 500) || "—";
                    const browserOs = joinNonEmpty([item.browser, item.os]) ?? "—";
                    const displayMessage =
                      safeDisplay(item.message, 500) || "Error";
                    return (
                      <tr key={`${item.message}-${item.last_at}-${index}`} className="hover:bg-muted/40">
                        <td className="max-w-[320px] px-4 py-3">
                          <span
                            dir="auto"
                            className="block min-w-0 break-words font-medium [overflow-wrap:anywhere]"
                            title={displayMessage}
                          >
                            {displayMessage}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-medium tabular-nums">
                          {formatCount(item.count)}
                        </td>
                        <td className="px-4 py-3 font-medium tabular-nums">{formatCount(item.users)}</td>
                        <td className="px-4 py-3">
                          <time
                            dateTime={item.last_at}
                            title={formatAbsoluteTime(item.last_at)}
                            className="block whitespace-nowrap text-xs text-muted-foreground"
                          >
                            {formatRelativeTime(item.last_at)}
                            <span className="mt-0.5 block whitespace-nowrap">
                              {formatAbsoluteTime(item.last_at)}
                            </span>
                          </time>
                        </td>
                        <td className="max-w-[180px] px-4 py-3">
                          <span
                            dir="auto"
                            className="block min-w-0 break-all font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"
                            title={pathText}
                          >
                            {pathText}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            dir="auto"
                            className="block min-w-0 break-words text-xs text-muted-foreground [overflow-wrap:anywhere]"
                          >
                            {browserOs}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {selected && selected.userId && (
        <StudentActivityDrawer
          userId={selected.userId}
          name={selected.name}
          email={selected.email}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}
