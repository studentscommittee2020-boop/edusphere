import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Loader2, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { listActivity } from "@/services/portalApi";
import type {
  ActivityEvent,
  ActivityEventType,
  ActivityQuery,
  DeviceInfo,
} from "@/types/portal";
import StudentActivityDrawer from "./StudentActivityDrawer";

const PAGE_SIZE = 100;
const RENDER_STEP = 50;
const SEARCH_DEBOUNCE_MS = 300;
const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_KEYS_EXAMINED = 24;
const MAX_LOADED_EVENTS = 500;

const EVENT_LABELS: Record<ActivityEventType, string> = {
  login: "Signed in",
  login_failed: "Failed sign-in",
  logout: "Signed out",
  page: "Page view",
  doc_view: "Document view",
  doc_open: "Document opened",
  doc_close: "Document closed",
  violation: "Violation",
  client_error: "Client error",
  staff_action: "Staff action",
  consent: "Cookie consent",
};

const EVENT_OPTIONS: { value: "all" | ActivityEventType; label: string }[] = [
  { value: "all", label: "All events" },
  { value: "login", label: EVENT_LABELS.login },
  { value: "login_failed", label: EVENT_LABELS.login_failed },
  { value: "logout", label: EVENT_LABELS.logout },
  { value: "page", label: EVENT_LABELS.page },
  { value: "doc_view", label: EVENT_LABELS.doc_view },
  { value: "doc_open", label: EVENT_LABELS.doc_open },
  { value: "doc_close", label: EVENT_LABELS.doc_close },
  { value: "violation", label: EVENT_LABELS.violation },
  { value: "client_error", label: EVENT_LABELS.client_error },
  { value: "staff_action", label: EVENT_LABELS.staff_action },
  { value: "consent", label: EVENT_LABELS.consent },
];

type TimeRangeKey = "24h" | "7d" | "30d" | "all";
type SeverityFilter = "all" | "notable" | "suspicious";

interface TimeRangeOption {
  key: TimeRangeKey;
  label: string;
  hours: number | null;
}

const TIME_RANGES: TimeRangeOption[] = [
  { key: "24h", label: "Last 24 h", hours: 24 },
  { key: "7d", label: "Last 7 days", hours: 24 * 7 },
  { key: "30d", label: "Last 30 days", hours: 24 * 30 },
  { key: "all", label: "All", hours: null },
];

const selectClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const searchInputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background ps-10 pe-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const chipClassName =
  "inline-flex max-w-full items-center whitespace-normal break-words rounded border border-border bg-muted/60 px-2.5 py-1 text-xs [overflow-wrap:anywhere]";

// Activity rows carry attacker-controlled strings (names, emails, paths,
// device facts parsed from a self-reported user agent, free-form detail
// values). Strip control and bidirectional-override characters that can
// make one value visually impersonate another, and bound every length,
// before rendering. React escapes the text; this stops spoofing and
// phone-layout abuse.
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

function isOwnerRole(role: string | null | undefined): boolean {
  return (role ?? "").trim().toLowerCase() === "owner";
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
    <dl className={`flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs ${className ?? ""}`}>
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

function CountryBadge({ country }: { country: string | null }) {
  const code =
    country?.trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2) ?? "";
  if (!code) {
    return null;
  }
  return (
    <span
      title={`Country ${code}`}
      aria-label={`Country ${code}`}
      className="inline-flex shrink-0 items-center rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs font-semibold tracking-wide text-foreground"
    >
      {code}
    </span>
  );
}

