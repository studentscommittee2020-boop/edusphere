import { memo, useEffect, useRef, useState } from 'react';
import type {
  DragEvent as ReactDragEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { AlertTriangle, ChevronLeft, ChevronRight, Loader2, ZoomIn, ZoomOut } from 'lucide-react';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;

type PdfDocumentProxy = Awaited<ReturnType<typeof pdfjsLib.getDocument>['promise']>;
type PdfPageProxy = Awaited<ReturnType<PdfDocumentProxy['getPage']>>;
type PdfRenderTask = ReturnType<PdfPageProxy['render']>;
type PdfLoadingTask = ReturnType<typeof pdfjsLib.getDocument>;

export interface WatermarkedPdfProps {
  data: ArrayBuffer;
  watermark: { name: string; email: string; viewCode?: string };
  /**
   * Per-view serial from the v4 delivery grant. Optional and additive:
   * when both this prop and watermark.viewCode are absent (older mock
   * payloads), the overlay and footer simply omit the reference, as
   * before v4.
   */
  viewCode?: string;
}

interface PageSize {
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

interface PinchState {
  startDistance: number;
  startZoom: number;
}

interface TapStart {
  pointerId: number;
  time: number;
  x: number;
  y: number;
}

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;
const DOUBLE_TAP_ZOOM = 2;
const ZOOM_STEP = 0.25;
const PAGE_GUTTER = 16;
const RENDER_DEBOUNCE_MS = 90;
// A phone GPU cannot safely retain many canvases at zoom (3x) * DPR (2x):
// one A4 page at that scale is roughly 72 MB of bitmap. Cap the bitmap
// scale and any single canvas dimension; the CSS size still follows the
// requested zoom, so the oldest bitmap stretches briefly during a pinch
// and is replaced by a bounded-resolution render once the zoom settles.
const MAX_BITMAP_SCALE = 3;
const MAX_CANVAS_DIMENSION = 3072;
// A hostile or corrupt PDF must not be able to exhaust a phone by
// declaring an absurd page count, an oversized byte stream, or page
// boxes far larger than any real paper size. Honest exams and guides
// are nowhere near these bounds; the caps only turn a browser-killing
// file into a polite error.
const MAX_PAGES = 600;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_POINTS = 14400;
const MAX_DISPLAY_DIMENSION = 8192;
const MAX_RENDER_BATCH = 24;
export const FOCUS_VISIBLE_CLASS =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background';
const ZOOM_BUTTON_CLASS = `inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-border bg-card text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_VISIBLE_CLASS}`;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

export function normalizeViewCode(value: string | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32)
    .trim();
  return normalized ? normalized : null;
}

/**
 * Watermark text is attacker-influenceable (a student chooses their
 * display name, and a malicious server payload must not paint an
 * unbounded string). Strip control and bidi-override characters (which
 * can visually reorder the name/email), collapse whitespace, and cap
 * the length so neither the canvas tiling nor the CSS overlay can be
 * turned into a DOM/CPU amplifier by a very long name.
 */
function sanitizeWatermarkText(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
    .trim();
}

function pointerDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function drawWatermark(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  text: string,
): void {
  if (width <= 0 || height <= 0 || !text) return;

  const fontSize = Math.max(24, Math.floor(width * 0.03));
  const diagonal = Math.ceil(Math.hypot(width, height));

  context.save();
  context.globalAlpha = 0.14;
  context.fillStyle = 'gray';
  context.font = `600 ${fontSize}px Arial, sans-serif`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  // Names and emails can be Arabic; let the canvas shape RTL text RTL
  // instead of rendering it left-to-right with broken joining.
  context.direction = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text)
    ? 'rtl'
    : 'ltr';
  context.translate(width / 2, height / 2);
  context.rotate(-Math.PI / 6);

  const measuredWidth = context.measureText(text).width;
  const stepX = Math.max(measuredWidth + fontSize * 3, fontSize * 8);
  const stepY = fontSize * 5;
  // Bound the tile counts explicitly: the step sizes derive from the
  // (now length-capped) text, but a degenerate measurement must never
  // turn this loop into thousands of fillText calls per page.
  const columns = Math.min(24, Math.max(1, Math.ceil(diagonal / stepX) + 1));
  const rows = Math.min(24, Math.max(1, Math.ceil(diagonal / stepY) + 1));

  for (let rowIndex = 0; rowIndex < rows; rowIndex += 1) {
    const y = -diagonal / 2 + rowIndex * stepY;
    for (let columnIndex = 0; columnIndex < columns; columnIndex += 1) {
      context.fillText(text, -diagonal / 2 + columnIndex * stepX, y);
    }
  }

  context.restore();
}

interface WatermarkOverlayProps {
  text: string;
  displayWidth: number;
  displayHeight: number;
}

