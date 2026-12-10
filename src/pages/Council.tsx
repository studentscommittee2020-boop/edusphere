import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import {
  Activity as ActivityIcon,
  Bell,
  BookOpen,
  HardDrive,
  ClipboardList,
  FileText,
  KeyRound,
  LayoutDashboard,
  Shield,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import AccessCodesPanel from "@/components/council/AccessCodesPanel";
import ActivityPanel from "@/components/council/ActivityPanel";
import AlertsPanel from "@/components/council/AlertsPanel";
import CouncilAccountsPanel from "@/components/council/CouncilAccountsPanel";
import FilesPanel from "@/components/council/FilesPanel";
import OverviewPanel from "@/components/council/OverviewPanel";
import SecurityPanel from "@/components/council/SecurityPanel";
import StorageHub from "@/components/council/StorageHub";
import StudentActivityDrawer from "@/components/council/StudentActivityDrawer";
import StudentsPanel from "@/components/council/StudentsPanel";
import Library, { type LibrarySection } from "@/pages/Library";
import { getStats } from "@/services/portalApi";
import { cn } from "@/lib/utils";

type TabId =
  | "overview"
  | "files"
  | "storage"
  | "security"
  | "students"
  | "activity"
  | "alerts"
  | "access-codes"
  | "council"
  | "library-exams"
  | "library-mock"
  | "library-summaries";

interface TabDef {
  id: TabId;
  label: string;
  icon: LucideIcon;
  section?: LibrarySection;
  separatorBefore?: boolean;
}

interface SelectedStudent {
  userId: string;
  name: string;
  email: string;
}

// Contract v3.9: every tab is visible to council AND owner. Only the
// controls inside CouncilAccountsPanel are owner-only (create/remove there
// are hidden for council; the tab and the read-only list stay visible).
// The last three tabs are the student library sections embedded in the
// console; their documents open in the same stamped viewer (/doc/:id).
const TABS: TabDef[] = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "files", label: "Files", icon: FileText },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "security", label: "Security", icon: ShieldCheck },
  { id: "students", label: "Students", icon: Users },
  { id: "activity", label: "Activity", icon: ActivityIcon },
  { id: "alerts", label: "Alerts", icon: Bell },
  { id: "access-codes", label: "Access codes", icon: KeyRound },
  { id: "council", label: "Council accounts", icon: Shield },
  {
    id: "library-exams",
    label: "Previous exams",
    icon: FileText,
    section: "exams",
    separatorBefore: true,
  },
  {
    id: "library-mock",
    label: "Mock exams",
    icon: ClipboardList,
    section: "mock",
  },
  {
    id: "library-summaries",
    label: "Summaries",
    icon: BookOpen,
    section: "summaries",
  },
];

