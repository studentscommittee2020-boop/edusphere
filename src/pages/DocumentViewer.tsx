import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AlertTriangle, ArrowLeft, Loader2, RotateCcw, ShieldCheck } from 'lucide-react';
import {
  FOCUS_VISIBLE_CLASS,
  WatermarkedPdf,
  normalizeViewCode,
} from '@/components/WatermarkedPdf';
import { useAuth } from '@/contexts/AuthContext';
import { getDocumentAccess } from '@/services/portalApi';
import {
  installViewerGuards,
  trackDocClose,
  trackDocOpen,
} from '@/lib/tracker';
import type { DocKind, DocumentAccess } from '@/types/portal';

function formatKind(kind: DocKind): string {
  switch (kind) {
    case 'past_exam':
      return 'Past exam';
    case 'mock_exam':
      return 'Mock exam';
    case 'guide':
      return 'Study guide';
    case 'notes':
      return 'Notes';
    case 'other':
      return 'Document';
    default:
      return 'Document';
  }
}

function isTermsRequiredFailure(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const codeValue: unknown = (error as { code?: unknown }).code;
    if (
      typeof codeValue === 'string' &&
      codeValue.trim().toLowerCase() === 'terms_required'
    ) {
      return true;
    }
  }

  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const normalized = message.trim().toLowerCase();
  return (
    normalized.includes('terms_required') ||
    normalized.includes('accept the terms first')
  );
}

function toUserFacingLoadError(error: unknown): string {
  const rawMessage =
    error instanceof Error
      ? error.message.trim()
      : typeof error === 'string'
        ? error.trim()
        : '';
  if (!rawMessage) {
    return 'This document could not be opened. Please try again.';
  }

  const lower = rawMessage.toLowerCase();

  // Two-step delivery (v4): a grant that expired, was already used, or
  // does not match this user/document/device is reported by the server
  // as "Open the document again." Retrying re-runs getDocumentAccess,
  // which issues a fresh grant, so explain that instead of surfacing
  // the bare server sentence.
  if (lower.includes('open the document again')) {
    return 'This secure link expired before the document could open. Please try again.';
  }
  if (lower.includes('opening documents very quickly')) {
    return 'You are opening documents very quickly. Wait a few minutes and try again.';
  }
  if (lower.includes('grant')) {
    return 'This document could not be opened securely. Please try again.';
  }

  // Anything else is shown only after stripping control characters and
  // capping the length: a compromised or buggy server must not be able
  // to paint an unbounded, multi-line or bidi-spoofed message over the
  // viewer, and transport internals (stack traces, SQL, file paths)
  // must never reach a student.
  const cleaned = rawMessage
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
    .trim();
  if (!cleaned) {
    return 'This document could not be opened. Please try again.';
  }
  const cleanedLower = cleaned.toLowerCase();
  if (
    cleanedLower.includes('stack') ||
    cleanedLower.includes('exception') ||
    cleanedLower.includes('sql') ||
    cleanedLower.includes('at object.') ||
    cleanedLower.includes('.ts:') ||
    cleanedLower.includes('.tsx:')
  ) {
    return 'This document could not be opened. Please try again.';
  }
  return cleaned;
}