/**
 * Second, CSS watermark layer over the canvas. The server-stamped PDF and
 * the watermark drawn into each canvas are the primary traces; this layer
 * covers screenshots of the rendered page as well. Purely decorative, so it
 * is hidden from assistive technology and never intercepts pointer events
 * (pinch handling lives on the scroll container).
 *
 * Font size, row gap and row/repeat counts are derived from the page's
 * displayed size, not from the viewport: the old clamp(13px, 3vw, 26px)
 * font stayed pinned to the phone screen, so a page zoomed to 1000px
 * carried a tiny 13px watermark and a tall page got only the middle rows
 * covered. Rows are capped so a long document cannot explode the DOM.
 */
const PageWatermarkOverlay = memo(function PageWatermarkOverlay({
  text,
  displayWidth,
  displayHeight,
}: WatermarkOverlayProps) {
  const fontSize = Math.max(12, Math.min(44, displayWidth * 0.04));
  const rowGap = Math.max(24, fontSize * 3.5);
  const pitch = fontSize + rowGap;
  const diagonal = Math.hypot(displayWidth, displayHeight);
  const rowCount = Math.min(12, Math.max(5, Math.ceil((diagonal * 0.75) / pitch) + 1));
  const approxTextWidth = Math.max(fontSize * 6, text.length * fontSize * 0.55);
  const repeatCount = Math.min(
    4,
    Math.max(1, Math.ceil((displayWidth * 1.6) / (approxTextWidth + fontSize * 3))),
  );
  const rows = Array.from({ length: rowCount }, (_value, index) => index);
  const repeats = Array.from({ length: repeatCount }, (_value, index) => index);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none"
    >
      <div
        className="absolute top-1/2 left-1/2 flex w-[220%] -translate-x-1/2 -translate-y-1/2 rotate-[-30deg] flex-col items-center justify-center opacity-[0.1]"
        style={{ gap: rowGap }}
      >
        {rows.map((row) => (
          <p
            key={row}
            dir="auto"
            className="text-center font-semibold whitespace-nowrap text-neutral-600 tracking-wide"
            style={{ fontSize }}
          >
            {repeats.map((repeat) => (
              <span key={repeat} className="mx-6 inline-block">
                {text}
              </span>
            ))}
          </p>
        ))}
      </div>
    </div>
  );
});

function isRenderCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === 'RenderingCancelledException';
}

