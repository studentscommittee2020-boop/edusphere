/**
 * Server-side PDF stamping for the EduSphere portal.
 *
 * This module is pure TypeScript and has no URL or runtime-specific imports,
 * so the same code can run in Deno Edge Functions and in Vitest (with the
 * npm `pdf-lib` package injected). The caller injects the pdf-lib module;
 * this file only relies on the small structural subset declared below.
 *
 * Every page receives a diagonal, repeated watermark naming the licensee and
 * a footer licensing line. When a per-view serial (`viewCode`) is supplied,
 * the footer gains that reference and the serial is stored in the PDF
 * metadata (Keywords plus the custom `PortalViewCode` info entry). PDF
 * metadata is set without altering the document title. Characters outside
 * the WinAnsi repertoire that the standard Helvetica font can encode are
 * replaced with `?`.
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
  // Method syntax keeps this structurally compatible with pdf-lib's own
  // (richer) option types.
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
  // Optional constructors used only to write the custom PortalViewCode
  // info entry. The real npm and esm.sh pdf-lib modules provide both.
  PDFName?: { of(name: string): unknown };
  PDFString?: { of(text: string): unknown };
}

export interface StampPdfOptions {
  name: string;
  email: string;
  issuedAt: Date;
  /**
   * Optional per-view serial (8 characters from the portal alphabet).
   * When present it is appended to the footer line as `· Ref <code>`,
   * added to the Keywords metadata and stored under the custom PDF info
   * key `PortalViewCode`.
   */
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
const FOOTER_MARGIN = 24;
const FOOTER_GREY = 0.35;

const MAX_VIEW_CODE_LENGTH = 64;

/** WinAnsi characters beyond Latin-1 that Helvetica can encode. */
const WIN_ANSI_EXTRA_CODE_POINTS = new Set<number>([
  338, // Œ
  339, // œ
  352, // Š
  353, // š
  376, // Ÿ
  381, // Ž
  382, // ž
  402, // ƒ
  710, // ˆ
  732, // ˜
  8211, // –
  8212, // —
  8216, // ‘
  8217, // ’
  8218, // ‚
  8220, // “
  8221, // ”
  8222, // „
  8224, // †
  8225, // ‡
  8226, // •
  8230, // …
  8240, // ‰
  8249, // ‹
  8250, // ›
  8364, // €
  8482, // ™
]);

function isWinAnsiCodePoint(codePoint: number): boolean {
  if (codePoint >= 32 && codePoint <= 126) {
    return true;
  }
  // Latin-1 supplement, excluding the soft hyphen (U+00AD), which has no
  // WinAnsiEncoding mapping.
  if (codePoint >= 160 && codePoint <= 255 && codePoint !== 173) {
    return true;
  }
  return WIN_ANSI_EXTRA_CODE_POINTS.has(codePoint);
}

/**
 * Replaces every character the standard Helvetica font cannot encode with
 * `?`, leaving WinAnsi text (including accented Latin names and the middle
 * dot used in watermarks) untouched.
 *
 * The input is NFC-normalized first so a decomposed accented letter such as
 * `e` followed by a combining acute accent becomes the single precomposed
 * WinAnsi code point `é`, instead of the letter followed by `?` for the
 * combining mark.
 */
export function sanitizePdfText(value: string): string {
  const normalized = value.normalize("NFC");
  let result = "";
  for (const character of normalized) {
    const codePoint = character.codePointAt(0) ?? 63;
    result += isWinAnsiCodePoint(codePoint) ? character : "?";
  }
  return result;
}

/**
 * Normalizes a caller-supplied view serial for stamping: WinAnsi-sanitized,
 * trimmed, internal whitespace removed, length capped. An absent or empty
 * serial normalizes to "" and stamps exactly as before this field existed.
 */
function normalizeViewCode(value: string | undefined): string {
  if (value === undefined) {
    return "";
  }
  const cleaned = sanitizePdfText(value).trim().replace(/\s+/g, "");
  return cleaned.slice(0, MAX_VIEW_CODE_LENGTH);
}

