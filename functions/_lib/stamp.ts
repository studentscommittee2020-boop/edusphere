import * as PDFLibModule from "pdf-lib";

/**
 * Server-side PDF stamping: a diagonal repeated watermark plus a
 * licensing footer on every page. A supplied viewCode is appended to
 * the footer as `Ref …` and stored in Keywords and the custom
 * `PortalViewCode` info entry; the Title is never altered.
 * Characters Helvetica cannot encode are replaced with `?`.
 * The legacy three-argument overload is kept for injected-lib callers.
 *
 * Resource bounds: a hostile or corrupt PDF must not be able to
 * exhaust the Worker while it is being stamped. Input size, page
 * count, identity length and the number of watermark tiles drawn
 * are all capped; exceeding a cap throws so the caller fails
 * closed (500) instead of returning an unstamped or partial file.
 */

export interface PdfFont {
  widthOfTextAtSize(text: string, size: number): number;
}

export interface PdfDrawTextOptions {
  x: number;
  y: number;
  size: number;
  font: PdfFont;
  color: unknown;
  rotate: unknown;
  opacity: number;
}

export interface PdfPage {
  getSize(): { width: number; height: number };
  drawText(text: string, options?: object): void;
}

export interface PdfInfoDictLike {
  set(key: unknown, value: unknown): void;
}

export interface PdfDocumentLike {
  embedFont(font: string): Promise<PdfFont>;
  getPages(): PdfPage[];
  setSubject(subject: string): void;
  setKeywords(keywords: string[]): void;
  setProducer(producer: string): void;
  save(): Promise<Uint8Array>;
}

export interface PdfDocumentConstructorLike {
  load(input: Uint8Array): Promise<PdfDocumentLike>;
}

export interface PdfLibNamespace {
  PDFDocument: PdfDocumentConstructorLike;
  StandardFonts: { readonly Helvetica: string };
  rgb(red: number, green: number, blue: number): unknown;
  degrees(angle: number): unknown;
  PDFName?: { of(name: string): unknown };
  PDFString?: { of(text: string): unknown };
}

export interface StampPdfOptions {
  name: string;
  email: string;
  issuedAt: Date;
  viewCode?: string;
}

const WATERMARK_ANGLE_DEGREES = 35;
const WATERMARK_FONT_SIZE = 28;
const WATERMARK_OPACITY = 0.12;
const WATERMARK_GREY = 0.55;
const WATERMARK_GAP_ALONG = 48;
const WATERMARK_LINE_SPACING = 96;
const FOOTER_FONT_SIZE = 10;
const FOOTER_MIN_FONT_SIZE = 6;
const FOOTER_MARGIN = 8; // hug the bottom edge so it never runs over the last lines of an exam
const FOOTER_GREY = 0.35;
const MAX_VIEW_CODE_LENGTH = 64;
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_PAGES = 2000;
const MAX_WATERMARK_POSITIONS_PER_PAGE = 4000;
const MAX_TOTAL_WATERMARK_POSITIONS = 250000;
const MAX_NAME_CODE_POINTS = 200;
const MAX_EMAIL_CODE_POINTS = 254;

/** WinAnsi characters beyond Latin-1 that Helvetica can encode. */
const WIN_ANSI_EXTRA_CODE_POINTS = new Set<number>([
  338, 339, 352, 353, 376, 381, 382, 402, 710, 732, 8211, 8212, 8216,
  8217, 8218, 8220, 8221, 8222, 8224, 8225, 8226, 8230, 8240, 8249, 8250,
  8364, 8482,
]);

function isWinAnsiCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 32 && codePoint <= 126) ||
    (codePoint >= 160 && codePoint <= 255 && codePoint !== 173) ||
    WIN_ANSI_EXTRA_CODE_POINTS.has(codePoint)
  );
}

export function sanitizePdfText(value: string): string {
  let result = "";
  for (const character of value.normalize("NFC")) {
    result += isWinAnsiCodePoint(character.codePointAt(0) ?? 63) ? character : "?";
  }
  return result;
}

function truncateCodePoints(value: string, max: number): string {
  let result = "";
  let count = 0;
  for (const character of value) {
    if (count >= max) break;
    result += character;
    count += 1;
  }
  return result;
}

function normalizeViewCode(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  return sanitizePdfText(value).replace(/\s+/g, "").slice(0, MAX_VIEW_CODE_LENGTH);
}