export default function Council() {
  const { isOwner, isStaff, isLoading: authLoading, user, email, role } =
    useAuth();
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [alertsOpen, setAlertsOpen] = useState(0);
  const [selectedStudent, setSelectedStudent] =
    useState<SelectedStudent | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const tabListRef = useRef<HTMLDivElement | null>(null);

  // Identity of the signed-in staff account, or null when signed out /
  // not staff. Keyed on the account (not just on mounted-ness) so that
  // signing out — or switching account on a shared phone without this
  // page unmounting — drops the previous account's badge, closes the
  // student drawer, remounts every panel (see the section key below)
  // and refetches with the new caller's permissions. The server remains
  // the authority; this gate only stops this shell from rendering (and
  // firing) staff panels for a caller who is not currently staff.
  const staffIdentity = isStaff
    ? (user?.id ?? email ?? role ?? "staff")
    : null;

  useEffect(() => {
    setSelectedStudent(null);
  }, [staffIdentity]);

  useEffect(() => {
    if (!staffIdentity) {
      setAlertsOpen(0);
      return;
    }
    let cancelled = false;
    setAlertsOpen(0);
    getStats()
      .then((stats) => {
        if (!cancelled) {
          setAlertsOpen(stats.alerts_open ?? 0);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAlertsOpen(0);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [staffIdentity]);

  const handleOpenStudent = useCallback(
    (userId: string, name: string, email: string) => {
      setSelectedStudent({ userId, name, email });
    },
    []
  );

  const selectedIndex = Math.max(
    0,
    TABS.findIndex((tab) => tab.id === activeTab)
  );
  const safeAlertsOpen = Number.isFinite(alertsOpen)
    ? Math.max(0, Math.trunc(alertsOpen))
    : 0;
  const alertsBadgeLabel = safeAlertsOpen > 99 ? "99+" : String(safeAlertsOpen);

  const panels: Record<TabId, ReactNode> = {
    overview: (
      <OverviewPanel
        onOpenStudent={handleOpenStudent}
        hideOwnerLogins={!isOwner}
      />
    ),
    files: <FilesPanel />,
    storage: <StorageHub />,
    security: <SecurityPanel />,
    students: <StudentsPanel onOpenStudent={handleOpenStudent} />,
    activity: <ActivityPanel hideOwnerRows={!isOwner} />,
    alerts: <AlertsPanel />,
    "access-codes": <AccessCodesPanel />,
    council: <CouncilAccountsPanel />,
    "library-exams": <Library embeddedSection="exams" />,
    "library-mock": <Library embeddedSection="mock" />,
    "library-summaries": <Library embeddedSection="summaries" />,
  };

  // Keep the selected tab visible inside its own horizontally scrolling
  // container. Scroll the container only (never the page/window), so a
  // phone's layout viewport can never be widened by tab navigation.
  const scrollTabIntoView = useCallback((index: number) => {
    const container = tabListRef.current;
    const button = tabRefs.current[index];
    if (!container || !button) {
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const padding = 8;
    if (buttonRect.left < containerRect.left) {
      container.scrollBy({
        left: buttonRect.left - containerRect.left - padding,
        behavior: "auto",
      });
    } else if (buttonRect.right > containerRect.right) {
      container.scrollBy({
        left: buttonRect.right - containerRect.right + padding,
        behavior: "auto",
      });
    }
  }, []);

  useEffect(() => {
    scrollTabIntoView(selectedIndex);
  }, [scrollTabIntoView, selectedIndex]);

  useEffect(() => {
    const handleResize = () => {
      scrollTabIntoView(selectedIndex);
    };
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
    };
  }, [scrollTabIntoView, selectedIndex]);

  if (!staffIdentity) {
    return (
      <div className="mx-auto min-h-[100dvh] w-full max-w-[min(72rem,100%)] min-w-0 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))] sm:px-6 sm:pb-[max(2rem,env(safe-area-inset-bottom))] sm:pt-[max(2rem,env(safe-area-inset-top))] lg:px-8">
        <p role="status" className="text-base text-muted-foreground">
          {authLoading ? "Loading council console…" : "Signed out."}
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto min-h-[100dvh] w-full max-w-[min(72rem,100%)] min-w-0 px-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[max(1.5rem,env(safe-area-inset-top))] sm:px-6 sm:pb-[max(2rem,env(safe-area-inset-bottom))] sm:pt-[max(2rem,env(safe-area-inset-top))] lg:px-8">
      <header className="min-w-0 max-w-full">
        <p className="eyebrow">Student council</p>
        <h1 className="mt-2 text-2xl font-semibold sm:text-3xl">Council console</h1>
        <p className="mt-2 max-w-2xl text-base leading-relaxed text-muted-foreground">
          Upload study materials, manage the shared access codes students use
          to sign in, keep student access up to date, and browse the library
          exactly as students see it.
        </p>
      </header>

      <div
        ref={tabListRef}
        role="tablist"
        aria-label="Council sections"
        aria-orientation="horizontal"
        className="relative mt-6 flex max-w-full min-w-0 snap-x snap-mandatory gap-1 overflow-x-auto overscroll-x-contain border-b border-border [-webkit-overflow-scrolling:touch] [scroll-padding-inline:1rem] sm:snap-none md:flex-wrap md:overflow-x-visible"
        onKeyDown={(event) => {
          let nextIndex: number | null = null;
          if (event.key === "ArrowRight") {
            nextIndex = (selectedIndex + 1) % TABS.length;
          } else if (event.key === "ArrowLeft") {
            nextIndex = (selectedIndex - 1 + TABS.length) % TABS.length;
          } else if (event.key === "Home") {
            nextIndex = 0;
          } else if (event.key === "End") {
            nextIndex = TABS.length - 1;
          }
          if (nextIndex === null) {
            return;
          }
          event.preventDefault();
          const nextTab = TABS[nextIndex];
          if (!nextTab) {
            return;
          }
          setActiveTab(nextTab.id);
          const target = tabRefs.current[nextIndex];
          // preventScroll stops the browser from scrolling the page to the
          // focused tab; the container scroll below keeps it visible inside
          // the tab bar itself.
          target?.focus({ preventScroll: true });
          scrollTabIntoView(nextIndex);
        }}
      >
        {TABS.map((tab, index) => {
          const Icon = tab.icon;
          const selected = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`council-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`council-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "inline-flex min-h-11 shrink-0 touch-manipulation snap-start items-center gap-2 whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4",
                tab.separatorBefore && "ms-3 sm:ms-4",
                selected
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              )}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              {tab.label}
              {tab.id === "alerts" && safeAlertsOpen > 0 ? (
                <>
                  <span
                    aria-hidden="true"
                    className="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded bg-primary px-1.5 text-xs font-semibold leading-none text-primary-foreground tabular-nums"
                  >
                    {alertsBadgeLabel}
                  </span>
                  <span className="sr-only">({safeAlertsOpen} open alerts)</span>
                </>
              ) : null}
            </button>
          );
        })}
      </div>

      <div className="mt-6 min-w-0 max-w-full">
        <section
          key={staffIdentity}
          role="tabpanel"
          id={`council-panel-${activeTab}`}
          aria-labelledby={`council-tab-${activeTab}`}
          className="min-w-0 max-w-full"
        >
          {panels[activeTab]}
        </section>
      </div>

      {selectedStudent ? (
        <StudentActivityDrawer
          userId={selectedStudent.userId}
          name={selectedStudent.name}
          email={selectedStudent.email}
          onClose={() => setSelectedStudent(null)}
        />
      ) : null}
    </div>
  );
}
