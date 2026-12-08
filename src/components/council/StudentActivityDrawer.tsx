import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Bug,
  Loader2,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  listActivity,
  listUserDevices,
  resetUserDevices,
} from "@/services/portalApi";
import type {
  ActivityEvent,
  ActivityEventType,
  DeviceInfo,
  UserDeviceRow,
} from "@/types/portal";
import { ResendStudentCodeButton } from "./AccessIssueButtons";

export interface StudentActivityDrawerProps {
  userId: string;
  name: string;
  email: string;
  onClose: () => void;
}

export type Props = StudentActivityDrawerProps;

const PAGE_SIZE = 100;
const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_KEYS_EXAMINED = 24;
const MAX_DEVICES_RENDERED = 100;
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

type TimelineFilter = "all" | "logins" | "documents" | "violations" | "errors";

const TIMELINE_FILTERS: { key: TimelineFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "logins", label: "Logins" },
  { key: "documents", label: "Documents" },
  { key: "violations", label: "Violations" },
  { key: "errors", label: "Errors" },
];

const numberFormatter = new Intl.NumberFormat(undefined);

// The drawer's name/email props and every device/timeline string are
// attacker-influenced (self-reported UA parts, paths, detail values).
// Strip control and bidirectional-override characters that can make a
// value visually impersonate another account, and bound lengths, before
// rendering. React escapes the text; this stops spoofing and layout abuse.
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

function errorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error && error.message ? error.message : fallback;
  return safeDisplay(raw, 240) || fallback;
}

function formatCount(value: number): string {
  return numberFormatter.format(Number.isFinite(value) ? value : 0);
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

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function validTimeZone(value: string | null | undefined): string | undefined {
  const timezone = value?.trim().slice(0, 64) ?? "";
  if (!timezone) {
    return undefined;
  }
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return timezone;
  } catch {
    return undefined;
  }
}

function dayKeyForIso(iso: string, timeZone: string | undefined): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "invalid-date";
  }
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(date);
    } catch {
      return localDayKey(date);
    }
  }
  return localDayKey(date);
}