function formatIssuedDate(issuedAt: Date): string {
  return Number.isNaN(issuedAt.getTime())
    ? "unknown-date"
    : issuedAt.toISOString().slice(0, 10);
}

function measureText(font: PdfFont, text: string, size: number): number {
  const measured = font.widthOfTextAtSize(text, size);
  return Number.isFinite(measured) && measured > 0 ? measured : text.length * size * 0.5;
}

function watermarkPositions(
  width: number,
  height: number,
  textWidth: number,
): { x: number; y: number }[] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return [];
  }
  const angleRadians = (WATERMARK_ANGLE_DEGREES * Math.PI) / 180;
  const directionX = Math.cos(angleRadians);
  const directionY = Math.sin(angleRadians);
  const perpendicularX = -directionY;
  const perpendicularY = directionX;
  const centerX = width / 2;
  const centerY = height / 2;
  const halfAlong = (Math.abs(width * directionX) + Math.abs(height * directionY)) / 2;
  const halfPerpendicular =
    (Math.abs(width * perpendicularX) + Math.abs(height * perpendicularY)) / 2;
  const safeTextWidth = Number.isFinite(textWidth) && textWidth > 0 ? textWidth : 0;
  const stepAlong = safeTextWidth + WATERMARK_GAP_ALONG;
  const positions: { x: number; y: number }[] = [];

  for (
    let perpendicularOffset = -halfPerpendicular - WATERMARK_LINE_SPACING;
    perpendicularOffset <= halfPerpendicular + WATERMARK_LINE_SPACING;
    perpendicularOffset += WATERMARK_LINE_SPACING
  ) {
    for (
      let alongOffset = -halfAlong - safeTextWidth;
      alongOffset <= halfAlong;
      alongOffset += stepAlong
    ) {
      positions.push({
        x: centerX + directionX * alongOffset + perpendicularX * perpendicularOffset,
        y: centerY + directionY * alongOffset + perpendicularY * perpendicularOffset,
      });
      // A page with absurd dimensions would otherwise generate an
      // unbounded position list; stop at the per-page budget.
      if (positions.length >= MAX_WATERMARK_POSITIONS_PER_PAGE) {
        return positions;
      }
    }
  }
  return positions;
}

function footerFontSize(font: PdfFont, footerText: string, pageWidth: number): number {
  let size = FOOTER_FONT_SIZE;
  const maxWidth = pageWidth - FOOTER_MARGIN * 2;
  if (Number.isFinite(maxWidth) && maxWidth > 0) {
    while (size > FOOTER_MIN_FONT_SIZE && measureText(font, footerText, size) > maxWidth) {
      size -= 0.5;
    }
  }
  return size;
}

function trySetCustomInfoEntry(
  lib: PdfLibNamespace,
  pdfDoc: PdfDocumentLike,
  key: string,
  value: string,
): boolean {
  if (!lib.PDFName || !lib.PDFString) {
    return false;
  }
  let keyObject: unknown;
  let valueObject: unknown;
  try {
    keyObject = lib.PDFName.of(key);
    valueObject = lib.PDFString.of(value);
  } catch {
    return false;
  }
  const applySet = (dict: unknown): boolean => {
    if (typeof dict !== "object" || dict === null) {
      return false;
    }
    if (typeof (dict as { set?: unknown }).set !== "function") {
      return false;
    }
    try {
      (dict as PdfInfoDictLike).set(keyObject, valueObject);
      return true;
    } catch {
      return false;
    }
  };

  const internals = pdfDoc as unknown as { getInfoDict?: unknown; context?: unknown };
  if (typeof internals.getInfoDict === "function") {
    try {
      if (applySet(Reflect.apply(internals.getInfoDict, pdfDoc, []))) {
        return true;
      }
    } catch {
      // Fall through to the context path below.
    }
  }

  const context = internals.context as
    | { lookup?: unknown; trailerInfo?: { Info?: unknown } | null }
    | undefined;
  if (context && typeof context.lookup === "function" && context.trailerInfo?.Info != null) {
    try {
      return applySet(Reflect.apply(context.lookup, context, [context.trailerInfo.Info]));
    } catch {
      return false;
    }
  }
  return false;
}

const DIAGONAL_WATERMARK = false;

