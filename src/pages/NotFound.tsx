import { Link } from "react-router-dom";
import { ArrowLeft, BookOpen } from "lucide-react";

export default function NotFound() {
  return (
    <main
      className="flex min-h-[100dvh] w-full min-w-0 max-w-full items-center justify-center bg-background px-4 py-12 text-foreground"
      style={{
        paddingTop: "max(3rem, env(safe-area-inset-top))",
        paddingBottom: "max(3rem, env(safe-area-inset-bottom))",
        paddingInlineStart: "max(1rem, env(safe-area-inset-left))",
        paddingInlineEnd: "max(1rem, env(safe-area-inset-right))",
      }}
    >
      <div className="w-full min-w-0 max-w-md text-center">
        <p
          aria-hidden="true"
          className="text-5xl font-medium leading-none tabular-nums text-muted-foreground"
        >
          404
        </p>
        <h1 className="mt-4 text-2xl font-medium">Page not found</h1>
        <p className="mt-3 text-base leading-relaxed text-muted-foreground">
          The page you are looking for does not exist or has been moved.
        </p>
        <div className="mt-8 flex flex-col justify-center gap-3 sm:flex-row">
          <Link
            to="/"
            className="inline-flex min-h-12 w-full touch-manipulation items-center justify-center gap-2 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:w-auto"
          >
            <BookOpen aria-hidden="true" className="h-5 w-5 shrink-0" />
            Go to library
          </Link>
          <button
            type="button"
            onClick={() => window.history.back()}
            className="inline-flex min-h-12 w-full touch-manipulation items-center justify-center gap-2 rounded-lg border border-border px-4 text-base font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:w-auto"
          >
            <ArrowLeft aria-hidden="true" className="h-5 w-5 shrink-0" />
            Go back
          </button>
        </div>
      </div>
    </main>
  );
}