function dayLabelForIso(iso: string, timeZone: string | undefined): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "Unknown date";
  }
  const today = new Date();
  if (dayKeyForIso(iso, timeZone) === dayKeyForIso(today.toISOString(), timeZone)) {
    return timeZone ? `Today · ${timeZone}` : "Today";
  }
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (
    dayKeyForIso(iso, timeZone) === dayKeyForIso(yesterday.toISOString(), timeZone)
  ) {
    return timeZone ? `Yesterday · ${timeZone}` : "Yesterday";
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...(timeZone ? { timeZone } : {}),
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    }).format(date);
  }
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
    <dl className={`flex flex-wrap gap-x-4 gap-y-1 text-sm leading-5 ${className ?? ""}`}>
      {entries.map(([key, value], index) => (
        <div key={`${key}-${index}`} className="flex min-w-0 max-w-full gap-1">
          <dt className="shrink-0 text-muted-foreground">{humanizeKey(key)}:</dt>
          <dd
            dir="auto"
            className="min-w-0 break-words text-start text-foreground"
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
      className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
    >
      {code}
    </span>
  );
}

type DeviceLike = Pick<DeviceInfo, "browser" | "os" | "device_type">;

function deviceLabel(device: DeviceLike | null | undefined): string | null {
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

function deviceTypeText(deviceType: DeviceInfo["device_type"]): {
  label: string;
  phrase: string;
} {
  switch (deviceType) {
    case "mobile":
      return { label: "Phone", phrase: "This is a phone" };
    case "tablet":
      return { label: "Tablet", phrase: "This is a tablet" };
    case "desktop":
      return { label: "Desktop", phrase: "This is a desktop" };
    case "bot":
      return { label: "Bot", phrase: "This looks like a bot" };
    default:
      return { label: "Unknown device", phrase: "Unknown device type" };
  }
}

function DeviceIcon({ deviceType }: { deviceType: DeviceInfo["device_type"] }) {
  if (deviceType === "mobile") {
    return <Smartphone className="h-4 w-4" aria-hidden="true" />;
  }
  if (deviceType === "tablet") {
    return <Tablet className="h-4 w-4" aria-hidden="true" />;
  }
  if (deviceType === "bot") {
    return <Bug className="h-4 w-4" aria-hidden="true" />;
  }
  return <Monitor className="h-4 w-4" aria-hidden="true" />;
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
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${severityBadgeClass(item.severity)}`}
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
    <div className="mt-2 flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {label && (
        <span
          dir="auto"
          className="inline-flex max-w-full items-center whitespace-normal break-words rounded-lg border border-border bg-muted/60 px-2.5 py-1 text-sm leading-5 text-start text-foreground"
        >
          {label}
        </span>
      )}
      <CountryBadge country={device.country} />
      {city && (
        <span
          dir="auto"
          className="inline-flex max-w-full items-center whitespace-normal break-words rounded-lg border border-border bg-muted/60 px-2.5 py-1 text-sm leading-5 text-start text-foreground"
        >
          {city}
        </span>
      )}
      {ip && (
        <span className="inline-flex max-w-full items-center rounded-lg border border-border bg-muted/60 px-2.5 py-1 font-mono text-sm leading-5 text-foreground">
          {ip}
        </span>
      )}
      {screen && (
        <span className="inline-flex items-center rounded-lg border border-border bg-muted/60 px-2.5 py-1 text-sm leading-5 text-muted-foreground">
          {screen}
        </span>
      )}
      {timezone && (
        <span
          title={`Timezone ${timezone}`}
          className="inline-flex max-w-full items-center whitespace-normal break-words rounded-lg border border-border bg-muted/60 px-2.5 py-1 text-sm leading-5 text-muted-foreground"
        >
          {timezone}
        </span>
      )}
    </div>
  );
}

function matchesTimelineFilter(item: ActivityEvent, filter: TimelineFilter): boolean {
  switch (filter) {
    case "logins":
      return item.event === "login" || item.event === "login_failed" || item.event === "logout";
    case "documents":
      return item.event === "doc_view" || item.event === "doc_open" || item.event === "doc_close";
    case "violations":
      return item.event === "violation";
    case "errors":
      return item.event === "client_error";
    case "all":
      return true;
  }
}

interface DayGroup {
  key: string;
  label: string;
  events: ActivityEvent[];
}

function groupEventsByDay(events: ActivityEvent[]): DayGroup[] {
  const groups: DayGroup[] = [];
  const byKey = new Map<string, DayGroup>();
  for (const item of events) {
    const timezone = validTimeZone(item.device.timezone);
    const dayKey = dayKeyForIso(item.at, timezone);
    const key = `${timezone ?? "local"}|${dayKey}`;
    let group = byKey.get(key);
    if (!group) {
      group = { key, label: dayLabelForIso(item.at, timezone), events: [] };
      groups.push(group);
      byKey.set(key, group);
    }
    group.events.push(item);
  }
  return groups;
}

interface SummaryCardProps {
  label: string;
  value: string;
  sublabel?: string;
}

function SummaryCard({ label, value, sublabel }: SummaryCardProps) {
  return (
    <div className="min-w-0 max-w-full rounded-xl border border-border bg-background/60 p-3 sm:p-4">
      <p className="text-xs font-medium text-muted-foreground">
        {label}
      </p>
      <p className="mt-1 break-words text-xl font-medium tabular-nums text-foreground">
        {value}
      </p>
      {sublabel && (
        <p className="mt-0.5 break-words text-sm leading-5 text-muted-foreground">{sublabel}</p>
      )}
    </div>
  );
}

const TimelineRow = memo(function TimelineRow({ item }: { item: ActivityEvent }) {
  const docTitle = safeDisplay(item.doc_title, 300);
  const pathText = safeDisplay(item.path, 500);
  const timezoneText = safeDisplay(item.device.timezone, 64);
  const timeTitle = timezoneText
    ? `${formatAbsoluteTime(item.at)} · ${timezoneText}`
    : formatAbsoluteTime(item.at);
  return (
    <li className="min-w-0 max-w-full px-3 py-3 [content-visibility:auto] sm:px-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <EventBadge item={item} />
        <time
          dateTime={item.at}
          title={timeTitle}
          className="min-w-0 break-words text-sm leading-5 text-muted-foreground"
        >
          {formatRelativeTime(item.at)} · {formatAbsoluteTime(item.at)}
        </time>
      </div>
      {docTitle ? (
        <p className="mt-2 min-w-0 break-words text-base leading-6 text-start text-foreground">
          <span className="text-muted-foreground">Document: </span>
          <span dir="auto" className="break-words">{docTitle}</span>
        </p>
      ) : pathText ? (
        <p
          dir="auto"
          className="mt-2 min-w-0 break-all text-start font-mono text-sm leading-5 text-muted-foreground"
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

function SeenValue({ iso }: { iso: string }) {
  if (Number.isNaN(new Date(iso).getTime())) {
    return <span className="block break-words">—</span>;
  }
  return (
    <>
      <span className="block break-words">{formatRelativeTime(iso)}</span>
      <span className="mt-0.5 block break-words text-sm leading-5 text-muted-foreground">
        {formatAbsoluteTime(iso)}
      </span>
    </>
  );
}

export default function StudentActivityDrawer({
  userId,
  name,
  email,
  onClose,
}: StudentActivityDrawerProps) {
  const [devices, setDevices] = useState<UserDeviceRow[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreEvents, setHasMoreEvents] = useState(false);
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("all");
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetNotice, setResetNotice] = useState<string | null>(null);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelResetRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  const loadOlderRequestRef = useRef(0);
  const resetRequestRef = useRef(0);
  const userIdRef = useRef(userId);
  const confirmingResetRef = useRef(false);
  const resetBusyRef = useRef(false);
  const headingId = `student-activity-${useId().replace(/:/g, "")}`;
  const summaryHeadingId = `${headingId}-summary`;
  const devicesHeadingId = `${headingId}-devices`;
  const timelineHeadingId = `${headingId}-timeline`;
  const resetConfirmId = `${headingId}-reset-confirm`;
  const resetHeadingId = `${headingId}-reset-heading`;
  const resetDescId = `${headingId}-reset-desc`;

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    userIdRef.current = userId;
    confirmingResetRef.current = confirmingReset;
    resetBusyRef.current = resetBusy;
  });

  useEffect(() => {
    return () => {
      resetRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (confirmingReset) {
      cancelResetRef.current?.focus();
    }
  }, [confirmingReset]);

  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        if (confirmingResetRef.current) {
          if (resetBusyRef.current) {
            return;
          }
          confirmingResetRef.current = false;
          setConfirmingReset(false);
          setResetError(null);
          resetButtonRef.current?.focus();
          return;
        }
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }
      const panel = panelRef.current;
      if (!panel) {
        return;
      }
      const focusable = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        return;
      }
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadOlderRequestRef.current += 1;
    resetRequestRef.current += 1;
    confirmingResetRef.current = false;
    resetBusyRef.current = false;
    setConfirmingReset(false);
    setResetBusy(false);
    setResetError(null);
    setResetNotice(null);
    setDevicesLoading(true);
    setDevicesError(null);
    setEventsLoading(true);
    setEventsError(null);
    setOlderError(null);
    setLoadingOlder(false);
    setHasMoreEvents(false);

    // An empty user id must never reach listActivity: the service omits
    // an empty user_id filter, which would load the GLOBAL feed and
    // present every student's events as this student's. Fail closed.
    const targetUserId = userId.trim();
    if (!targetUserId) {
      setDevices([]);
      setEvents([]);
      setDevicesError("We couldn’t load this student’s devices.");
      setEventsError("We couldn’t load this student’s activity.");
      setDevicesLoading(false);
      setEventsLoading(false);
      return () => {
        cancelled = true;
      };
    }

    async function loadDevicesData(): Promise<void> {
      try {
        const data = await listUserDevices(targetUserId);
        if (!cancelled) {
          setDevices(
            data
              .filter((row) => !row.user_id || row.user_id === targetUserId)
              .slice(0, MAX_DEVICES_RENDERED)
          );
        }
      } catch (err) {
        if (!cancelled) {
          setDevicesError(
            errorMessage(err, "We couldn’t load this student’s devices.")
          );
        }
      } finally {
        if (!cancelled) {
          setDevicesLoading(false);
        }
      }
    }

    async function loadEventsData(): Promise<void> {
      try {
        const data = await listActivity({ user_id: targetUserId, limit: PAGE_SIZE });
        if (!cancelled) {
          const rows = data
            .filter((row) => row.user_id === null || row.user_id === targetUserId)
            .slice(0, PAGE_SIZE);
          setEvents(rows);
          setHasMoreEvents(data.length >= PAGE_SIZE);
        }
      } catch (err) {
        if (!cancelled) {
          setEventsError(
            errorMessage(err, "We couldn’t load this student’s activity.")
          );
        }
      } finally {
        if (!cancelled) {
          setEventsLoading(false);
        }
      }
    }

    void Promise.all([loadDevicesData(), loadEventsData()]);
    return () => {
      cancelled = true;
    };
  }, [userId, reloadKey]);

  const summary = useMemo(() => {
    const totalLogins = events.filter((item) => item.event === "login").length;
    const violations = events.filter((item) => item.event === "violation").length;
    const documentIds = new Set<string>();
    for (const item of events) {
      if (
        item.doc_id &&
        (item.event === "doc_view" || item.event === "doc_open" || item.event === "doc_close")
      ) {
        documentIds.add(item.doc_id);
      }
    }
    let lastSeenIso: string | null = null;
    let lastSeenTime = Number.NEGATIVE_INFINITY;
    const candidates: string[] = [
      ...events.map((item) => item.at),
      ...devices.map((device) => device.last_seen),
    ];
    for (const candidate of candidates) {
      const timestamp = new Date(candidate).getTime();
      if (!Number.isNaN(timestamp) && timestamp > lastSeenTime) {
        lastSeenTime = timestamp;
        lastSeenIso = candidate;
      }
    }
    return {
      totalLogins,
      violations,
      documentsViewed: documentIds.size,
      lastSeenIso,
    };
  }, [devices, events]);

  const filteredEvents = useMemo(
    () => events.filter((item) => matchesTimelineFilter(item, timelineFilter)),
    [events, timelineFilter]
  );

  const groupedEvents = useMemo(() => {
    const sorted = [...filteredEvents].sort((a, b) => {
      const aTime = new Date(a.at).getTime();
      const bTime = new Date(b.at).getTime();
      const aValue = Number.isNaN(aTime) ? 0 : aTime;
      const bValue = Number.isNaN(bTime) ? 0 : bTime;
      return bValue - aValue || b.id - a.id;
    });
    return groupEventsByDay(sorted);
  }, [filteredEvents]);

  async function handleLoadOlder() {
    const targetUserId = userId.trim();
    if (!targetUserId || eventsLoading || loadingOlder || events.length === 0) {
      return;
    }
    if (events.length >= MAX_LOADED_EVENTS) {
      setHasMoreEvents(false);
      return;
    }
    const last = events[events.length - 1];
    if (!last) {
      return;
    }
    const requestId = loadOlderRequestRef.current + 1;
    loadOlderRequestRef.current = requestId;
    setLoadingOlder(true);
    setOlderError(null);
    try {
      const data = await listActivity({
        user_id: targetUserId,
        before_id: last.id,
        limit: PAGE_SIZE,
      });
      if (loadOlderRequestRef.current !== requestId) {
        return;
      }
      if (data.length === 0) {
        setHasMoreEvents(false);
        return;
      }
      const seen = new Set(events.map((entry) => entry.id));
      const room = Math.max(0, MAX_LOADED_EVENTS - events.length);
      const fresh = data
        .filter(
          (entry) =>
            (entry.user_id === null || entry.user_id === targetUserId) &&
            !seen.has(entry.id)
        )
        .slice(0, room);
      if (fresh.length === 0) {
        setHasMoreEvents(false);
        return;
      }
      setEvents([...events, ...fresh]);
      setHasMoreEvents(data.length >= PAGE_SIZE && events.length + fresh.length < MAX_LOADED_EVENTS);
    } catch (err) {
      if (loadOlderRequestRef.current !== requestId) {
        return;
      }
      setOlderError(errorMessage(err, "We couldn’t load older activity."));
    } finally {
      if (loadOlderRequestRef.current === requestId) {
        setLoadingOlder(false);
      }
    }
  }

  function startResetDevices() {
    if (devicesLoading || resetBusy) {
      return;
    }
    setResetNotice(null);
    setResetError(null);
    setConfirmingReset(true);
  }

  function cancelResetDevices() {
    if (resetBusy) {
      return;
    }
    confirmingResetRef.current = false;
    setConfirmingReset(false);
    setResetError(null);
    resetButtonRef.current?.focus();
  }

  async function handleResetDevices() {
    if (resetBusy) {
      return;
    }
    const ownerId = userId.trim();
    if (!ownerId) {
      return;
    }
    const requestId = resetRequestRef.current + 1;
    resetRequestRef.current = requestId;
    resetBusyRef.current = true;
    setResetBusy(true);
    setResetError(null);
    setResetNotice(null);

    function isCurrent(): boolean {
      return (
        resetRequestRef.current === requestId &&
        userIdRef.current.trim() === ownerId
      );
    }

    try {
      const deletedRaw = await resetUserDevices(ownerId);
      if (!isCurrent()) {
        return;
      }
      const deleted = Number.isFinite(deletedRaw)
        ? Math.max(0, Math.trunc(deletedRaw))
        : 0;

      try {
        const freshDevices = await listUserDevices(ownerId);
        if (!isCurrent()) {
          return;
        }
        setDevices(
          freshDevices
            .filter((row) => !row.user_id || row.user_id === ownerId)
            .slice(0, MAX_DEVICES_RENDERED)
        );
        setDevicesError(null);
      } catch (err) {
        if (!isCurrent()) {
          return;
        }
        setDevices([]);
        setDevicesError(
          errorMessage(
            err,
            "Devices were reset, but the list could not be reloaded."
          )
        );
      }

      if (!isCurrent()) {
        return;
      }
      confirmingResetRef.current = false;
      setConfirmingReset(false);
      setResetNotice(
        deleted === 1
          ? "1 device was reset. This student starts with a fresh device allowance."
          : `${formatCount(deleted)} devices were reset. This student starts with a fresh device allowance.`
      );
      resetButtonRef.current?.focus();
    } catch (err) {
      if (!isCurrent()) {
        return;
      }
      setResetError(
        errorMessage(err, "We couldn’t reset this student’s devices. Try again.")
      );
    } finally {
      if (isCurrent()) {
        resetBusyRef.current = false;
        setResetBusy(false);
      }
    }
  }

  function retryLoad() {
    setReloadKey((key) => key + 1);
  }

  const loadedNote = hasMoreEvents
    ? "Counts cover loaded activity — load older for more"
    : undefined;
  const displayName = safeDisplay(name, 200) || "Student";
  const displayEmail = safeDisplay(email, 254);

  return (
    <div className="fixed inset-0 z-50 flex min-w-0 max-w-full">
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-black/60"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="relative ml-auto flex h-dvh max-h-dvh w-full min-w-0 max-w-xl flex-col overflow-x-hidden overflow-y-auto overscroll-contain bg-card text-foreground shadow-2xl sm:border-l sm:border-border"
      >
        <header
          className="sticky top-0 z-10 min-w-0 border-b border-border bg-card pb-4 pt-[max(1rem,env(safe-area-inset-top))]"
          style={{
            paddingLeft: "max(1rem, env(safe-area-inset-left))",
            paddingRight: "max(1rem, env(safe-area-inset-right))",
          }}
        >
          <div className="flex min-w-0 items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h2 id={headingId} dir="auto" className="break-words text-start text-xl font-medium">
                {displayName}
              </h2>
              {displayEmail && (
                <p dir="auto" className="mt-1 min-w-0 break-all text-start text-base leading-6 text-muted-foreground">
                  {displayEmail}
                </p>
              )}
              <p className="mt-1 text-sm leading-5 text-muted-foreground">Student activity</p>
            </div>
            <button
              ref={closeButtonRef}
              type="button"
              onClick={onClose}
              aria-label="Close student activity"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          className="min-w-0 max-w-full space-y-8 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
          style={{
            paddingLeft: "max(1rem, env(safe-area-inset-left))",
            paddingRight: "max(1rem, env(safe-area-inset-right))",
          }}
        >
          <section aria-labelledby={summaryHeadingId} className="min-w-0 max-w-full">
            <h3 id={summaryHeadingId} className="text-base font-medium">
              Summary
            </h3>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <SummaryCard
                label="Total logins"
                value={eventsLoading && events.length === 0 ? "—" : formatCount(summary.totalLogins)}
                sublabel={loadedNote}
              />
              <SummaryCard
                label="Devices"
                value={
                  devicesLoading && devices.length === 0
                    ? "—"
                    : devicesError && devices.length === 0
                      ? "—"
                      : formatCount(devices.length)
                }
                sublabel={
                  devicesError && devices.length === 0
                    ? "Devices could not be loaded"
                    : undefined
                }
              />
              <SummaryCard
                label="Documents viewed"
                value={eventsLoading && events.length === 0 ? "—" : formatCount(summary.documentsViewed)}
                sublabel={loadedNote}
              />
              <SummaryCard
                label="Violations"
                value={eventsLoading && events.length === 0 ? "—" : formatCount(summary.violations)}
                sublabel={loadedNote}
              />
              <div className="col-span-2 min-w-0 sm:col-span-2">
                <SummaryCard
                  label="Last seen"
                  value={
                    (eventsLoading && events.length === 0 && devicesLoading && devices.length === 0) ||
                    !summary.lastSeenIso
                      ? eventsLoading || devicesLoading
                        ? "—"
                        : "Never"
                      : formatRelativeTime(summary.lastSeenIso)
                  }
                  sublabel={summary.lastSeenIso ? formatAbsoluteTime(summary.lastSeenIso) : undefined}
                />
              </div>
            </div>
          </section>

          <section aria-labelledby={devicesHeadingId} className="min-w-0 max-w-full">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 id={devicesHeadingId} className="text-base font-medium">
                  Devices
                </h3>
                {!devicesLoading && (
                  <p className="mt-1 text-base leading-6 text-muted-foreground">
                    {devices.length} {devices.length === 1 ? "device" : "devices"}
                  </p>
                )}
              </div>
              <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
                <ResendStudentCodeButton userId={userId} name={name} email={email} />
                <button
                  ref={resetButtonRef}
                  type="button"
                  onClick={startResetDevices}
                  disabled={devicesLoading || resetBusy}
                  aria-expanded={confirmingReset}
                  aria-controls={resetConfirmId}
                  className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg border border-destructive/50 bg-background px-4 text-base font-medium text-foreground touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-50"
                >
                  Reset devices
                </button>
              </div>
            </div>
            <p className="mt-2 text-sm leading-5 text-muted-foreground">
              Resetting clears the recorded devices so this student starts
              with a fresh device allowance.
            </p>

            {resetNotice && !confirmingReset && (
              <p
                role="status"
                aria-live="polite"
                className="mt-3 min-w-0 rounded-xl border border-secondary/40 bg-secondary/10 p-3 break-words text-base leading-6 text-foreground"
              >
                {resetNotice}
              </p>
            )}

            {confirmingReset && (
              <div
                id={resetConfirmId}
                role="group"
                aria-labelledby={resetHeadingId}
                aria-describedby={resetDescId}
                className="mt-3 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4"
              >
                <h4
                  id={resetHeadingId}
                  dir="auto"
                  className="min-w-0 break-words text-base font-medium leading-6 text-foreground"
                >
                  Reset devices for {displayName}?
                </h4>
                <p
                  id={resetDescId}
                  className="mt-1 min-w-0 break-words text-base leading-6 text-muted-foreground"
                >
                  This removes the recorded devices
                  {displayEmail ? (
                    <>
                      {" "}
                      for <span dir="auto" className="break-all">{displayEmail}</span>
                    </>
                  ) : null}
                  . The student’s next sign-in will count as a new device and
                  the allowance starts fresh. This cannot be undone.
                </p>
                {resetError && (
                  <p
                    role="alert"
                    aria-live="polite"
                    className="mt-3 min-w-0 break-words text-base leading-6 text-destructive"
                  >
                    {resetError}
                  </p>
                )}
                <div className="mt-4 flex min-w-0 flex-col gap-2 sm:flex-row sm:justify-end">
                  <button
                    ref={cancelResetRef}
                    type="button"
                    onClick={cancelResetDevices}
                    disabled={resetBusy}
                    className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-border bg-background px-4 text-base font-medium text-foreground touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-50 sm:w-auto"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleResetDevices()}
                    disabled={resetBusy}
                    className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:pointer-events-none disabled:opacity-50 sm:w-auto"
                  >
                    {resetBusy && (
                      <Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                    )}
                    {resetBusy ? "Resetting…" : "Reset devices"}
                  </button>
                </div>
              </div>
            )}

            {devicesLoading && devices.length === 0 ? (
              <div aria-busy="true" aria-label="Loading devices" className="mt-3 min-w-0 space-y-3">
                <span role="status" className="sr-only">
                  Loading devices…
                </span>
                {[0, 1].map((index) => (
                  <div
                    key={index}
                    className="h-36 animate-pulse rounded-xl border border-border bg-background/60 motion-reduce:animate-none"
                  />
                ))}
              </div>
            ) : devicesError && devices.length === 0 ? (
              <div
                role="alert"
                aria-live="polite"
                className="mt-3 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6"
              >
                <p className="font-medium">We couldn’t load devices.</p>
                <p className="mt-1 break-words text-muted-foreground">{devicesError}</p>
                <Button type="button" onClick={retryLoad} className="mt-3 min-h-11 w-full px-4 text-base sm:w-auto">
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  Try again
                </Button>
              </div>
            ) : devices.length === 0 ? (
              <p className="mt-3 rounded-xl border border-dashed border-border p-5 text-center text-base leading-6 text-muted-foreground">
                No devices recorded yet.
              </p>
            ) : (
              <>
                {devicesError && (
                  <div
                    role="alert"
                    aria-live="polite"
                    className="mt-3 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <p className="min-w-0 break-words">{devicesError} Showing the last loaded devices.</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={retryLoad}
                      className="min-h-11 w-full shrink-0 px-4 text-base sm:w-auto"
                    >
                      Try again
                    </Button>
                  </div>
                )}
                <div className="mt-3 min-w-0 max-w-full space-y-3">
                  {devices.map((device) => {
                    const label = deviceLabel(device);
                    const typeText = deviceTypeText(device.device_type);
                    const ip = safeDisplay(device.last_ip, 64);
                    const screen = safeDisplay(device.screen, 32);
                    const language = safeDisplay(device.language, 64);
                    const timezone = safeDisplay(device.timezone, 64);
                    return (
                      <article
                        key={device.device_id}
                        className="min-w-0 max-w-full rounded-xl border border-border bg-background/60 p-4"
                      >
                        <div className="flex min-w-0 items-start gap-3">
                          <span
                            aria-hidden="true"
                            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground"
                          >
                            <DeviceIcon deviceType={device.device_type} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="break-words text-base leading-6 font-medium text-start text-foreground">
                              {typeText.phrase}
                            </p>
                            <p
                              dir="auto"
                              className="mt-0.5 min-w-0 break-words text-start text-base leading-6 text-muted-foreground"
                            >
                              <span>{typeText.label}</span>
                              {label ? <span> · {label}</span> : null}
                            </p>
                          </div>
                          <CountryBadge country={device.last_country} />
                        </div>
                        <dl className="mt-4 grid grid-cols-2 gap-3 text-base leading-6">
                          <div className="min-w-0">
                            <dt className="text-xs text-muted-foreground">
                              First seen
                            </dt>
                            <dd className="mt-1 min-w-0">
                              <SeenValue iso={device.first_seen} />
                            </dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-xs text-muted-foreground">
                              Last seen
                            </dt>
                            <dd className="mt-1 min-w-0">
                              <SeenValue iso={device.last_seen} />
                            </dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="break-words text-xs text-muted-foreground">
                              IP address
                            </dt>
                            <dd className="mt-1 min-w-0 break-all font-mono text-sm leading-5">
                              {ip || "—"}
                            </dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-xs text-muted-foreground">
                              Logins
                            </dt>
                            <dd className="mt-1 tabular-nums">
                              {formatCount(device.login_count)}
                            </dd>
                          </div>
                          {screen && (
                            <div className="min-w-0">
                              <dt className="text-xs text-muted-foreground">
                                Screen
                              </dt>
                              <dd className="mt-1 break-words">{screen}</dd>
                            </div>
                          )}
                          {language && (
                            <div className="min-w-0">
                              <dt className="text-xs text-muted-foreground">
                                Language
                              </dt>
                              <dd dir="auto" className="mt-1 break-words text-start">{language}</dd>
                            </div>
                          )}
                          {timezone && (
                            <div className="min-w-0 col-span-2">
                              <dt className="text-xs text-muted-foreground">
                                Timezone
                              </dt>
                              <dd className="mt-1 break-words">{timezone}</dd>
                            </div>
                          )}
                        </dl>
                      </article>
                    );
                  })}
                </div>
              </>
            )}
          </section>

          <section aria-labelledby={timelineHeadingId} className="min-w-0 max-w-full">
            <h3 id={timelineHeadingId} className="text-base font-medium">
              Timeline
            </h3>
            <p className="mt-1 text-base leading-6 text-muted-foreground">Newest first, grouped by day</p>

            <div
              role="group"
              aria-label="Filter timeline"
              className="mt-3 flex min-w-0 max-w-full flex-wrap gap-2"
            >
              {TIMELINE_FILTERS.map((filter) => {
                const active = filter.key === timelineFilter;
                return (
                  <Button
                    key={filter.key}
                    type="button"
                    variant={active ? "default" : "outline"}
                    aria-pressed={active}
                    onClick={() => setTimelineFilter(filter.key)}
                    className="min-h-11 rounded-lg px-4 text-base"
                  >
                    {filter.label}
                  </Button>
                );
              })}
            </div>

            {eventsLoading && events.length === 0 ? (
              <div aria-busy="true" aria-label="Loading timeline" className="mt-4 min-w-0 space-y-3">
                <span role="status" className="sr-only">
                  Loading timeline…
                </span>
                {[0, 1, 2].map((index) => (
                  <div
                    key={index}
                    className="h-24 animate-pulse rounded-xl border border-border bg-background/60 motion-reduce:animate-none"
                  />
                ))}
              </div>
            ) : eventsError && events.length === 0 ? (
              <div
                role="alert"
                aria-live="polite"
                className="mt-4 min-w-0 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6"
              >
                <p className="font-medium">We couldn’t load the timeline.</p>
                <p className="mt-1 break-words text-muted-foreground">{eventsError}</p>
                <Button type="button" onClick={retryLoad} className="mt-3 min-h-11 w-full px-4 text-base sm:w-auto">
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  Try again
                </Button>
              </div>
            ) : events.length === 0 ? (
              <p className="mt-4 rounded-xl border border-dashed border-border p-5 text-center text-base leading-6 text-muted-foreground">
                No activity recorded yet.
              </p>
            ) : (
              <>
                {eventsError && (
                  <div
                    role="alert"
                aria-live="polite"
                    className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <p className="min-w-0 break-words">{eventsError} Showing the last loaded timeline.</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={retryLoad}
                      className="min-h-11 w-full shrink-0 px-4 text-base sm:w-auto"
                    >
                      Try again
                    </Button>
                  </div>
                )}

                {filteredEvents.length === 0 ? (
                  <div className="mt-4 min-w-0 rounded-xl border border-dashed border-border p-5 text-center">
                    <p className="text-base leading-6 text-muted-foreground">No events match this filter.</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setTimelineFilter("all")}
                      className="mt-3 min-h-11 w-full px-4 text-base sm:w-auto"
                    >
                      Show all events
                    </Button>
                  </div>
                ) : (
                  <div className="mt-4 min-w-0 max-w-full space-y-6">
                    {groupedEvents.map((group) => (
                      <section key={group.key} aria-label={group.label} className="min-w-0 max-w-full">
                        <h4 className="break-words text-base leading-6 font-medium text-foreground">{group.label}</h4>
                        <ul className="mt-2 min-w-0 max-w-full divide-y divide-border overflow-hidden rounded-xl border border-border bg-background/60">
                          {group.events.map((item) => (
                            <TimelineRow key={item.id} item={item} />
                          ))}
                        </ul>
                      </section>
                    ))}
                  </div>
                )}

                {olderError && (
                  <div
                    role="alert"
                    aria-live="polite"
                    className="mt-4 flex min-w-0 flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <p className="min-w-0 break-words">{olderError}</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleLoadOlder()}
                      disabled={eventsLoading || loadingOlder}
                      className="min-h-11 w-full shrink-0 px-4 text-base sm:w-auto"
                    >
                      Try again
                    </Button>
                  </div>
                )}

                {hasMoreEvents && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleLoadOlder()}
                    disabled={eventsLoading || loadingOlder}
                    className="mt-4 min-h-11 w-full px-4 text-base"
                    aria-label="Load older timeline events"
                  >
                    {loadingOlder ? (
                      <Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
                    ) : null}
                    {loadingOlder ? "Loading…" : "Load older"}
                  </Button>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
