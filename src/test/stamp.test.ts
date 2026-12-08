import { describe, expect, it } from "vitest";
import * as PDFLib from "pdf-lib";
import {
  sanitizePdfText,
  stampPdf,
  type PdfDocumentLike,
  type PdfFont,
  type PdfLibNamespace,
  type PdfPage,
} from "../../supabase/functions/_shared/stamp";

/**
 * Behavioural tests for the shared PDF stamper used by the
 * `get-document` edge function (and by the portal mock).
 *
 * `stampPdf` receives the pdf-lib module explicitly so the same code
 * runs under Deno and under Vitest; these tests inject the real npm
 * `pdf-lib` and verify the stamped output by reloading it.
 */

const STAMP_OPTS = {
  name: "Test Student",
  email: "test.student@example.com",
  issuedAt: new Date("2026-02-03T12:00:00.000Z"),
};

const ARABIC_NAME = "سارة حداد";

async function createThreePagePdf(): Promise<Uint8Array> {
  const pdfDoc = await PDFLib.PDFDocument.create();
  pdfDoc.setTitle("Stamp Test Document");
  pdfDoc.addPage([595, 842]);
  pdfDoc.addPage([595, 842]);
  pdfDoc.addPage([595, 842]);
  return pdfDoc.save();
}

interface StampCapture {
  drawnTexts: string[];
  keywords: string[] | null;
  subject: string | null;
  producer: string | null;
}

function createCapturingLib(capture: StampCapture): PdfLibNamespace {
  const font: PdfFont = {
    widthOfTextAtSize(text: string, size: number): number {
      return text.length * size * 0.5;
    },
  };

  const page: PdfPage = {
    getSize(): { width: number; height: number } {
      return { width: 595, height: 842 };
    },
    drawText(text: string): void {
      capture.drawnTexts.push(text);
    },
  };

  const document: PdfDocumentLike = {
    async embedFont(): Promise<PdfFont> {
      return font;
    },
    getPages(): PdfPage[] {
      return [page];
    },
    setSubject(subject: string): void {
      capture.subject = subject;
    },
    setKeywords(keywords: string[]): void {
      capture.keywords = [...keywords];
    },
    setProducer(producer: string): void {
      capture.producer = producer;
    },
    async save(): Promise<Uint8Array> {
      return new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
    },
  };

  return {
    PDFDocument: {
      async load(): Promise<PdfDocumentLike> {
        return document;
      },
    },
    StandardFonts: { Helvetica: "Helvetica" },
    rgb(red: number, green: number, blue: number): unknown {
      return { red, green, blue };
    },
    degrees(angle: number): unknown {
      return angle;
    },
  };
}

interface PdfDocumentInternalsLike {
  getInfoDict?: unknown;
}

interface InfoDictLike {
  lookup(key: unknown): unknown;
}

function readPortalViewCode(pdfDoc: PDFLib.PDFDocument): string | null {
  const internals = pdfDoc as unknown as PdfDocumentInternalsLike;
  const getInfoDict: unknown = internals.getInfoDict;
  if (typeof getInfoDict !== "function") {
    return null;
  }

  let dictUnknown: unknown;
  try {
    dictUnknown = Reflect.apply(getInfoDict, pdfDoc, []);
  } catch {
    return null;
  }

  if (
    typeof dictUnknown !== "object" ||
    dictUnknown === null ||
    !("lookup" in dictUnknown)
  ) {
    return null;
  }

  const dict = dictUnknown as InfoDictLike;
  const valueUnknown: unknown = dict.lookup(
    PDFLib.PDFName.of("PortalViewCode"),
  );
  if (
    typeof valueUnknown !== "object" ||
    valueUnknown === null ||
    !("decodeText" in valueUnknown)
  ) {
    return null;
  }

  const decodeText: unknown = (valueUnknown as { decodeText?: unknown })
    .decodeText;
  if (typeof decodeText !== "function") {
    return null;
  }

  const decoded: unknown = Reflect.apply(decodeText, valueUnknown, []);
  return typeof decoded === "string" ? decoded : null;
}