function formatIssuedDate(issuedAt: Date): string {
  if (Number.isNaN(issuedAt.getTime())) {
    return "unknown-date";
  }
  return issuedAt.toISOString().slice(0, 10);
}

function measureText(font: PdfFont, text: string, size: number): number {
  const measured = font.widthOfTextAtSize(text, size);
  if (Number.isFinite(measured) && measured > 0) {
    return measured;
  }
  return text.length * size * 0.5;
}

interface WatermarkPosition {
  x: number;
  y: number;
}

/**
 * Anchor points for the repeated diagonal watermark. Anchors are laid out in
 * the rotated (along/perpendicular) coordinate frame so the tiles span the
 * whole page extent, including its corners, at the 35-degree angle.
 */
function watermarkPositions(
  width: number,
  height: number,
  textWidth: number,
): WatermarkPosition[] {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return [];
  }

  const angleRadians = (WATERMARK_ANGLE_DEGREES * Math.PI) / 180;
  const directionX = Math.cos(angleRadians);
  const directionY = Math.sin(angleRadians);
  const perpendicularX = -directionY;
  const perpendicularY = directionX;

  const centerX = width / 2;
  const centerY = height / 2;

  const halfAlong =
    (Math.abs(width * directionX) + Math.abs(height * directionY)) / 2;
  const halfPerpendicular =
    (Math.abs(width * perpendicularX) + Math.abs(height * perpendicularY)) /
    2;

  const safeTextWidth =
    Number.isFinite(textWidth) && textWidth > 0 ? textWidth : 0;
  const stepAlong = safeTextWidth + WATERMARK_GAP_ALONG;
  const stepPerpendicular = WATERMARK_LINE_SPACING;

  const positions: WatermarkPosition[] = [];

  for (
    let perpendicularOffset = -halfPerpendicular - stepPerpendicular;
    perpendicularOffset <= halfPerpendicular + stepPerpendicular;
    perpendicularOffset += stepPerpendicular
  ) {
    for (
      let alongOffset = -halfAlong - safeTextWidth;
      alongOffset <= halfAlong;
      alongOffset += stepAlong
    ) {
      positions.push({
        x:
          centerX +
          directionX * alongOffset +
          perpendicularX * perpendicularOffset,
        y:
          centerY +
          directionY * alongOffset +
          perpendicularY * perpendicularOffset,
      });
    }
  }

  return positions;
}

function footerFontSize(
  font: PdfFont,
  footerText: string,
  pageWidth: number,
): number {
  const maxWidth = pageWidth - FOOTER_MARGIN * 2;
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) {
    return FOOTER_FONT_SIZE;
  }

  let size = FOOTER_FONT_SIZE;
  while (
    size > FOOTER_MIN_FONT_SIZE &&
    measureText(font, footerText, size) > maxWidth
  ) {
    size -= 0.5;
  }
  return size;
}

interface PdfContextLike {
  trailerInfo?: { Info?: unknown } | null;
  lookup?: unknown;
}

interface PdfDocumentInternalsLike {
  getInfoDict?: unknown;
  context?: unknown;
}

function isPdfInfoDictLike(value: unknown): value is PdfInfoDictLike {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const setValue: unknown = (value as { set?: unknown }).set;
  return typeof setValue === "function";
}

function asPdfContextLike(value: unknown): PdfContextLike | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  return value as PdfContextLike;
}

/**
 * Writes one custom entry into the PDF info dictionary through pdf-lib's
 * own structures. pdf-lib exposes no public custom-metadata setter, so the
 * entry is written via its info-dict accessor when present, falling back
 * to resolving the trailer Info reference through the document context.
 * The real npm and esm.sh builds provide both paths; a minimal injected
 * implementation without them simply reports false and the portable
 * Keywords entry (written by the caller) still carries the serial.
 * Returns true only when the entry was actually written.
 */