export function WatermarkedPdf({ data, watermark, viewCode }: WatermarkedPdfProps) {
  const [pdfDocument, setPdfDocument] = useState<PdfDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageSizes, setPageSizes] = useState<PageSize[]>([]);
  const [currentPage, setCurrentPage] = useState(1);
  const [manualZoom, setManualZoom] = useState(1);
  const [isFitToWidth, setIsFitToWidth] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth < 768,
  );
  const [containerWidth, setContainerWidth] = useState(0);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(new Set<number>());
  const [everRenderedPages, setEverRenderedPages] = useState<ReadonlySet<number>>(
    new Set<number>(),
  );
  const [failedPages, setFailedPages] = useState<ReadonlySet<number>>(new Set<number>());
  const [isLoadingDocument, setIsLoadingDocument] = useState(true);
  const [isRenderingDocument] = useState(false);
  const [isRenderingDocumentState, setIsRenderingDocumentState] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [renderRetryKey, setRenderRetryKey] = useState(0);

  const isRenderingDoc = isRenderingDocument || isRenderingDocumentState;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const canvasRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const canvasRefCallbacksRef = useRef(
    new Map<number, (element: HTMLCanvasElement | null) => void>(),
  );
  const visiblePagesRef = useRef<Set<number>>(new Set<number>());
  const currentPageRef = useRef(1);
  const bitmapZoomRef = useRef(new Map<number, number>());
  const bitmapWatermarkRef = useRef(new Map<number, string>());
  const renderTokenRef = useRef(0);
  const pointersRef = useRef(new Map<number, Point>());
  const pinchRef = useRef<PinchState | null>(null);
  const pinchRafRef = useRef<number | null>(null);
  const pendingZoomRef = useRef<number | null>(null);
  const tapStartRef = useRef<TapStart | null>(null);
  const lastTapRef = useRef<TapStart | null>(null);
  const manualZoomRef = useRef(false);

  // The explicit prop wins, then watermark.viewCode from DocumentAccess.
  // Both are normalized the same way, so a blank or over-long server
  // value can neither break the overlay layout nor overflow a phone.
  const effectiveViewCode =
    normalizeViewCode(viewCode) ?? normalizeViewCode(watermark.viewCode);
  const viewRefText = effectiveViewCode ? `Ref ${effectiveViewCode}` : null;
  const watermarkParts: string[] = [
    sanitizeWatermarkText(watermark.name),
    sanitizeWatermarkText(watermark.email),
  ];
  if (viewRefText) {
    watermarkParts.push(viewRefText);
  }
  const watermarkText =
    sanitizeWatermarkText(watermarkParts.filter(Boolean).join(' · ')) || 'EduSphere';

  const maxPageWidth = pageSizes.reduce((max, size) => Math.max(max, size.width), 0);
  // Reserve the page padding plus a small safety margin: rounding the
  // widest page up to whole CSS pixels must never spill 1px past the
  // container and summon a horizontal scrollbar at fit-to-width.
  const fitZoom =
    containerWidth <= PAGE_GUTTER + 4 || maxPageWidth <= 0
      ? 1
      : clampZoom((containerWidth - PAGE_GUTTER - 4) / maxPageWidth);
  const effectiveZoom = isFitToWidth ? fitZoom : manualZoom;
  const zoomKey = Math.round(effectiveZoom * 1000) / 1000;
  const zoomPercent = Math.round(effectiveZoom * 100);

  function applyManualZoom(value: number): void {
    manualZoomRef.current = true;
    setIsFitToWidth(false);
    setManualZoom(clampZoom(value));
  }

  function resetToFitWidth(): void {
    manualZoomRef.current = false;
    setIsFitToWidth(true);
  }

  /** Double-tap (touch, pen or mouse) toggles between fit-to-width and 200%. */
  function toggleFitOrDoubleZoom(): void {
    if (!pdfDocument) return;
    if (isFitToWidth) {
      applyManualZoom(DOUBLE_TAP_ZOOM);
    } else {
      resetToFitWidth();
    }
  }

  const setIsRenderingDocument = setIsRenderingDocumentState;
  void isRenderingDoc;
  void isRenderingDocument;

  const getCanvasRef = (
    index: number,
  ): ((element: HTMLCanvasElement | null) => void) => {
    let callback = canvasRefCallbacksRef.current.get(index);
    if (!callback) {
      callback = (element: HTMLCanvasElement | null): void => {
        if (element) {
          canvasRefs.current[index] = element;
        } else {
          // Release the bitmap as soon as this canvas unmounts.
          const previous = canvasRefs.current[index];
          if (previous) {
            previous.width = 0;
            previous.height = 0;
          }
          canvasRefs.current[index] = null;
        }
      };
      canvasRefCallbacksRef.current.set(index, callback);
    }
    return callback;
  };

  const handleRetryLoad = (): void => {
    setLoadError(null);
    setRenderError(null);
    setReloadKey((key) => key + 1);
  };

  const handleRetryRender = (): void => {
    setRenderError(null);
    setFailedPages(new Set<number>());
    setRenderRetryKey((key) => key + 1);
  };

  const handleZoomIn = (): void => {
    applyManualZoom(effectiveZoom + ZOOM_STEP);
  };

  const handleZoomOut = (): void => {
    applyManualZoom(effectiveZoom - ZOOM_STEP);
  };

  // Instant jump (no smooth animation): a smooth scroll through a long
  // document makes the IntersectionObserver churn page-by-page and keeps
  // the low-end CPU busy rendering pages the reader flies past.
  function scrollToPage(targetPage: number): void {
    const container = scrollContainerRef.current;
    if (!container || numPages === 0) return;

    const clampedPage = Math.min(numPages, Math.max(1, targetPage));
    const element = container.querySelector<HTMLElement>(
      `[data-page-number="${clampedPage}"]`,
    );
    if (!element) return;

    currentPageRef.current = clampedPage;
    setCurrentPage(clampedPage);

    const containerRect = container.getBoundingClientRect();
    const elementRect = element.getBoundingClientRect();
    const top = Math.max(
      0,
      container.scrollTop + (elementRect.top - containerRect.top) - 12,
    );
    container.scrollTo({ top, left: container.scrollLeft, behavior: 'auto' });
  }

  const handlePreviousPage = (): void => {
    scrollToPage(currentPageRef.current - 1);
  };

  const handleNextPage = (): void => {
    scrollToPage(currentPageRef.current + 1);
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
  };

  const handleDragStart = (event: ReactDragEvent<HTMLDivElement>): void => {
    event.preventDefault();
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // The load-error retry button lives inside the scroll container.
    // Tracking its pointer (or capturing it to the container) would
    // retarget the following click to the container and swallow the tap.
    if (
      event.target instanceof Element &&
      event.target.closest('button, a, input, select, textarea')
    ) {
      return;
    }

    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 1) {
      tapStartRef.current = {
        pointerId: event.pointerId,
        time: performance.now(),
        x: event.clientX,
        y: event.clientY,
      };
    }

    if (pointersRef.current.size === 2) {
      const points = Array.from(pointersRef.current.values());
      const first = points[0];
      const second = points[1];
      if (first && second) {
        pinchRef.current = {
          startDistance: pointerDistance(first, second),
          startZoom: effectiveZoom,
        };
      }
      tapStartRef.current = null;
      lastTapRef.current = null;

      // Capture only once a real pinch begins, and capture both pointers:
      // capturing the first pointer also hijacks clicks on descendants
      // and interferes with native scrollbar dragging.
      pointersRef.current.forEach((_point, pointerId) => {
        try {
          event.currentTarget.setPointerCapture(pointerId);
        } catch {
          // Pointer capture is best-effort; moves over the pages still fire
          // pointermove in browsers without it.
        }
      });
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    const pinch = pinchRef.current;
    if (pointersRef.current.size >= 2 && pinch && pinch.startDistance > 0) {
      const points = Array.from(pointersRef.current.values());
      const first = points[0];
      const second = points[1];
      if (!first || !second) return;

      pendingZoomRef.current = clampZoom(
        pinch.startZoom * (pointerDistance(first, second) / pinch.startDistance),
      );

      if (pinchRafRef.current === null) {
        pinchRafRef.current = window.requestAnimationFrame(() => {
          pinchRafRef.current = null;
          const pending = pendingZoomRef.current;
          pendingZoomRef.current = null;
          if (pending !== null) {
            applyManualZoom(pending);
          }
        });
      }
    }
  };

  const handlePointerEnd = (
    event: ReactPointerEvent<HTMLDivElement>,
    allowDoubleTap: boolean,
  ): void => {
    const wasPinching = pointersRef.current.size >= 2;
    const stored = pointersRef.current.get(event.pointerId);
    pointersRef.current.delete(event.pointerId);

    if (wasPinching) {
      // Apply the latest pending pinch zoom as soon as the pinch ends —
      // including when the first of the two fingers lifts or the browser
      // cancels the gesture — instead of discarding whatever arrived
      // after the last animation frame.
      pinchRef.current = null;
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      const pending = pendingZoomRef.current;
      pendingZoomRef.current = null;
      if (pending !== null) {
        applyManualZoom(pending);
      }
    } else if (pointersRef.current.size === 0) {
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      pendingZoomRef.current = null;
      pinchRef.current = null;
    }

    if (!allowDoubleTap || wasPinching || !stored) {
      tapStartRef.current = null;
      return;
    }

    const start = tapStartRef.current;
    tapStartRef.current = null;
    if (!start || start.pointerId !== event.pointerId) return;

    const now = performance.now();
    if (now - start.time > 300) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) return;

    const last = lastTapRef.current;
    if (
      last &&
      now - last.time < 300 &&
      Math.hypot(event.clientX - last.x, event.clientY - last.y) < 48
    ) {
      lastTapRef.current = null;
      toggleFitOrDoubleZoom();
    } else {
      lastTapRef.current = {
        pointerId: event.pointerId,
        time: now,
        x: event.clientX,
        y: event.clientY,
      };
    }
  };

  const handleLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    // A pointer that loses capture while still tracked (element removed,
    // gesture taken over) will not reliably produce pointerup afterwards.
    if (pointersRef.current.has(event.pointerId)) {
      handlePointerEnd(event, false);
    }
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!event.ctrlKey && !event.metaKey) return;
      // Ctrl/Cmd+Alt+P and Ctrl/Cmd+Alt+S must be blocked too: the
      // previous Alt early-return let those chords fall through to the
      // browser's print/save handling on platforms that bind them.
      const key = event.key.toLowerCase();
      if (key === 'p' || key === 's') {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, []);

  // Track the scroll container width so fit-to-width zoom recomputes on
  // resize and device rotation.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    const updateWidth = (): void => {
      setContainerWidth(container.clientWidth);
    };
    updateWidth();

    const observer = new ResizeObserver(updateWidth);
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, []);

  // Under 768px the default is fit-to-width unless the reader has zoomed
  // manually. Rotating the device starts from fit-to-width again; plain
  // resizes (for example a mobile browser bar showing or hiding) must not
  // discard a manual zoom.
  useEffect(() => {
    const handleResize = (): void => {
      if (window.innerWidth < 768 && !manualZoomRef.current) {
        setIsFitToWidth(true);
      }
    };
    const handleOrientationChange = (): void => {
      if (window.innerWidth < 768) {
        manualZoomRef.current = false;
        setIsFitToWidth(true);
      }
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleOrientationChange);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleOrientationChange);
    };
  }, []);

  // Load the document from the in-memory bytes. pdf.js transfers (detaches)
  // the ArrayBuffer it is given, so it always receives a copy: the caller's
  // buffer stays intact for a retry and the bytes never become a DOM URL.
  useEffect(() => {
    let cancelled = false;
    let loadingTask: PdfLoadingTask | null = null;
    let loadedDocument: PdfDocumentProxy | null = null;

    const cleanup = (): void => {
      cancelled = true;
      if (loadedDocument) {
        void loadedDocument.destroy().catch(() => undefined);
      } else if (loadingTask) {
        void loadingTask.destroy().catch(() => undefined);
      }
    };

    setLoadError(null);
    setRenderError(null);
    setPdfDocument(null);
    setNumPages(0);
    setPageSizes([]);
    setCurrentPage(1);
    currentPageRef.current = 1;
    visiblePagesRef.current.clear();
    setVisiblePages(new Set<number>());
    bitmapZoomRef.current.clear();
    bitmapWatermarkRef.current.clear();
    setEverRenderedPages(new Set<number>());
    setFailedPages(new Set<number>());
    setIsRenderingDocument(false);
    setIsLoadingDocument(true);
    const scrollContainer = scrollContainerRef.current;
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollContainer.scrollLeft = 0;
    }

    if (!data || data.byteLength === 0) {
      setLoadError('This document was empty. Please return to the library and try again.');
      setIsLoadingDocument(false);
      return cleanup;
    }

    if (data.byteLength > MAX_PDF_BYTES) {
      setLoadError('This document is too large to open in the browser. Please contact support.');
      setIsLoadingDocument(false);
      return cleanup;
    }

    const loadDocument = async (): Promise<void> => {
      try {
        loadingTask = pdfjsLib.getDocument({ data: data.slice(0) });
        loadedDocument = await loadingTask.promise;
        if (cancelled) return;

        if (loadedDocument.numPages < 1) {
          const documentToDestroy = loadedDocument;
          loadedDocument = null;
          void documentToDestroy.destroy().catch(() => undefined);
          setLoadError('This document was empty. Please return to the library and try again.');
          return;
        }

        if (loadedDocument.numPages > MAX_PAGES) {
          const documentToDestroy = loadedDocument;
          loadedDocument = null;
          void documentToDestroy.destroy().catch(() => undefined);
          setLoadError('This document has too many pages to open in the browser. Please contact support.');
          return;
        }

        const sizes: PageSize[] = [];
        for (let pageNumber = 1; pageNumber <= loadedDocument.numPages; pageNumber += 1) {
          if (cancelled) return;
          const page = await loadedDocument.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1 });
          // A corrupt page box must not create a layout larger than the
          // screen can ever paint: clamp to a generous paper bound and
          // fall back to letter size for non-finite dimensions.
          const rawWidth = viewport.width;
          const rawHeight = viewport.height;
          const width =
            Number.isFinite(rawWidth) && rawWidth > 0
              ? Math.min(rawWidth, MAX_PAGE_POINTS)
              : 612;
          const height =
            Number.isFinite(rawHeight) && rawHeight > 0
              ? Math.min(rawHeight, MAX_PAGE_POINTS)
              : 792;
          sizes.push({ width, height });
        }

        if (cancelled) return;
        setPageSizes(sizes);
        setPdfDocument(loadedDocument);
        setNumPages(loadedDocument.numPages);
        currentPageRef.current = 1;
        setCurrentPage(1);
      } catch {
        if (cancelled) return;
        // A failed open must not keep the half-loaded document (and its
        // worker allocations) alive until unmount.
        if (loadedDocument) {
          const documentToDestroy = loadedDocument;
          loadedDocument = null;
          void documentToDestroy.destroy().catch(() => undefined);
        }
        setLoadError('This file could not be opened as a PDF. Please try a different document.');
      } finally {
        if (!cancelled) {
          setIsLoadingDocument(false);
        }
      }
    };

    void loadDocument();
    return cleanup;
  }, [data, reloadKey]);

  // Observe page wrappers: pages near the viewport are rendered (with a
  // generous margin so scrolling never waits on a blank page), and the page
  // crossing the middle band of the container becomes the current page.
  // pageSizes is a dependency so the observers attach even if the document
  // and its page sizes ever reach state in separate commits. Zoom is
  // deliberately NOT a dependency: zooming only restyles the same page
  // nodes, the observers stay valid, and re-observing every page on each
  // pinch tick burns low-end CPU for no new information.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!pdfDocument || numPages === 0 || !container) return;

    const pageElements = Array.from(
      container.querySelectorAll<HTMLElement>('[data-page-number]'),
    );
    if (pageElements.length === 0) return;

    const readPageNumber = (target: Element): number => {
      if (!(target instanceof HTMLElement)) return 0;
      const value = Number(target.dataset.pageNumber);
      return Number.isFinite(value) ? value : 0;
    };

    const visibilityObserver = new IntersectionObserver(
      (entries) => {
        let changed = false;
        entries.forEach((entry) => {
          const pageNumber = readPageNumber(entry.target);
          if (pageNumber < 1) return;
          if (entry.isIntersecting) {
            if (!visiblePagesRef.current.has(pageNumber)) {
              visiblePagesRef.current.add(pageNumber);
              changed = true;
            }
          } else if (visiblePagesRef.current.has(pageNumber)) {
            visiblePagesRef.current.delete(pageNumber);
            changed = true;
          }
        });
        if (changed) {
          setVisiblePages(new Set<number>(visiblePagesRef.current));
        }
      },
      { root: container, rootMargin: '800px 0px 800px 0px', threshold: 0 },
    );

    const currentPageObserver = new IntersectionObserver(
      (entries) => {
        //Several small pages can intersect the middle band at once; the
        // current page is the one whose centre is closest to the
        // container centre, not simply the last entry delivered.
        const containerRect = container.getBoundingClientRect();
        const containerCentre = containerRect.top + containerRect.height / 2;
        let bestPage = 0;
        let bestDistance = Number.POSITIVE_INFINITY;
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const pageNumber = readPageNumber(entry.target);
          if (pageNumber < 1) return;
          const rect = entry.target.getBoundingClientRect();
          const distance = Math.abs(rect.top + rect.height / 2 - containerCentre);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestPage = pageNumber;
          }
        });
        if (bestPage >= 1) {
          currentPageRef.current = bestPage;
          setCurrentPage(bestPage);
        }
      },
      { root: container, rootMargin: '-40% 0px -55% 0px', threshold: 0 },
    );

    pageElements.forEach((element) => {
      visibilityObserver.observe(element);
      currentPageObserver.observe(element);
    });

    return () => {
      visibilityObserver.disconnect();
      currentPageObserver.disconnect();
    };
  }, [pdfDocument, numPages, pageSizes]);

  // Render only the visible (plus margin) pages, one at a time, so a long
  // document cannot freeze a phone. The loop is debounced: during a pinch
  // the wrapper sizes (and therefore the stretched bitmaps) follow the
  // fingers, and crisp re-rendering happens once the zoom settles.
  useEffect(() => {
    const doc = pdfDocument;
    if (!doc || pageSizes.length === 0) return;

    // Render the page nearest the reader's current position first. Pages
    // are rendered sequentially, so plain page order would make a fast
    // fling sit on a blank page while margin pages above/ahead render.
    // currentPageRef (not state) keeps a page change from cancelling and
    // restarting an in-flight batch.
    const focusPage = currentPageRef.current;
    const targets = Array.from(visiblePages)
      .sort((a, b) => {
        const byDistance = Math.abs(a - focusPage) - Math.abs(b - focusPage);
        return byDistance !== 0 ? byDistance : a - b;
      })
      // Bound one batch: at very small page sizes the 800px margin can
      // nominally include dozens of pages. The nearest pages render
      // first; the rest pick up on the next visibility change.
      .slice(0, MAX_RENDER_BATCH);
    // A page also needs a re-render when only the watermark text changed
    // (for example a new view code for the same zoom): the bitmap cache
    // is keyed on the exact text that was drawn, per page.
    const needsRender = targets.some(
      (pageNumber) =>
        bitmapZoomRef.current.get(pageNumber) !== zoomKey ||
        bitmapWatermarkRef.current.get(pageNumber) !== watermarkText,
    );
    if (!needsRender) {
      setIsRenderingDocument(false);
      return undefined;
    }

    let cancelled = false;
    const token = renderTokenRef.current + 1;
    renderTokenRef.current = token;
    const tasks: PdfRenderTask[] = [];

    setRenderError(null);
    setIsRenderingDocument(true);

    const renderVisiblePages = async (): Promise<void> => {
      try {
        for (const pageNumber of targets) {
          if (cancelled || token !== renderTokenRef.current) return;
          if (
            bitmapZoomRef.current.get(pageNumber) === zoomKey &&
            bitmapWatermarkRef.current.get(pageNumber) === watermarkText
          ) {
            continue;
          }

          setFailedPages((previous) => {
            if (!previous.has(pageNumber)) return previous;
            const next = new Set<number>(previous);
            next.delete(pageNumber);
            return next;
          });

          const canvas = canvasRefs.current[pageNumber - 1];
          if (!canvas) continue;

          try {
            const page = await doc.getPage(pageNumber);
            if (cancelled || token !== renderTokenRef.current) return;

            const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
            let bitmapScale = Math.min(zoomKey * pixelRatio, MAX_BITMAP_SCALE);
            let viewport = page.getViewport({ scale: bitmapScale });
            if (viewport.width > 0 && viewport.height > 0) {
              const dimensionScale = Math.min(
                1,
                MAX_CANVAS_DIMENSION / viewport.width,
                MAX_CANVAS_DIMENSION / viewport.height,
              );
              if (dimensionScale < 1) {
                bitmapScale *= dimensionScale;
                viewport = page.getViewport({ scale: bitmapScale });
              }
            }

            canvas.width = Math.max(1, Math.floor(viewport.width));
            canvas.height = Math.max(1, Math.floor(viewport.height));

            const context = canvas.getContext('2d');
            if (!context) {
              throw new Error('The document canvas is unavailable in this browser.');
            }

            context.fillStyle = 'white';
            context.fillRect(0, 0, canvas.width, canvas.height);

            const task = page.render({ canvasContext: context, viewport });
            tasks.push(task);
            await task.promise;

            if (cancelled || token !== renderTokenRef.current) return;

            drawWatermark(context, canvas.width, canvas.height, watermarkText);
            bitmapZoomRef.current.set(pageNumber, zoomKey);
            bitmapWatermarkRef.current.set(pageNumber, watermarkText);
            setEverRenderedPages((previous) => {
              if (previous.has(pageNumber)) return previous;
              const next = new Set<number>(previous);
              next.add(pageNumber);
              return next;
            });
          } catch (error: unknown) {
            if (cancelled || token !== renderTokenRef.current) return;
            if (isRenderCancelled(error)) continue;
            // One corrupt/unrenderable page must not abort the remaining
            // visible pages; record it and move on to the next page.
            setFailedPages((previous) => {
              if (previous.has(pageNumber)) return previous;
              const next = new Set<number>(previous);
              next.add(pageNumber);
              return next;
            });
            setRenderError('Some pages could not be rendered. Please try again.');
          }
        }
      } finally {
        if (!cancelled && token === renderTokenRef.current) {
          setIsRenderingDocument(false);
        }
      }
    };

    const timer = window.setTimeout(() => {
      void renderVisiblePages();
    }, RENDER_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (token === renderTokenRef.current) {
        renderTokenRef.current += 1;
      }
      tasks.forEach((task) => {
        try {
          task.cancel();
        } catch {
          // A completed or already-cancelled render task needs no cleanup.
        }
      });
    };
  }, [pdfDocument, pageSizes, zoomKey, visiblePages, watermarkText, renderRetryKey]);

  // Release full-resolution bitmaps for pages that have left the rendered
  // margin. Without this, scrolling through a long document retains every
  // page ever shown at full zoom/DPR resolution until the tab is killed.
  // Returning to such a page re-renders it (its bitmap entry is gone).
  useEffect(() => {
    const evictedPages: number[] = [];
    for (const pageNumber of Array.from(bitmapZoomRef.current.keys())) {
      if (visiblePages.has(pageNumber)) continue;
      const canvas = canvasRefs.current[pageNumber - 1];
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      bitmapZoomRef.current.delete(pageNumber);
      bitmapWatermarkRef.current.delete(pageNumber);
      evictedPages.push(pageNumber);
    }
    if (evictedPages.length === 0) return;

    setEverRenderedPages((previous) => {
      let changed = false;
      const next = new Set<number>(previous);
      for (const pageNumber of evictedPages) {
        if (next.delete(pageNumber)) changed = true;
      }
      return changed ? next : previous;
    });
    setFailedPages((previous) => {
      let changed = false;
      const next = new Set<number>(previous);
      for (const pageNumber of evictedPages) {
        if (next.delete(pageNumber)) changed = true;
      }
      return changed ? next : previous;
    });
  }, [visiblePages]);

  // Release every canvas bitmap on unmount.
  useEffect(() => {
    return () => {
      canvasRefs.current.forEach((canvas) => {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      });
      canvasRefCallbacksRef.current.clear();
      bitmapZoomRef.current.clear();
      bitmapWatermarkRef.current.clear();
      pointersRef.current.clear();
      pinchRef.current = null;
      if (pinchRafRef.current !== null) {
        window.cancelAnimationFrame(pinchRafRef.current);
        pinchRafRef.current = null;
      }
      renderTokenRef.current += 1;
    };
  }, []);

  const canZoomIn = Boolean(pdfDocument) && effectiveZoom < MAX_ZOOM;
  const canZoomOut = Boolean(pdfDocument) && effectiveZoom > MIN_ZOOM;
  const canGoPreviousPage = Boolean(pdfDocument) && currentPage > 1;
  const canGoNextPage = Boolean(pdfDocument) && numPages > 0 && currentPage < numPages;

  return (
    <div
      className="flex h-full min-h-0 w-full min-w-0 max-w-full flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card text-card-foreground select-none [-webkit-touch-callout:none]"
      aria-busy={isLoadingDocument || isRenderingDocumentState}
      onContextMenu={handleContextMenu}
      onCopy={(event) => event.preventDefault()}
      onCut={(event) => event.preventDefault()}
      onDragStart={handleDragStart}
    >
      <style>{'@media print { body { display: none !important; } }'}</style>

      <div
        className="sticky top-0 z-20 flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-2 py-2 sm:px-3"
        role="toolbar"
        aria-label="Document viewer controls"
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className={ZOOM_BUTTON_CLASS}
            onClick={handlePreviousPage}
            disabled={!canGoPreviousPage}
            aria-label="Previous page"
            title="Previous page"
          >
            <ChevronLeft className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
          </button>
          <p
            className="min-w-0 text-base whitespace-nowrap text-muted-foreground"
            aria-live="polite"
            aria-atomic="true"
          >
            {pdfDocument ? (
              <>
                Page <span className="font-medium text-foreground">{currentPage}</span> of{' '}
                {numPages}
              </>
            ) : loadError ? (
              'Document unavailable'
            ) : (
              'Loading document'
            )}
          </p>
          <button
            type="button"
            className={ZOOM_BUTTON_CLASS}
            onClick={handleNextPage}
            disabled={!canGoNextPage}
            aria-label="Next page"
            title="Next page"
          >
            <ChevronRight className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            className={ZOOM_BUTTON_CLASS}
            onClick={handleZoomOut}
            disabled={!canZoomOut}
            aria-label="Zoom out"
          >
            <ZoomOut className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`inline-flex min-h-11 min-w-14 items-center justify-center rounded-lg px-2 text-base font-medium text-foreground tabular-nums transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_VISIBLE_CLASS}`}
            onClick={resetToFitWidth}
            disabled={!pdfDocument}
            aria-label={`Reset zoom to fit width. Current zoom ${zoomPercent}%`}
            title="Reset zoom to fit width"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className={ZOOM_BUTTON_CLASS}
            onClick={handleZoomIn}
            disabled={!canZoomIn}
            aria-label="Zoom in"
          >
            <ZoomIn className="h-[18px] w-[18px]" strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>

      {isRenderingDocumentState && pdfDocument ? (
        <div
          className="h-1 w-full shrink-0 bg-muted"
          role="progressbar"
          aria-label="Rendering document pages"
        >
          <div className="h-full w-1/3 bg-primary" aria-hidden="true" />
        </div>
      ) : null}

      {renderError ? (
        <div
          className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-3 py-2"
          role="status"
          aria-live="polite"
        >
          <p className="min-w-0 text-base text-muted-foreground">{renderError}</p>
          <button
            type="button"
            onClick={handleRetryRender}
            className={`inline-flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-border bg-card px-3 text-base font-medium text-foreground transition-colors hover:bg-muted ${FOCUS_VISIBLE_CLASS}`}
          >
            Try again
          </button>
        </div>
      ) : null}

      <div
        ref={scrollContainerRef}
        tabIndex={0}
        role="region"
        aria-label="Document pages"
        draggable={false}
        className={`min-h-0 w-full min-w-0 max-w-full flex-1 overflow-x-auto overflow-y-auto overscroll-contain bg-muted [touch-action:pan-x_pan-y] [-webkit-touch-callout:none] ${FOCUS_VISIBLE_CLASS}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => handlePointerEnd(event, true)}
        onPointerCancel={(event) => handlePointerEnd(event, false)}
        onLostPointerCapture={handleLostPointerCapture}
      >
        {loadError ? (
          <div className="flex min-h-full min-w-0 items-center justify-center overflow-y-auto p-4 sm:p-8">
            <div
              className="w-full min-w-0 max-w-md rounded-xl border border-border bg-card p-6 text-center shadow-sm"
              role="alert"
            >
              <AlertTriangle className="mx-auto h-[18px] w-[18px] text-destructive" strokeWidth={1.5} aria-hidden="true" />
              <h2 className="mt-3 text-lg font-medium text-foreground">
                Could not load this document
              </h2>
              <p className="mt-2 text-base leading-6 text-muted-foreground">{loadError}</p>
              <button
                type="button"
                onClick={handleRetryLoad}
                className={`mt-5 inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 ${FOCUS_VISIBLE_CLASS}`}
              >
                Try again
              </button>
            </div>
          </div>
        ) : pageSizes.length === 0 ? (
          <div
            className="flex h-full min-h-48 w-full min-w-0 max-w-full flex-col items-center justify-center gap-3 p-6 text-center"
            role="status"
            aria-live="polite"
          >
            <Loader2 className="h-[18px] w-[18px] animate-spin text-muted-foreground motion-reduce:animate-none" strokeWidth={1.5} aria-hidden="true" />
            <p className="text-base font-medium text-foreground">Loading document</p>
            <p className="text-base text-muted-foreground">Preparing the pages for viewing.</p>
          </div>
        ) : (
          // No mx-auto here: a child wider than the scroll container (any
          // manual zoom above fit-to-width) that is margin-centered gets
          // its left edge clipped outside the scrollable area, unreachable
          // by panning. Left-aligned w-max is reachable at both ends, and
          // min-w-full + items-center still centers pages when zoomed out.
          <div className="flex w-max min-w-full max-w-none flex-col items-center gap-3 px-2 py-3">
            {pageSizes.map((size, index) => {
              const pageNumber = index + 1;
              const displayWidth = Math.min(
                MAX_DISPLAY_DIMENSION,
                Math.max(1, Math.round(size.width * effectiveZoom)),
              );
              const displayHeight = Math.min(
                MAX_DISPLAY_DIMENSION,
                Math.max(1, Math.round(size.height * effectiveZoom)),
              );
              return (
                <div
                  key={pageNumber}
                  data-page-number={pageNumber}
                  className="relative shrink-0 overflow-hidden rounded bg-white shadow-sm ring-1 ring-border [content-visibility:auto]"
                  style={{ width: displayWidth, height: displayHeight }}
                >
                  <canvas
                    ref={getCanvasRef(index)}
                    draggable={false}
                    className="absolute inset-0 block h-full w-full"
                    role="img"
                    aria-label={`Page ${pageNumber} of ${numPages}`}
                  />
                  <PageWatermarkOverlay
                    text={watermarkText}
                    displayWidth={displayWidth}
                    displayHeight={displayHeight}
                  />
                  {!everRenderedPages.has(pageNumber) ? (
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 flex items-center justify-center bg-white"
                    >
                      {failedPages.has(pageNumber) ? (
                        <AlertTriangle className="h-[18px] w-[18px] text-neutral-400" strokeWidth={1.5} aria-hidden="true" />
                      ) : (
                        <Loader2 className="h-[18px] w-[18px] animate-spin text-neutral-400 motion-reduce:animate-none" strokeWidth={1.5} aria-hidden="true" />
                      )}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {effectiveViewCode ? (
        <div className="shrink-0 border-t border-border bg-card px-3 py-2">
          <p
            dir="auto"
            className="min-w-0 font-mono text-xs leading-4 text-muted-foreground [overflow-wrap:anywhere]"
          >
            Ref {effectiveViewCode}
          </p>
        </div>
      ) : null}
    </div>
  );
}