describe("stampPdf", () => {
  it("stamps every page without changing the page count and sets the EduSphere metadata", async () => {
    const input = await createThreePagePdf();
    const original = await PDFLib.PDFDocument.load(input);
    expect(original.getPageCount()).toBe(3);

    const stamped = await stampPdf(PDFLib, input, STAMP_OPTS);

    expect(stamped).toBeInstanceOf(Uint8Array);
    expect(stamped.length).toBeGreaterThan(0);
    expect(stamped.length).toBeGreaterThan(input.length);
    expect(new TextDecoder().decode(stamped.subarray(0, 4))).toBe("%PDF");

    const reloaded = await PDFLib.PDFDocument.load(stamped, { updateMetadata: false });
    expect(reloaded.getPageCount()).toBe(3);
    expect(reloaded.getPageCount()).toBe(original.getPageCount());
    expect(reloaded.getSubject()).toContain(STAMP_OPTS.email);
    expect(reloaded.getProducer()).toBe("EduSphere");
    expect(reloaded.getTitle()).toBe("Stamp Test Document");
  });

  it("does not throw for a name with Arabic characters and replaces them with '?'", async () => {
    const input = await createThreePagePdf();

    const stamped = await stampPdf(PDFLib, input, {
      name: ARABIC_NAME,
      email: "sara.haddad@example.com",
      issuedAt: STAMP_OPTS.issuedAt,
    });

    expect(stamped.length).toBeGreaterThan(input.length);

    const reloaded = await PDFLib.PDFDocument.load(stamped, { updateMetadata: false });
    expect(reloaded.getPageCount()).toBe(3);
    expect(reloaded.getSubject()).toContain("sara.haddad@example.com");
    expect(reloaded.getProducer()).toBe("EduSphere");
  });

  it("rejects invalid input that is not a PDF", async () => {
    const invalid = new Uint8Array(128).map(
      (_value, index) => (index * 31 + 7) % 256,
    );

    await expect(stampPdf(PDFLib, invalid, STAMP_OPTS)).rejects.toThrow();
  });

  it("appends the view reference to the footer line when a view code is supplied", async () => {
    const capture: StampCapture = {
      drawnTexts: [],
      keywords: null,
      subject: null,
      producer: null,
    };

    await stampPdf(createCapturingLib(capture), new Uint8Array([1, 2, 3]), {
      ...STAMP_OPTS,
      viewCode: "  ABCD2345 ",
    });

    expect(capture.keywords).toEqual(["portal-stamp", "ABCD2345"]);
    expect(capture.subject).toContain(STAMP_OPTS.email);
    expect(capture.producer).toBe("EduSphere");

    const footers = capture.drawnTexts.filter((text) =>
      text.startsWith("Licensed to "),
    );
    expect(footers).toEqual([
      `Licensed to ${STAMP_OPTS.name} ${STAMP_OPTS.email} · 2026-02-03 · not for distribution · Ref ABCD2345`,
    ]);
    // The diagonal watermark tiles never carry the serial.
    expect(
      capture.drawnTexts.some(
        (text) =>
          text.includes("Ref ABCD2345") && !text.startsWith("Licensed to "),
      ),
    ).toBe(false);
  });

  it("keeps the previous footer and keywords when no view code is supplied", async () => {
    const capture: StampCapture = {
      drawnTexts: [],
      keywords: null,
      subject: null,
      producer: null,
    };

    await stampPdf(createCapturingLib(capture), new Uint8Array([1, 2, 3]), {
      ...STAMP_OPTS,
    });

    expect(capture.keywords).toEqual(["portal-stamp"]);

    const footers = capture.drawnTexts.filter((text) =>
      text.startsWith("Licensed to "),
    );
    expect(footers).toEqual([
      `Licensed to ${STAMP_OPTS.name} ${STAMP_OPTS.email} · 2026-02-03 · not for distribution`,
    ]);
    expect(capture.drawnTexts.some((text) => text.includes("Ref "))).toBe(false);
  });

  it("stores a supplied view code in Keywords and the PortalViewCode info entry", async () => {
    const input = await createThreePagePdf();

    const stamped = await stampPdf(PDFLib, input, {
      ...STAMP_OPTS,
      viewCode: "ABCD2345",
    });

    const reloaded = await PDFLib.PDFDocument.load(stamped, { updateMetadata: false });
    expect(reloaded.getPageCount()).toBe(3);
    expect(reloaded.getTitle()).toBe("Stamp Test Document");
    expect(reloaded.getProducer()).toBe("EduSphere");
    expect(reloaded.getSubject()).toContain(STAMP_OPTS.email);
    expect(reloaded.getKeywords()).toContain("portal-stamp");
    expect(reloaded.getKeywords()).toContain("ABCD2345");
    expect(readPortalViewCode(reloaded)).toBe("ABCD2345");
  });

  it("leaves Keywords and the custom info entry untouched without a view code", async () => {
    const input = await createThreePagePdf();

    const stamped = await stampPdf(PDFLib, input, STAMP_OPTS);

    const reloaded = await PDFLib.PDFDocument.load(stamped, { updateMetadata: false });
    expect(reloaded.getKeywords()).toBe("portal-stamp");
    expect(readPortalViewCode(reloaded)).toBeNull();
  });
});

describe("sanitizePdfText", () => {
  it("preserves printable ASCII unchanged", () => {
    expect(sanitizePdfText("Licensed to test.student@example.com")).toBe(
      "Licensed to test.student@example.com",
    );
  });

  it("replaces characters Helvetica cannot encode with '?'", () => {
    expect(sanitizePdfText(ARABIC_NAME)).toBe("???? ????");
    expect(sanitizePdfText(ARABIC_NAME)).not.toMatch(/[؀-ۿ]/);
  });
});
