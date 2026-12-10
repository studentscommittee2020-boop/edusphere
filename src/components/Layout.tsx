import { Outlet, useLocation } from "react-router-dom";
import Sidebar from "./Sidebar";

export default function Layout() {
  // The document reader takes the whole screen: no side bar or top bar around it.
  const reading = useLocation().pathname.startsWith("/doc/");
  return (
    <div className="flex min-h-[100dvh] w-full min-w-0 max-w-full flex-col overflow-x-clip bg-background text-foreground">
      <a
        href="#main-content"
        className="sr-only inline-flex min-h-11 touch-manipulation items-center focus:not-sr-only focus:fixed focus:start-4 focus:top-[max(1rem,env(safe-area-inset-top))] focus:z-50 focus:rounded-lg focus:bg-primary focus:px-4 focus:py-3 focus:text-base focus:font-medium focus:text-primary-foreground"
      >
        Skip to main content
      </a>

      {reading ? null : <Sidebar />}

      <main
        id="main-content"
        tabIndex={-1}
        className={`min-h-[100dvh] w-full min-w-0 max-w-full flex-1 scroll-mt-[calc(env(safe-area-inset-top,0px)+61px)] pb-[max(0px,env(safe-area-inset-bottom))] outline-none lg:scroll-mt-0 ${reading ? "" : "lg:pl-64"}`}
      >
        <Outlet />
      </main>
    </div>
  );
}