function deviceLabel(device: DeviceInfo | null | undefined): string | null {
  if (!device) {
    return null;
  }
  const parts: string[] = [];
  if (device.browser?.trim()) {
    parts.push(safeDisplay(device.browser, 48));
  }
  if (device.os?.trim()) {
    parts.push(safeDisplay(device.os, 48));
  }
  if (device.device_type) {
    parts.push(safeDisplay(device.device_type, 32));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function DeviceChips({ device }: { device: DeviceInfo }) {
  const label = deviceLabel(device);
  const ip = safeDisplay(device.ip, 64);
  const city = safeDisplay(device.city, 80);
  const screen = safeDisplay(device.screen, 32);
  const timezone = safeDisplay(device.timezone, 64);
  if (!label && !device.country && !ip && !city && !screen && !timezone) {
    return null;
  }
  return (
    <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
      {label && (
        <span
          dir="auto"
          className={`${chipClassName} text-foreground`}
        >
          {label}
        </span>
      )}
      <CountryBadge country={device.country} />
      {city && (
        <span
          dir="auto"
          className={`${chipClassName} text-foreground`}
        >
          {city}
        </span>
      )}
      {ip && (
        <span
          dir="ltr"
          title={ip}
          className={`${chipClassName} break-all font-mono text-foreground`}
        >
          {ip}
        </span>
      )}
      {screen && (
        <span
          dir="ltr"
          className={`${chipClassName} break-all text-muted-foreground`}
        >
          {screen}
        </span>
      )}
      {timezone && (
        <span
          dir="auto"
          title={`Timezone ${timezone}`}
          className={`${chipClassName} text-muted-foreground`}
        >
          {timezone}
        </span>
      )}
    </div>
  );
}

function severityBadgeClass(severity: ActivityEvent["severity"]): string {
  if (severity === 2) {
    return "border-destructive/60 bg-destructive/10 text-foreground";
  }
  if (severity === 1) {
    return "border-secondary/60 bg-secondary/10 text-foreground";
  }
  return "border-border bg-muted/60 text-foreground";
}

function severityLabel(severity: ActivityEvent["severity"]): string {
  if (severity === 2) {
    return "Suspicious";
  }
  if (severity === 1) {
    return "Notable";
  }
  return "Info";
}

function EventBadge({ item }: { item: ActivityEvent }) {
  return (
    <span
      aria-label={`${EVENT_LABELS[item.event]}, ${severityLabel(item.severity)}`}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium ${severityBadgeClass(item.severity)}`}
    >
      {item.severity === 2 && (
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-destructive" />
      )}
      {item.severity === 1 && (
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-secondary" />
      )}
      {EVENT_LABELS[item.event]}
    </span>
  );
}

interface ActivityRowProps {
  item: ActivityEvent;
  onSelect: (item: ActivityEvent) => void;
}

const ActivityRow = memo(function ActivityRow({ item, onSelect }: ActivityRowProps) {
  const displayEmail = safeDisplay(item.email, 254);
  const primary =
    safeDisplay(item.full_name, 200) || displayEmail || "Unknown user";
  const roleText = safeDisplay(item.role, 32);
  const cleanRoleText = roleText
    ? `${roleText.charAt(0).toUpperCase()}${roleText.slice(1)}`
    : "";
  const secondaryIdentity =
    displayEmail && displayEmail !== primary ? displayEmail : cleanRoleText;
  const docTitle = safeDisplay(item.doc_title, 300);
  const pathText = safeDisplay(item.path, 500);
  const timezoneText = safeDisplay(item.device.timezone, 64);
  const absoluteTime = formatAbsoluteTime(item.at);
  const timeTitle = timezoneText
    ? `${absoluteTime} · ${timezoneText}`
    : absoluteTime;
  const clickable = item.user_id !== null;

  return (
    <li
      className={`min-w-0 rounded-xl border border-border bg-card px-3 py-3 [content-visibility:auto] [contain-intrinsic-size:auto_168px] sm:px-4 ${
        clickable ? "cursor-pointer hover:bg-muted/40" : ""
      }`}
      onClick={clickable ? () => onSelect(item) : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <EventBadge item={item} />
        <time
          dateTime={item.at}
          title={timeTitle}
          className="min-w-0 break-words text-xs tabular-nums text-muted-foreground"
        >
          {formatRelativeTime(item.at)} · {absoluteTime}
        </time>
      </div>

      {clickable ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onSelect(item);
          }}
          aria-label={`View activity for ${primary}`}
          className="mt-2 flex min-h-11 w-full min-w-0 flex-col justify-center rounded-lg py-1 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
        >
          <span
            dir="auto"
            className="block min-w-0 break-words font-medium text-foreground hover:underline"
          >
            {primary}
          </span>
          {secondaryIdentity && (
            <span
              dir="auto"
              className="mt-0.5 block min-w-0 break-all text-sm text-muted-foreground [overflow-wrap:anywhere]"
            >
              {secondaryIdentity}
            </span>
          )}
        </button>
      ) : (
        <div className="mt-2 min-w-0 py-1">
          <p dir="auto" className="min-w-0 break-words font-medium text-foreground">
            {primary}
          </p>
          {secondaryIdentity && (
            <p
              dir="auto"
              className="mt-0.5 min-w-0 break-all text-sm text-muted-foreground [overflow-wrap:anywhere]"
            >
              {secondaryIdentity}
            </p>
          )}
        </div>
      )}

      {docTitle ? (
        <p className="mt-1 min-w-0 text-sm text-foreground">
          <span className="text-muted-foreground">Document: </span>
          <span dir="auto" className="break-words [overflow-wrap:anywhere]">
            {docTitle}
          </span>
        </p>
      ) : pathText ? (
        <p
          dir="auto"
          className="mt-1 min-w-0 break-all font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]"
          title={pathText}
        >
          {pathText}
        </p>
      ) : null}

      <DeviceChips device={item.device} />
      <DetailList detail={item.detail} className="mt-2" />
    </li>
  );
});

interface SelectedStudent {
  userId: string;
  name: string;
  email: string;
}

export interface ActivityPanelProps {
  /**
   * Defence in depth for contract v3.9: for a non-owner caller, owner-role
   * rows are dropped client-side and can never open the student drawer,
   * even if a server payload leaked them. The server already excludes
   * owner subjects for council callers.
   */
  hideOwnerRows?: boolean;
}

export default function ActivityPanel({ hideOwnerRows = false }: ActivityPanelProps = {}) {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [renderCount, setRenderCount] = useState(PAGE_SIZE);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [eventFilter, setEventFilter] = useState<"all" | ActivityEventType>("all");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [timeRange, setTimeRange] = useState<TimeRangeKey>("all");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selected, setSelected] = useState<SelectedStudent | null>(null);
  const requestRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [search]);

  const buildQuery = useCallback(
    (beforeId?: number): ActivityQuery => {
      const query: ActivityQuery = { limit: PAGE_SIZE };
      if (eventFilter !== "all") {
        query.event = eventFilter;
      }
      if (severityFilter === "notable") {
        query.severity_min = 1;
      } else if (severityFilter === "suspicious") {
        query.severity_min = 2;
      }
      const trimmedSearch = debouncedSearch.trim();
      if (trimmedSearch) {
        query.search = trimmedSearch;
      }
      const range = TIME_RANGES.find((entry) => entry.key === timeRange);
      if (range?.hours) {
        query.since = new Date(Date.now() - range.hours * 3_600_000).toISOString();
      }
      if (beforeId !== undefined) {
        query.before_id = beforeId;
      }
      return query;
    },
    [debouncedSearch, eventFilter, severityFilter, timeRange]
  );

  const loadInitial = useCallback(async () => {
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setLoading(true);
    setLoadingOlder(false);
    setError(null);
    setOlderError(null);
    setHasMore(false);
    setRenderCount(PAGE_SIZE);
    try {
      const data = await listActivity(buildQuery());
      if (requestRef.current !== requestId) {
        return;
      }
      const visible = hideOwnerRows
        ? data.filter((entry) => !isOwnerRole(entry.role))
        : data;
      setEvents(visible.slice(0, MAX_LOADED_EVENTS));
      setHasMore(data.length >= PAGE_SIZE);
    } catch (err) {
      if (requestRef.current !== requestId) {
        return;
      }
      setError(errorMessage(err, "Could not load activity. Please try again."));
    } finally {
      if (requestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [buildQuery, hideOwnerRows]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  async function handleLoadOlder() {
    if (loading || loadingOlder || events.length === 0) {
      return;
    }
    if (events.length >= MAX_LOADED_EVENTS) {
      setHasMore(false);
      return;
    }
    const last = events[events.length - 1];
    if (!last) {
      return;
    }
    const requestId = requestRef.current + 1;
    requestRef.current = requestId;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const data = await listActivity(buildQuery(last.id));
      if (requestRef.current !== requestId) {
        return;
      }
      if (data.length === 0) {
        setHasMore(false);
        return;
      }
      const source = hideOwnerRows
        ? data.filter((entry) => !isOwnerRole(entry.role))
        : data;
      const seen = new Set(events.map((entry) => entry.id));
      const room = Math.max(0, MAX_LOADED_EVENTS - events.length);
      const fresh = source
        .filter((entry) => entry.id !== undefined && !seen.has(entry.id))
        .slice(0, room);
      if (fresh.length === 0) {
        setHasMore(false);
        return;
      }
      setEvents([...events, ...fresh]);
      setRenderCount(events.length + fresh.length);
      setHasMore(data.length >= PAGE_SIZE && events.length + fresh.length < MAX_LOADED_EVENTS);
    } catch (err) {
      if (requestRef.current !== requestId) {
        return;
      }
      setOlderError(errorMessage(err, "Could not load older activity. Please try again."));
    } finally {
      if (requestRef.current === requestId) {
        setLoadingOlder(false);
      }
    }
  }

  function handleClearFilters() {
    setEventFilter("all");
    setSeverityFilter("all");
    setSearch("");
    setDebouncedSearch("");
    setTimeRange("all");
  }

  const handleSelect = useCallback(
    (item: ActivityEvent) => {
      if (!item.user_id) {
        return;
      }
      if (hideOwnerRows && isOwnerRole(item.role)) {
        return;
      }
      const name =
        safeDisplay(item.full_name, 200) ||
        safeDisplay(item.email, 254) ||
        "Student";
      setSelected({
        userId: item.user_id,
        name,
        email: safeDisplay(item.email, 254),
      });
    },
    [hideOwnerRows]
  );

  const isRefreshing = loading && events.length > 0;
  const visibleEvents = events.slice(0, renderCount);
  const hasUnrendered = events.length > visibleEvents.length;

  const activeFilterParts: string[] = [];
  if (eventFilter !== "all") {
    activeFilterParts.push(EVENT_LABELS[eventFilter]);
  }
  if (severityFilter === "notable") {
    activeFilterParts.push("Notable+");
  } else if (severityFilter === "suspicious") {
    activeFilterParts.push("Suspicious");
  }
  if (search.trim()) {
    activeFilterParts.push(`Search: ${safeDisplay(search.trim(), 60)}`);
  }
  if (timeRange !== "all") {
    const rangeLabel = TIME_RANGES.find((entry) => entry.key === timeRange)?.label;
    if (rangeLabel) {
      activeFilterParts.push(rangeLabel);
    }
  }

  return (
    <div className="min-w-0 max-w-full">
      <section aria-labelledby="council-activity-heading" className="min-w-0 max-w-full">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="council-activity-heading" className="text-xl font-semibold">
              Activity
            </h2>
            <p className="mt-1 max-w-2xl text-base leading-relaxed text-muted-foreground">
              Sign-ins, document views, protection violations, errors and staff
              actions — newest first. Select a student to open their activity.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => void loadInitial()}
            disabled={loading || loadingOlder}
            className="min-h-11 shrink-0 px-4"
            aria-label="Refresh activity"
          >
            <RefreshCw
              className={`h-4 w-4 ${loading || loadingOlder ? "motion-safe:animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>

        <Button
          type="button"
          variant="outline"
          aria-expanded={filtersOpen}
          aria-controls="activity-filters"
          onClick={() => setFiltersOpen((open) => !open)}
          className="mt-4 flex min-h-11 w-full min-w-0 flex-col items-stretch justify-center gap-0.5 rounded-xl px-4 py-2 text-start sm:hidden"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span className="font-medium">Filters</span>
            {activeFilterParts.length > 0 && (
              <span className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded bg-primary px-1 text-xs font-semibold text-primary-foreground">
                {activeFilterParts.length}
              </span>
            )}
            <ChevronDown
              aria-hidden="true"
              className={`ms-auto h-4 w-4 shrink-0 transition-transform motion-reduce:transition-none ${filtersOpen ? "rotate-180" : ""}`}
            />
          </span>
          {activeFilterParts.length > 0 && (
            <span
              dir="auto"
              className="block min-w-0 break-words text-xs font-normal text-muted-foreground"
            >
              {activeFilterParts.join(" · ")}
            </span>
          )}
        </Button>

        <div
          id="activity-filters"
          className={`${filtersOpen ? "block" : "hidden sm:block"} mt-3 min-w-0 rounded-xl border border-border bg-card p-4 sm:mt-5`}
        >
          <div className="grid min-w-0 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="min-w-0">
              <label
                htmlFor="activity-event-filter"
                className="mb-1.5 block text-sm font-medium text-foreground"
              >
                Event type
              </label>
              <select
                id="activity-event-filter"
                name="eventType"
                value={eventFilter}
                onChange={(event) => {
                  const option = EVENT_OPTIONS.find(
                    (entry) => entry.value === event.target.value
                  );
                  if (option) {
                    setEventFilter(option.value);
                  }
                }}
                className={selectClassName}
              >
                {EVENT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="min-w-0">
              <label
                htmlFor="activity-severity-filter"
                className="mb-1.5 block text-sm font-medium text-foreground"
              >
                Severity
              </label>
              <select
                id="activity-severity-filter"
                name="severity"
                value={severityFilter}
                onChange={(event) => {
                  const value = event.target.value;
                  if (value === "notable" || value === "suspicious") {
                    setSeverityFilter(value);
                  } else {
                    setSeverityFilter("all");
                  }
                }}
                className={selectClassName}
              >
                <option value="all">All severities</option>
                <option value="notable">Notable+</option>
                <option value="suspicious">Suspicious</option>
              </select>
            </div>

            <div className="min-w-0 sm:col-span-2">
              <label
                htmlFor="activity-search"
                className="mb-1.5 block text-sm font-medium text-foreground"
              >
                Search
              </label>
              <div className="relative min-w-0">
                <Search
                  className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <input
                  id="activity-search"
                  name="search"
                  type="search"
                  maxLength={100}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Name, email, path or IP"
                  autoComplete="off"
                  className={searchInputClassName}
                />
              </div>
            </div>
          </div>

          <fieldset className="mt-4 min-w-0">
            <legend className="mb-1.5 text-sm font-medium text-foreground">
              Time range
            </legend>
            <div className="flex min-w-0 flex-wrap gap-2">
              {TIME_RANGES.map((range) => {
                const active = range.key === timeRange;
                return (
                  <Button
                    key={range.key}
                    type="button"
                    variant={active ? "default" : "outline"}
                    aria-pressed={active}
                    onClick={() => setTimeRange(range.key)}
                    className="min-h-11 px-4"
                  >
                    {range.label}
                  </Button>
                );
              })}
            </div>
          </fieldset>
        </div>

        {isRefreshing && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            Refreshing activity…
          </p>
        )}

        {!loading && events.length > 0 && (
          <p aria-live="polite" className="mt-3 text-sm text-muted-foreground">
            {events.length} {events.length === 1 ? "event" : "events"} shown
          </p>
        )}

        {loading && events.length === 0 ? (
          <div aria-busy="true" aria-label="Loading activity" className="mt-4 space-y-3">
            <span role="status" className="sr-only">
              Loading activity…
            </span>
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-28 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : error && events.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm sm:p-5"
          >
            <p className="font-medium">We couldn’t load activity.</p>
            <p className="mt-1 min-w-0 break-words text-muted-foreground">{error}</p>
            <Button
              type="button"
              className="mt-3 min-h-11 w-full px-4 sm:w-auto"
              onClick={() => void loadInitial()}
            >
              Try again
            </Button>
          </div>
        ) : events.length === 0 ? (
          <div className="mt-4 min-w-0 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No activity found</p>
            <p className="mt-1 text-sm text-muted-foreground">
              No events match these filters.
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-4 min-h-11 w-full px-4 sm:w-auto"
              onClick={handleClearFilters}
            >
              Clear filters
            </Button>
          </div>
        ) : (
          <>
            {error && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <p className="min-w-0 break-words text-sm">
                  {error} Showing the last loaded activity.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void loadInitial()}
                  disabled={loading || loadingOlder}
                  className="min-h-11 w-full shrink-0 px-4 sm:w-auto"
                >
                  Try again
                </Button>
              </div>
            )}

            <ul className="mt-4 grid min-w-0 max-w-full gap-2">
              {visibleEvents.map((item) => (
                <ActivityRow key={item.id} item={item} onSelect={handleSelect} />
              ))}
            </ul>

            {hasUnrendered && (
              <Button
                type="button"
                variant="outline"
                onClick={() => setRenderCount((count) => count + RENDER_STEP)}
                className="mt-4 min-h-11 w-full px-4 sm:w-auto"
                aria-label={`Show more loaded activity, ${visibleEvents.length} of ${events.length} shown`}
              >
                Show more ({visibleEvents.length} of {events.length} shown)
              </Button>
            )}

            {olderError && (
              <div
                role="alert"
                aria-live="polite"
                className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <p className="min-w-0 break-words text-sm">{olderError}</p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void handleLoadOlder()}
                  disabled={loading || loadingOlder}
                  className="min-h-11 w-full shrink-0 px-4 sm:w-auto"
                >
                  Try again
                </Button>
              </div>
            )}

            {hasMore && !hasUnrendered && (
              <Button
                type="button"
                variant="outline"
                onClick={() => void handleLoadOlder()}
                disabled={loading || loadingOlder}
                className="mt-4 min-h-11 w-full px-4 sm:w-auto"
                aria-label="Load older activity"
              >
                {loadingOlder ? (
                  <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
                ) : null}
                {loadingOlder ? "Loading…" : "Load older"}
              </Button>
            )}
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