function trySetCustomInfoEntry(
  lib: PdfLibNamespace,
  pdfDoc: PdfDocumentLike,
  key: string,
  value: string,
): boolean {
  const pdfName = lib.PDFName;
  const pdfString = lib.PDFString;
  if (!pdfName || !pdfString) {
    return false;
  }

  let keyObject: unknown;
  let valueObject: unknown;
  try {
    keyObject = pdfName.of(key);
    valueObject = pdfString.of(value);
  } catch {
    return false;
  }

  const internals = pdfDoc as unknown as PdfDocumentInternalsLike;

  const getInfoDict: unknown = internals.getInfoDict;
  if (typeof getInfoDict === "function") {
    try {
      const dictUnknown: unknown = Reflect.apply(getInfoDict, pdfDoc, []);
      if (isPdfInfoDictLike(dictUnknown)) {
        try {
          dictUnknown.set(keyObject, valueObject);
          return true;
        } catch {
          // Fall through to the context path below.
        }
      }
    } catch {
      // Fall through to the context path below.
    }
  }

  const context = asPdfContextLike(internals.context);
  const lookup: unknown = context?.lookup;
  const infoRef: unknown = context?.trailerInfo?.Info;
  if (
    context !== null &&
    typeof lookup === "function" &&
    infoRef !== undefined &&
    infoRef !== null
  ) {
    try {
      const dictUnknown: unknown = Reflect.apply(lookup, context, [infoRef]);
      if (isPdfInfoDictLike(dictUnknown)) {
        try {
          dictUnknown.set(keyObject, valueObject);
          return true;
        } catch {
          return false;
        }
      }
    } catch {
      return false;
    }
  }

  return false;
}

/**
 * Stamps every page of `input` with a repeated diagonal watermark
 * `<name> · <email>` and a licensing footer, sets the Subject, Keywords and
 * Producer metadata (leaving the Title unchanged), and returns the stamped
 * PDF bytes. Throws if the input cannot be loaded or stamped; callers must
 * fail closed and never fall back to the unstamped file.
 *
 * When `opts.viewCode` is present, the footer line gains `· Ref <code>`
 * and the serial is stored in the Keywords metadata and under the custom
 * PDF info key `PortalViewCode`. Without it, output is identical to the
 * pre-serial behaviour.
 */
export async function stampPdf(
  lib: PdfLibNamespace,
  input: Uint8Array,
  opts: StampPdfOptions,
): Promise<Uint8Array> {
  // Copy into a Uint8Array of this realm: pdf-lib's input check uses
  // `instanceof`, which fails for buffers created in another JS realm
  // (for example jsdom's TextEncoder in tests).
  const pdfDoc = await lib.PDFDocument.load(new Uint8Array(input));
  const font = await pdfDoc.embedFont(lib.StandardFonts.Helvetica);

  const name = sanitizePdfText(opts.name);
  const email = sanitizePdfText(opts.email);
  const watermarkText = `${name} · ${email}`;
  const viewCode = normalizeViewCode(opts.viewCode);
  const footerText = `Licensed to ${name} ${email} · ${formatIssuedDate(
    opts.issuedAt,
  )} · not for distribution${viewCode ? ` · Ref ${viewCode}` : ""}`;

  const watermarkColor = lib.rgb(
    WATERMARK_GREY,
    WATERMARK_GREY,
    WATERMARK_GREY,
  );
  const watermarkRotation = lib.degrees(WATERMARK_ANGLE_DEGREES);
  const footerColor = lib.rgb(FOOTER_GREY, FOOTER_GREY, FOOTER_GREY);
  const footerRotation = lib.degrees(0);

  for (const page of pdfDoc.getPages()) {
    const { width, height } = page.getSize();
    const textWidth = measureText(font, watermarkText, WATERMARK_FONT_SIZE);

    for (const position of watermarkPositions(width, height, textWidth)) {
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

  pdfDoc.setSubject(`Licensed to ${opts.email}`);
  pdfDoc.setKeywords(viewCode ? ["portal-stamp", viewCode] : ["portal-stamp"]);
  if (viewCode) {
    // Written after setSubject/setKeywords so the info dictionary exists.
    // With the real pdf-lib builds this stores the custom PortalViewCode
    // entry; the Keywords entry above is the portable representation.
    trySetCustomInfoEntry(lib, pdfDoc, "PortalViewCode", viewCode);
  }
  pdfDoc.setProducer("EduSphere");

  return pdfDoc.save();
}