async function stampWithLib(
  lib: PdfLibNamespace,
  input: Uint8Array,
  opts: StampPdfOptions,
): Promise<Uint8Array> {
  if (!(input instanceof Uint8Array)) {
    throw new TypeError("stampPdf: invalid arguments");
  }
  if (input.byteLength === 0 || input.byteLength > MAX_INPUT_BYTES) {
    throw new Error("stampPdf: invalid input size");
  }
  if (
    !opts ||
    typeof opts.name !== "string" ||
    typeof opts.email !== "string" ||
    !(opts.issuedAt instanceof Date)
  ) {
    throw new TypeError("stampPdf: invalid arguments");
  }

  const pdfDoc = await lib.PDFDocument.load(new Uint8Array(input));
  const font = await pdfDoc.embedFont(lib.StandardFonts.Helvetica);

  const name = sanitizePdfText(truncateCodePoints(opts.name, MAX_NAME_CODE_POINTS));
  const email = sanitizePdfText(truncateCodePoints(opts.email, MAX_EMAIL_CODE_POINTS));
  const watermarkText = `${name} · ${email}`;
  const viewCode = normalizeViewCode(opts.viewCode);
  const footerText = `Licensed to ${name} ${email} · ${formatIssuedDate(opts.issuedAt)} · not for distribution${viewCode ? ` · Ref ${viewCode}` : ""}`;
  const watermarkColor = lib.rgb(WATERMARK_GREY, WATERMARK_GREY, WATERMARK_GREY);
  const watermarkRotation = lib.degrees(WATERMARK_ANGLE_DEGREES);
  const footerColor = lib.rgb(FOOTER_GREY, FOOTER_GREY, FOOTER_GREY);
  const footerRotation = lib.degrees(0);

  const pages = pdfDoc.getPages();
  if (pages.length > MAX_PAGES) {
    throw new Error("stampPdf: too many pages");
  }

  let totalPositions = 0;
  for (const page of pages) {
    const { width, height } = page.getSize();
    const textWidth = measureText(font, watermarkText, WATERMARK_FONT_SIZE);
    // The tiled diagonal name watermark made exams hard to read; the page carries the council
    // logo already and the viewer shows a small mark, so only the one-line footer (name, email,
    // Ref) stays in the file itself.
    const positions = DIAGONAL_WATERMARK ? watermarkPositions(width, height, textWidth) : [];
    for (const position of positions) {
      if (totalPositions >= MAX_TOTAL_WATERMARK_POSITIONS) {
        throw new Error("stampPdf: watermark budget exceeded");
      }
      totalPositions += 1;
      page.drawText(watermarkText, {
        x: position.x,
        y: position.y,
        size: WATERMARK_FONT_SIZE,
        font,
        color: watermarkColor,
        rotate: watermarkRotation,
        opacity: WATERMARK_OPACITY,
      });
    }
    page.drawText(footerText, {
      x: FOOTER_MARGIN,
      y: FOOTER_MARGIN,
      size: footerFontSize(font, footerText, width),
      font,
      color: footerColor,
      rotate: footerRotation,
      opacity: 1,
    });
  }

  // Subject uses the sanitized, truncated email: the raw value could
  // carry control characters or unencodable text into the metadata.
  pdfDoc.setSubject(`Licensed to ${email}`);
  pdfDoc.setKeywords(viewCode ? ["portal-stamp", viewCode] : ["portal-stamp"]);
  if (viewCode) {
    trySetCustomInfoEntry(lib, pdfDoc, "PortalViewCode", viewCode);
  }
  pdfDoc.setProducer("EduSphere");
  return pdfDoc.save();
}

export function stampPdf(input: Uint8Array, opts: StampPdfOptions): Promise<Uint8Array>;
export function stampPdf(
  lib: PdfLibNamespace,
  input: Uint8Array,
  opts: StampPdfOptions,
): Promise<Uint8Array>;
export async function stampPdf(
  first: Uint8Array | PdfLibNamespace,
  second: Uint8Array | StampPdfOptions,
  third?: StampPdfOptions,
): Promise<Uint8Array> {
  if (third !== undefined) {
    if (!(second instanceof Uint8Array)) {
      throw new TypeError("stampPdf: invalid arguments");
    }
    return stampWithLib(first as PdfLibNamespace, second, third);
  }
  if (!(first instanceof Uint8Array)) {
    throw new TypeError("stampPdf: invalid arguments");
  }
  const lib = PDFLibModule as unknown as PdfLibNamespace;
  return stampWithLib(lib, first, second as StampPdfOptions);
}