export default function DocumentViewer() {
  const params = useParams();
  const navigate = useNavigate();
  const documentId = params.id;
  const { isStaff } = useAuth();

  // Students return to the library; council and owner return to the
  // council console, which is where staff browse documents from.
  const backPath = isStaff ? '/council' : '/library';
  const backLabel = isStaff ? 'Back to council' : 'Back to library';

  const [access, setAccess] = useState<DocumentAccess | null>(null);
  const [accessDocumentId, setAccessDocumentId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorDocumentId, setErrorDocumentId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const viewerRef = useRef<HTMLDivElement | null>(null);
  const openStartedAtRef = useRef<number | null>(null);
  const highestPageRef = useRef(1);
  const sessionOpenRef = useRef(false);
  const activeTrackingDocumentRef = useRef<string | null>(null);

  // Only content fetched for the document currently in the URL may be
  // shown. Without this gate, navigating directly from one document to
  // another renders the previous document (and its watermark identity)
  // for a frame under the new URL until the load effect clears state.
  const visibleAccess: DocumentAccess | null =
    documentId !== undefined && accessDocumentId === documentId ? access : null;
  const visibleError: string | null =
    documentId === undefined ? error : errorDocumentId === documentId ? error : null;
  const isLoading = !visibleAccess && !visibleError;
  const visibleViewCode = visibleAccess
    ? normalizeViewCode(visibleAccess.watermark.viewCode)
    : null;

  useEffect(() => {
    let cancelled = false;

    setAccess(null);
    setAccessDocumentId(null);
    setError(null);
    setErrorDocumentId(null);

    if (!documentId) {
      setError('Document not found.');
      setErrorDocumentId(null);
      return () => {
        cancelled = true;
      };
    }

    const requestedDocumentId = documentId;

    const loadAccess = async (): Promise<void> => {
      try {
        const result = await getDocumentAccess(requestedDocumentId);
        if (cancelled) return;
        setAccess(result);
        setAccessDocumentId(requestedDocumentId);
      } catch (loadError: unknown) {
        if (cancelled) return;
        if (isTermsRequiredFailure(loadError)) {
          // Students must accept the current terms before a document
          // opens (v4). The server only returns this for students;
          // staff are exempt. Replace the broken document entry so
          // Back does not loop into the same failing load, and carry
          // the intended destination for the terms page. The id is
          // URI-encoded so a crafted route segment can never smuggle
          // a second path segment (or query) into the return target.
          const safeReturnPath = `/doc/${encodeURIComponent(requestedDocumentId)}`;
          navigate('/terms', {
            replace: true,
            state: {
              from: safeReturnPath,
              returnTo: safeReturnPath,
            },
          });
          return;
        }
        setError(toUserFacingLoadError(loadError));
        setErrorDocumentId(requestedDocumentId);
      }
    };

    void loadAccess();

    return () => {
      cancelled = true;
    };
  }, [documentId, reloadKey, navigate]);

  useEffect(() => {
    if (!documentId) return undefined;

    const element = viewerRef.current;
    if (!element) return undefined;

    return installViewerGuards(element, documentId);
  }, [documentId]);

  useEffect(() => {
    if (!documentId || !visibleAccess) return undefined;

    const trackingDocumentId = documentId;
    highestPageRef.current = 1;

    let intervalId: ReturnType<typeof setInterval> | null = null;

    const sendClose = (): void => {
      if (!sessionOpenRef.current) return;
      if (activeTrackingDocumentRef.current !== trackingDocumentId) return;

      sessionOpenRef.current = false;
      activeTrackingDocumentRef.current = null;

      const startedAt = openStartedAtRef.current;
      openStartedAtRef.current = null;
      const seconds =
        startedAt === null ? 0 : Math.max(0, (Date.now() - startedAt) / 1000);

      trackDocClose(
        trackingDocumentId,
        seconds,
        highestPageRef.current,
      );
    };

    const startSession = (): void => {
      if (sessionOpenRef.current) return;

      sessionOpenRef.current = true;
      activeTrackingDocumentRef.current = trackingDocumentId;
      openStartedAtRef.current = Date.now();
      try {
        trackDocOpen(trackingDocumentId);
      } catch {
        // Tracking must never prevent the document from being read.
      }
    };

    const updateHighestPage = (): void => {
      const root = viewerRef.current;
      if (!root) return;

      let pageElements: NodeListOf<HTMLElement>;
      try {
        pageElements =
          root.querySelectorAll<HTMLElement>('[data-page-number]');
      } catch {
        return;
      }

      const pages = Array.from(pageElements);
      const firstPage = pages[0];
      if (!firstPage) return;

      // Resolve the scroll bounds once per poll instead of walking
      // ancestors and calling getComputedStyle for every page element.
      // On a long document that work, repeated every 500 ms, measurably
      // heats a phone for no extra information.
      let scrollContainer: HTMLElement | null = null;
      let ancestor: HTMLElement | null = firstPage.parentElement;
      while (ancestor && ancestor !== root) {
        let overflowY = '';
        try {
          overflowY = window.getComputedStyle(ancestor).overflowY;
        } catch {
          overflowY = '';
        }

        if (overflowY === 'auto' || overflowY === 'scroll') {
          scrollContainer = ancestor;
          break;
        }

        ancestor = ancestor.parentElement;
      }

      let boundsTop = 0;
      let boundsBottom =
        typeof window !== 'undefined'
          ? window.innerHeight
          : Number.POSITIVE_INFINITY;

      if (scrollContainer) {
        try {
          const containerRect = scrollContainer.getBoundingClientRect();
          boundsTop = containerRect.top;
          boundsBottom = containerRect.bottom;
        } catch {
          // Keep the window bounds established above.
        }
      }

      // Pages render in one vertical column, so scanning ascending and
      // stopping at the first page below the viewport bounds the work
      // to the pages actually around the reader, however long the
      // document is. Pages at or below the already-reached maximum
      // cannot raise it and are skipped.
      for (const element of pages) {
        const pageNumber = Number(element.dataset.pageNumber);
        if (!Number.isFinite(pageNumber)) continue;
        if (pageNumber <= highestPageRef.current) continue;

        let rect: DOMRect;
        try {
          rect = element.getBoundingClientRect();
        } catch {
          continue;
        }

        if (rect.top >= boundsBottom) break;

        if (rect.bottom > boundsTop && rect.top < boundsBottom) {
          highestPageRef.current = pageNumber;
        }
      }
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        sendClose();
      } else {
        startSession();
      }
    };

    startSession();
    updateHighestPage();

    try {
      intervalId = setInterval(updateHighestPage, 500);
    } catch {
      intervalId = null;
    }

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener(
        'visibilitychange',
        handleVisibilityChange,
      );
      if (intervalId !== null) {
        clearInterval(intervalId);
      }
      sendClose();
    };
  }, [documentId, visibleAccess]);

  const handleRetry = (): void => {
    // A retry always calls getDocumentAccess again. Under the v4
    // two-step delivery that issues a brand-new grant and consumes
    // it, so an expired, used or mismatched grant is recovered by
    // this button rather than by reusing the failed exchange.
    setAccess(null);
    setAccessDocumentId(null);
    setError(null);
    setErrorDocumentId(null);
    setReloadKey((key) => key + 1);
  };

  const visibleTitle = visibleAccess?.title;
  const headingTitle: string = visibleTitle?.trim()
    ? visibleTitle
    : visibleAccess
      ? 'Document'
      : visibleError
        ? 'Document unavailable'
        : 'Loading document';

  return (
    <div
      ref={viewerRef}
      className="min-h-[100dvh] w-full min-w-0 max-w-full bg-background text-foreground select-none [-webkit-touch-callout:none]"
      onContextMenu={(event) => event.preventDefault()}
      onCopy={(event) => event.preventDefault()}
      onCut={(event) => event.preventDefault()}
      onDragStart={(event) => event.preventDefault()}
    >
      <style>{'@media print { body { display: none !important; } }'}</style>

      <div className="mx-auto flex h-[calc(100dvh-3.5rem)] w-full min-w-0 max-w-6xl flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] lg:h-dvh">
        <header className="sticky top-0 z-30 shrink-0 border-b border-border bg-background">
          <div className="min-w-0 px-3 pt-2 sm:px-6 sm:pt-3 lg:px-8">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <Link
                to={backPath}
                className={`-ms-2 inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-2 text-base font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ${FOCUS_VISIBLE_CLASS}`}
              >
                <ArrowLeft className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
                <span>{backLabel}</span>
              </Link>

              {visibleAccess ? (
                <span className="inline-flex min-h-8 shrink-0 items-center rounded-md border border-border bg-card px-3 text-sm font-medium text-muted-foreground">
                  {formatKind(visibleAccess.kind)}
                </span>
              ) : null}
            </div>

            <h1
              dir="auto"
              title={visibleTitle?.trim() ? visibleTitle : undefined}
              className="mt-2 line-clamp-2 text-xl leading-snug font-medium text-foreground [overflow-wrap:anywhere] sm:line-clamp-none sm:text-2xl"
            >
              {headingTitle}
            </h1>

            <p className="mt-2 mb-2 flex min-w-0 items-start gap-2 rounded-lg border border-border bg-card px-3 py-2 text-base leading-6 text-muted-foreground">
              <ShieldCheck className="mt-0.5 h-[18px] w-[18px] shrink-0 text-muted-foreground" strokeWidth={1.5} aria-hidden="true" />
              <span className="min-w-0">
                This document is for personal study. Your name and email are printed on every
                page.
              </span>
            </p>
          </div>
        </header>

        <main
          className="flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col px-2 pt-3 pb-2 sm:px-4 sm:pb-4 lg:px-8"
          aria-busy={isLoading}
          aria-label={visibleAccess ? `Document viewer: ${visibleAccess.title}` : undefined}
        >
          {visibleError ? (
            <div className="flex min-h-0 min-w-0 max-w-full flex-1 items-center justify-center overflow-y-auto overscroll-contain rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm sm:p-8">
              <div className="w-full min-w-0 max-w-md text-center" role="alert">
                <AlertTriangle className="mx-auto h-[18px] w-[18px] text-destructive" strokeWidth={1.5} aria-hidden="true" />
                <h2 className="mt-3 text-lg font-medium text-foreground">
                  Could not open this document
                </h2>
                <p className="mt-2 text-base leading-6 text-muted-foreground">{visibleError}</p>
                <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-center">
                  <button
                    type="button"
                    onClick={handleRetry}
                    className={`inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 sm:w-auto ${FOCUS_VISIBLE_CLASS}`}
                  >
                    <RotateCcw className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
                    Try again
                  </button>
                  <Link
                    to={backPath}
                    className={`inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-border bg-card px-4 text-base font-medium text-foreground transition-colors hover:bg-muted sm:w-auto ${FOCUS_VISIBLE_CLASS}`}
                  >
                    {backLabel}
                  </Link>
                </div>
              </div>
            </div>
          ) : visibleAccess ? (
            <>
              <WatermarkedPdf
                key={documentId ?? 'document'}
                data={visibleAccess.data}
                watermark={visibleAccess.watermark}
                viewCode={visibleAccess.watermark.viewCode}
              />
              {visibleViewCode ? (
                <footer className="shrink-0 px-1 pt-2">
                  <p className="font-mono text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]">
                    {`Document reference: Ref ${visibleViewCode}`}
                  </p>
                </footer>
              ) : null}
            </>
          ) : (
            <div
              className="flex min-h-0 min-w-0 max-w-full flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card p-6 text-center text-card-foreground"
              role="status"
              aria-live="polite"
            >
              <Loader2 className="h-[18px] w-[18px] animate-spin text-muted-foreground motion-reduce:animate-none" strokeWidth={1.5} aria-hidden="true" />
              <p className="text-base font-medium text-foreground">Loading document</p>
              <p className="text-base text-muted-foreground">
                Requesting secure access to this document.
              </p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
