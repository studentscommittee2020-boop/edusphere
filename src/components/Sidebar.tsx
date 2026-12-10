import { useEffect, useRef, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import {
  BookOpen,
  GraduationCap,
  LogOut,
  Menu,
  ShieldCheck,
  X,
  type LucideIcon,
} from "lucide-react";
import { useAuth } from "@/contexts/AuthContext";
import { useAppStore } from "@/store/appStore";
import type { Role } from "@/types/portal";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
}

const ROLE_LABEL: Record<Role, string> = {
  student: "Student",
  council: "Council",
  owner: "Owner",
};

const LINK_CLASSES =
  "inline-flex min-h-12 w-full min-w-0 touch-manipulation items-center gap-3 rounded-lg px-3 text-base font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const BUTTON_CLASSES =
  "inline-flex min-h-12 w-full min-w-0 touch-manipulation items-center justify-center gap-2 rounded-lg border border-border bg-background px-4 text-base font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background";
const CLOSE_BUTTON_CLASSES =
  "inline-flex min-h-12 min-w-12 shrink-0 touch-manipulation items-center justify-center rounded-lg text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function initialsFor(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  const initials = parts
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
  return initials.length > 0 ? initials : "?";
}

export default function Sidebar() {
  const { role, isStaff, fullName, email, signOut } = useAuth();
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const setSidebarOpen = useAppStore((state) => state.setSidebarOpen);
  const navigate = useNavigate();
  const location = useLocation();

  const panelRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);
  const returnFocusRef = useRef<boolean>(false);
  const signingOutRef = useRef<boolean>(false);

  const closeDrawer = (returnFocus: boolean): void => {
    returnFocusRef.current = returnFocus;
    setSidebarOpen(false);
  };

  async function handleSignOut(): Promise<void> {
    if (signingOutRef.current) {
      return;
    }
    signingOutRef.current = true;
    setSidebarOpen(false);
    try {
      await signOut();
    } finally {
      signingOutRef.current = false;
      navigate("/login", { replace: true });
    }
  }

  // Close the mobile drawer whenever the route changes.
  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname, setSidebarOpen]);

  useEffect(() => {
    if (!sidebarOpen) {
      if (wasOpenRef.current && returnFocusRef.current) {
        menuButtonRef.current?.focus({ preventScroll: true });
      }
      wasOpenRef.current = false;
      returnFocusRef.current = false;
      return undefined;
    }

    wasOpenRef.current = true;

    const focusFrame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus({ preventScroll: true });
    });

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        returnFocusRef.current = true;
        setSidebarOpen(false);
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
          'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => !element.hasAttribute("disabled"));

      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        return;
      }

      const activeElement = document.activeElement;
      if (!activeElement || !panel.contains(activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const desktopQuery = window.matchMedia("(min-width: 1024px)");
    const handleDesktopChange = (event: MediaQueryListEvent): void => {
      if (event.matches) {
        setSidebarOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    desktopQuery.addEventListener("change", handleDesktopChange);

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", handleKeyDown, true);
      desktopQuery.removeEventListener("change", handleDesktopChange);
      document.body.style.overflow = previousOverflow;
    };
  }, [setSidebarOpen, sidebarOpen]);

  const displayName = fullName?.trim() ? fullName : email ?? "Signed in";
  const roleLabel = role ? ROLE_LABEL[role] : null;

  const navItems: NavItem[] = [
    { to: "/library", label: "Library", icon: BookOpen, end: true },
    ...(isStaff
      ? [{ to: "/council", label: "Council", icon: ShieldCheck } as NavItem]
      : []),
  ];

  function renderPrimaryNav(): ReactNode {
    return navItems.map((item) => {
      const Icon = item.icon;
      return (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end ?? false}
          onClick={() => setSidebarOpen(false)}
          className={({ isActive }) =>
            `${LINK_CLASSES} ${
              isActive
                ? "bg-primary/10 text-primary"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            }`
          }
        >
          <Icon aria-hidden="true" className="h-5 w-5 shrink-0" />
          <span className="min-w-0 truncate">{item.label}</span>
        </NavLink>
      );
    });
  }

  function renderUserSummary(): ReactNode {
    return (
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-medium text-primary-foreground"
        >
          {initialsFor(displayName)}
        </span>
        <span className="min-w-0 flex-1 text-start">
          <span
            dir="auto"
            title={displayName}
            className="block truncate text-base font-medium text-foreground"
          >
            {displayName}
          </span>
          {email ? (
            <span
              dir="auto"
              title={email}
              className="block truncate text-sm text-muted-foreground"
            >
              {email}
            </span>
          ) : null}
          {roleLabel ? (
            <span className="mt-1 block text-xs text-muted-foreground">
              {roleLabel}
            </span>
          ) : null}
        </span>
      </div>
    );
  }

  function renderSignOutButton(): ReactNode {
    return (
      <button
        type="button"
        onClick={() => {
          void handleSignOut();
        }}
        className={BUTTON_CLASSES}
      >
        <LogOut aria-hidden="true" className="h-5 w-5 shrink-0" />
        Sign out
      </button>
    );
  }

  const brand = (
    <Link
      to="/library"
      aria-label="EduSphere Student Portal home"
      onClick={() => setSidebarOpen(false)}
      className="inline-flex min-h-11 min-w-0 flex-1 touch-manipulation items-center gap-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <GraduationCap aria-hidden="true" className="h-5 w-5" />
      </span>
      <span className="min-w-0 leading-tight">
        <span
          title="EduSphere"
          className="block truncate font-display text-base font-medium text-foreground"
        >
          EduSphere
        </span>
        <span
          title="Student Portal"
          className="block truncate text-xs text-muted-foreground"
        >
          Student Portal
        </span>
      </span>
    </Link>
  );

  return (
    <>
      <aside
        aria-label="Primary sidebar"
        className="fixed inset-y-0 start-0 z-40 hidden w-64 flex-col border-e border-border bg-card text-card-foreground lg:flex"
      >
        <div className="border-b border-border px-4 py-4">{brand}</div>
        <nav aria-label="Primary" className="flex-1 space-y-1 px-3 py-4">
          {renderPrimaryNav()}
        </nav>
        <div className="space-y-4 border-t border-border px-4 py-4">
          {renderUserSummary()}
          {renderSignOutButton()}
        </div>
      </aside>

      <header
        className="sticky top-0 z-40 border-b border-border bg-card text-card-foreground lg:hidden"
        style={{
          paddingTop: "env(safe-area-inset-top)",
          paddingInlineStart: "env(safe-area-inset-left)",
          paddingInlineEnd: "env(safe-area-inset-right)",
        }}
      >
        <div className="flex min-w-0 items-center justify-between gap-3 ps-4 pe-4 py-2">
          {brand}
          <button
            ref={menuButtonRef}
            type="button"
            aria-expanded={sidebarOpen}
            aria-controls="mobile-navigation-drawer"
            aria-label={sidebarOpen ? "Close navigation" : "Open navigation"}
            onClick={() =>
              sidebarOpen ? closeDrawer(true) : setSidebarOpen(true)
            }
            className={CLOSE_BUTTON_CLASSES}
          >
            {sidebarOpen ? (
              <X aria-hidden="true" className="h-5 w-5" />
            ) : (
              <Menu aria-hidden="true" className="h-5 w-5" />
            )}
          </button>
        </div>
      </header>

      {sidebarOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div
            aria-hidden="true"
            onClick={() => closeDrawer(false)}
            className="animate-fade-in absolute inset-0 bg-black/70 backdrop-blur-sm"
          />
          <aside
            ref={panelRef}
            id="mobile-navigation-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
            className="animate-drawer-in absolute inset-y-0 start-0 flex h-[100dvh] w-[min(85vw,320px)] max-w-[320px] flex-col border-e border-border bg-card text-card-foreground"
          >
            <div
              className="flex min-w-0 items-center justify-between gap-2 border-b border-border ps-4 pe-4 pb-3"
              style={{
                paddingTop: "max(0.75rem, env(safe-area-inset-top))",
                paddingInlineStart: "max(1rem, env(safe-area-inset-left))",
                paddingInlineEnd: "max(1rem, env(safe-area-inset-right))",
              }}
            >
              {brand}
              <button
                ref={closeButtonRef}
                type="button"
                aria-label="Close navigation"
                onClick={() => closeDrawer(true)}
                className={CLOSE_BUTTON_CLASSES}
              >
                <X aria-hidden="true" className="h-5 w-5" />
              </button>
            </div>

            <div
              className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain"
              style={{
                paddingBottom: "max(1rem, env(safe-area-inset-bottom))",
              }}
            >
              <nav
                aria-label="Primary"
                className="flex-1 space-y-1 ps-3 pe-3 py-4"
                style={{
                  paddingInlineStart: "max(0.75rem, env(safe-area-inset-left))",
                  paddingInlineEnd: "max(0.75rem, env(safe-area-inset-right))",
                }}
              >
                {renderPrimaryNav()}
              </nav>
              <div
                className="space-y-4 border-t border-border ps-4 pe-4 py-4"
                style={{
                  paddingInlineStart: "max(1rem, env(safe-area-inset-left))",
                  paddingInlineEnd: "max(1rem, env(safe-area-inset-right))",
                }}
              >
                {renderUserSummary()}
                {renderSignOutButton()}
              </div>
            </div>
          </aside>
        </div>
      ) : null}
    </>
  );
}
