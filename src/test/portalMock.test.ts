import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UploadMeta } from "@/types/portal";

/**
 * Behavioural tests for the in-memory portal (`portalMock`) exercised
 * through the real service layer (`portalApi`).
 *
 * `portalApi` captures `USE_MOCK` from `import.meta.env` when the module
 * is first evaluated, so every test resets the module registry, stubs
 * `VITE_PORTAL_MOCK=1`, and only then dynamically imports the service.
 * Resetting modules per test also reseeds the mock store, so tests are
 * independent of execution order.
 */
type PortalApi = typeof import("@/services/portalApi");

const MAX_PDF_BYTES = 50 * 1024 * 1024;

const STUDENT_INPUT = {
  full_name: "Test Student",
  email: "test.student@example.com",
  access_code: "DEMO-1234",
};

const COUNCIL_INPUT = {
  email: "council@example.com",
  password: "council-demo-pass",
};

const OWNER_INPUT = {
  email: "owner@example.com",
  password: "owner-demo-pass",
};

const UPLOAD_META: UploadMeta = {
  title: "UnitTestUpload Guide",
  semester: "LS2",
  track: "english",
  course: "UnitTestUploadCourse",
  kind: "guide",
  exam_type: null,
  year: 2026,
};

function makePdfFile(name = "test-document.pdf"): File {
  return new File(["%PDF-1.4\n% EduSphere portal mock test fixture\n"], name, {
    type: "application/pdf",
  });
}

function makeTextFile(): File {
  return new File(["plain notes, not a pdf"], "notes.txt", {
    type: "text/plain",
  });
}

function makeOversizedPdfFile(): File {
  const stubbed = new File(["%PDF-1.4\n"], "huge.pdf", {
    type: "application/pdf",
  });
  try {
    // Avoid allocating a real 50 MB payload when the environment lets us
    // stub `size`; validators read `file.size`, so this still exercises
    // the production size check. Fall back to a real payload otherwise.
    Object.defineProperty(stubbed, "size", { value: MAX_PDF_BYTES + 1 });
  } catch {
    // Fall through to the real oversized payload below.
  }
  if (stubbed.size > MAX_PDF_BYTES) {
    return stubbed;
  }
  return new File(["%PDF-1.4\n" + "x".repeat(MAX_PDF_BYTES + 1)], "huge.pdf", {
    type: "application/pdf",
  });
}

describe("portal service in mock mode", () => {
  let api!: PortalApi;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("VITE_PORTAL_MOCK", "1");
    // Placeholders keep the lazily imported Supabase client constructible
    // in tests; in mock mode no network call is ever made through it.
    vi.stubEnv("VITE_SUPABASE_URL", "http://localhost:54321");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "mock-anon-key-for-tests");
    window.localStorage.clear();
    api = await import("@/services/portalApi");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  const loginStudent = async (): Promise<void> => {
    await api.studentLogin({ ...STUDENT_INPUT });
  };

  const loginCouncil = async (): Promise<void> => {
    await api.staffLogin(COUNCIL_INPUT.email, COUNCIL_INPUT.password);
  };

  describe("student sign-in", () => {
    it("succeeds with the seeded demo access code", async () => {
      await expect(api.studentLogin({ ...STUDENT_INPUT })).resolves.toMatchObject({ role: "student" });
    });

    it("rejects a wrong access code with a readable error", async () => {
      await expect(
        api.studentLogin({ ...STUDENT_INPUT, access_code: "DEMO-9999" }),
      ).rejects.toThrow(/invalid/i);
    });
  });

  describe("staff sign-in", () => {
    it("succeeds for the seeded council account", async () => {
      await expect(
        api.staffLogin(COUNCIL_INPUT.email, COUNCIL_INPUT.password),
      ).resolves.toMatchObject({ role: "council" });
    });

    it("succeeds for the seeded owner account", async () => {
      await expect(
        api.staffLogin(OWNER_INPUT.email, OWNER_INPUT.password),
      ).resolves.toMatchObject({ role: "owner" });
    });

    it("rejects a wrong staff password", async () => {
      await expect(
        api.staffLogin(COUNCIL_INPUT.email, "wrong-password-123"),
      ).rejects.toThrow(/invalid/i);
    });
  });

  describe("document listing", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("returns the seeded library across the original levels and all three tracks", async () => {
      const docs = await api.listDocuments({ limit: 500 });

      expect(docs.length).toBeGreaterThanOrEqual(12);
      expect(new Set(docs.map((doc) => doc.semester))).toEqual(
        expect.objectContaining(new Set(["LS1", "LS2", "LS3"])),
      );
      expect(new Set(docs.map((doc) => doc.track))).toEqual(
        new Set(["french", "english", "arabic"]),
      );
    });

    it("filters by semester", async () => {
      const all = await api.listDocuments();
      const docs = await api.listDocuments({ semester: "LS1" });

      expect(docs).toHaveLength(all.filter((doc) => doc.semester === "LS1").length);
      expect(docs.length).toBeGreaterThan(0);

      expect(docs.every((doc) => doc.semester === "LS1")).toBe(true);
    });

    it("filters by track", async () => {
      const all = await api.listDocuments();
      const docs = await api.listDocuments({ track: "english" });

      expect(docs).toHaveLength(all.filter((doc) => doc.track === "english").length);
      expect(docs.length).toBeGreaterThan(0);

      expect(docs.every((doc) => doc.track === "english")).toBe(true);
    });

    it("filters by kind", async () => {
      const all = await api.listDocuments();
      const docs = await api.listDocuments({ kind: "past_exam" });

      expect(docs).toHaveLength(all.filter((doc) => doc.kind === "past_exam").length);
      expect(docs.length).toBeGreaterThan(0);

      expect(docs.every((doc) => doc.kind === "past_exam")).toBe(true);
    });

    it("combines semester and track filters", async () => {
      const all = await api.listDocuments();
      const docs = await api.listDocuments({ semester: "LS1", track: "english" });

      expect(docs).toHaveLength(all.filter((doc) => doc.semester === "LS1" && doc.track === "english").length);
      expect(docs.length).toBeGreaterThan(0);

      expect(
        docs.every((doc) => doc.semester === "LS1" && doc.track === "english"),
      ).toBe(true);
    });

    it("filters by search term and returns nothing for a non-match", async () => {
      const all = await api.listDocuments();
      const docs = await api.listDocuments({ search: "Anatomy" });

      expect(docs).toHaveLength(
        all.filter((doc) => `${doc.title} ${doc.course}`.toLowerCase().includes("anatomy")).length,
      );
      expect(docs.length).toBeGreaterThan(0);
      expect(
        docs.every((doc) =>
          `${doc.title} ${doc.course}`.toLowerCase().includes("anatomy"),
        ),
      ).toBe(true);

      const none = await api.listDocuments({ search: "QuantumZebra" });
      expect(none).toEqual([]);
    });
  });

  describe("course counts", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("groups documents by semester, track and course with counts summing to the library size", async () => {
      const courses = await api.listCourses();
      const all = await api.listDocuments({ limit: 500 });

      expect(courses.reduce((sum, row) => sum + row.count, 0)).toBe(all.length);
      expect(courses.every((row) => row.count >= 1)).toBe(true);
      expect(
        new Set(
          courses.map((row) => `${row.semester}|${row.track}|${row.course}`),
        ).size,
      ).toBe(courses.length);

      const anatomy = courses.find(
        (row) =>
          row.semester === "LS1" && row.track === "french" && row.course === "Anatomy",
      );
      expect(anatomy).toBeDefined();
      expect(anatomy?.count).toBe(1);
    });
  });

  describe("document access", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("returns stamped PDF bytes together with the student's watermark", async () => {
      const docs = await api.listDocuments();
      const doc = docs[0];
      if (!doc) {
        throw new Error("Seeded library unexpectedly empty");
      }

      const access = await api.getDocumentAccess(doc.id);

      expect(access.data).toBeInstanceOf(ArrayBuffer);
      expect(access.data.byteLength).toBeGreaterThan(0);
      const headerBytes = new Uint8Array(access.data.slice(0, 4));
      expect(Array.from(headerBytes)).toEqual([0x25, 0x50, 0x44, 0x46]);
      expect(new TextDecoder().decode(headerBytes)).toBe("%PDF");
      expect(access.title).toBe(doc.title);
      expect(access.kind).toBe(doc.kind);
      expect(access.watermark).toEqual({
        name: STUDENT_INPUT.full_name,
        email: STUDENT_INPUT.email,
        viewCode: expect.any(String),
      });
    });

    it("rejects an unknown document id", async () => {
      await expect(
        api.getDocumentAccess("00000000-0000-4000-8000-000000000000"),
      ).rejects.toThrow(/not found|does not exist|unknown/i);
    });
  });

  describe("council account management", () => {
    it("forbids council from creating council accounts", async () => {
      await loginCouncil();

      await expect(
        api.createCouncil({
          email: "new.council@example.com",
          password: "new-council-password",
        }),
      ).rejects.toThrow(/owner|permission/i);
    });

    it("allows the owner to create a council account that then appears in the list", async () => {
      await api.staffLogin(OWNER_INPUT.email, OWNER_INPUT.password);

      await api.createCouncil({
        email: "second.council@example.com",
        password: "second-council-password",
      });

      const council = await api.listCouncil();
      const created = council.find(
        (member) => member.email.toLowerCase() === "second.council@example.com",
      );
      expect(created).toBeDefined();
      expect(created?.user_id).toBeTruthy();
    });
  });

  describe("upload and delete", () => {
    beforeEach(async () => {
      await loginCouncil();
    });

    it("rejects a non-PDF file and stores nothing", async () => {
      const before = await api.listDocuments();

      await expect(api.uploadDocument(makeTextFile(), UPLOAD_META)).rejects.toThrow(
        /pdf/i,
      );

      expect(await api.listDocuments()).toHaveLength(before.length);
    });

    it("rejects a PDF over 50 MB and stores nothing", async () => {
      const before = await api.listDocuments();

      await expect(
        api.uploadDocument(makeOversizedPdfFile(), UPLOAD_META),
      ).rejects.toThrow(/too large|50 MB/i);

      expect(await api.listDocuments()).toHaveLength(before.length);
    });

    it("makes an uploaded document appear in the library and removes it on delete", async () => {
      const before = await api.listDocuments();
      const file = makePdfFile("uploaded-guide.pdf");

      const uploaded = await api.uploadDocument(file, UPLOAD_META);

      expect(uploaded.id).toBeTruthy();
      expect(uploaded.title).toBe(UPLOAD_META.title);
      expect(uploaded.semester).toBe(UPLOAD_META.semester);
      expect(uploaded.track).toBe(UPLOAD_META.track);
      expect(uploaded.course).toBe(UPLOAD_META.course);
      expect(uploaded.kind).toBe(UPLOAD_META.kind);
      expect(uploaded.file_size).toBeGreaterThan(0);

      const found = await api.listDocuments({ search: "UnitTestUpload" });
      expect(found.map((doc) => doc.id)).toContain(uploaded.id);
      expect(await api.listDocuments()).toHaveLength(before.length + 1);

      await api.deleteDocument(uploaded.id);

      expect(await api.listDocuments({ search: "UnitTestUpload" })).toEqual([]);
      expect((await api.listDocuments()).map((doc) => doc.id)).not.toContain(
        uploaded.id,
      );
      expect(await api.listDocuments()).toHaveLength(before.length);
    });
  });

  describe("access codes", () => {
    beforeEach(async () => {
      await loginCouncil();
    });

    it("returns the generated plain code once and never exposes it in the list", async () => {
      const created = await api.createAccessCode({ label: "Unit test cohort" });

      expect(created.id).toBeTruthy();
      expect(created.label).toBe("Unit test cohort");
      expect(created.code).toMatch(/^[A-Z]+-\d{4}-[A-Z]+/);

      const codes = await api.listAccessCodes();
      const listed = codes.find((row) => row.id === created.id);
      expect(listed).toBeDefined();
      expect(listed?.label).toBe("Unit test cohort");
      expect(listed).not.toHaveProperty("code");
      expect(JSON.stringify(codes)).not.toContain(created.code);
      expect(JSON.stringify(codes)).not.toContain("DEMO-1234");
    });

    it("honours a caller-supplied code and keeps it out of the list", async () => {
      const created = await api.createAccessCode({
        label: "Supplied code cohort",
        code: "KITE-7777-MOSS",
      });

      expect(created.code).toBe("KITE-7777-MOSS");

      const codes = await api.listAccessCodes();
      expect(codes.some((row) => row.id === created.id)).toBe(true);
      expect(JSON.stringify(codes)).not.toContain("KITE-7777-MOSS");
    });
  });

  describe("student revocation", () => {
    it("rejects student sign-in after the council revokes the student", async () => {
      await loginCouncil();

      const students = await api.listStudents();
      const target = students.find((student) => student.status === "active");
      if (!target) {
        throw new Error("No active seeded student found in mock store");
      }
      expect(target.status).toBe("active");

      await api.setStudentStatus(target.user_id, "revoked");

      const after = await api.listStudents();
      expect(after.find((student) => student.user_id === target.user_id)?.status).toBe(
        "revoked",
      );

      await expect(
        api.studentLogin({
          full_name: target.full_name,
          email: target.email,
          access_code: "DEMO-1234",
        }),
      ).rejects.toThrow();
    });
  });

  describe("course facets", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("returns unfolded per-kind rows whose counts sum to the library size", async () => {
      const facets = await api.listCourseFacets();
      const docs = await api.listDocuments({ limit: 500 });

      expect(facets.reduce((sum, row) => sum + row.count, 0)).toBe(docs.length);
      expect(facets.length).toBeGreaterThan(0);
      expect(facets.every((row) => row.count >= 1)).toBe(true);
      expect(
        new Set(
          facets.map(
            (row) =>
              `${row.semester}|${row.track}|${row.course}|${row.kind}`,
          ),
        ).size,
      ).toBe(facets.length);
      expect(
        facets.every((row) =>
          ["past_exam", "mock_exam", "guide", "notes", "other"].includes(
            row.kind,
          ),
        ),
      ).toBe(true);
    });

    it("folds back to listCourses when kinds are summed", async () => {
      const facets = await api.listCourseFacets();
      const courses = await api.listCourses();

      const folded = new Map<string, number>();
      for (const row of facets) {
        const key = `${row.semester}|${row.track}|${row.course}`;
        folded.set(key, (folded.get(key) ?? 0) + row.count);
      }
      expect(folded.size).toBe(courses.length);
      for (const course of courses) {
        const key = `${course.semester}|${course.track}|${course.course}`;
        expect(folded.get(key)).toBe(course.count);
      }
    });

    it("includes the original Anatomy facet and facets for the new levels", async () => {
      const facets = await api.listCourseFacets();

      const anatomy = facets.find(
        (row) =>
          row.semester === "LS1" &&
          row.track === "french" &&
          row.course === "Anatomy" &&
          row.kind === "past_exam",
      );
      expect(anatomy).toBeDefined();
      expect(anatomy?.count).toBe(1);

      const pharmacology = facets.find(
        (row) =>
          row.semester === "LS4" &&
          row.track === "french" &&
          row.course === "Pharmacology" &&
          row.kind === "past_exam",
      );
      expect(pharmacology).toBeDefined();
      expect(pharmacology?.count).toBe(1);

      const concours = facets.find(
        (row) =>
          row.semester === "CONCOURS" &&
          row.track === "arabic" &&
          row.course === "Pharmacology" &&
          row.kind === "mock_exam",
      );
      expect(concours).toBeDefined();
      expect(concours?.count).toBe(1);

      const master = facets.find(
        (row) =>
          row.semester === "MS1" &&
          row.track === "french" &&
          row.course === "Internal Medicine" &&
          row.kind === "past_exam",
      );
      expect(master).toBeDefined();
      expect(master?.count).toBe(1);
    });
  });

  describe("document limit, offset and ordering", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("honours limit as a page size", async () => {
      const page = await api.listDocuments({ limit: 5 });

      expect(page).toHaveLength(5);
    });

    it("honours offset so consecutive pages are disjoint and contiguous", async () => {
      const first = await api.listDocuments({ limit: 10, offset: 0 });
      const second = await api.listDocuments({ limit: 10, offset: 10 });
      const head = await api.listDocuments({ limit: 20, offset: 0 });

      expect(first).toHaveLength(10);
      expect(second).toHaveLength(10);
      const firstIds = new Set(first.map((doc) => doc.id));
      expect(second.every((doc) => !firstIds.has(doc.id))).toBe(true);
      expect([...first, ...second].map((doc) => doc.id)).toEqual(
        head.map((doc) => doc.id),
      );
    });

    it("clamps limit to 1..500 and offset to a minimum of 0", async () => {
      const one = await api.listDocuments({ limit: 0 });
      expect(one).toHaveLength(1);

      const huge = await api.listDocuments({ limit: 10000 });
      const all = await api.listDocuments({ limit: 500 });
      expect(huge).toHaveLength(all.length);
      expect(all.length).toBeGreaterThan(1);

      const negative = await api.listDocuments({ limit: 3, offset: -5 });
      const fromStart = await api.listDocuments({ limit: 3, offset: 0 });
      expect(negative.map((doc) => doc.id)).toEqual(
        fromStart.map((doc) => doc.id),
      );

      expect(await api.listDocuments({ limit: 10, offset: 10000 })).toEqual([]);
    });

    it("orders by year descending (nulls last) then title ascending", async () => {
      const docs = await api.listDocuments({ limit: 500 });

      for (let index = 1; index < docs.length; index += 1) {
        const previous = docs[index - 1];
        const current = docs[index];
        if (!previous || !current) continue;
        if (previous.year !== null && current.year !== null) {
          expect(previous.year).toBeGreaterThanOrEqual(current.year);
          if (previous.year === current.year) {
            expect(previous.title.localeCompare(current.title)).toBeLessThanOrEqual(0);
          }
        } else if (previous.year === null) {
          expect(current.year).toBeNull();
        }
      }

      const year2025 = await api.listDocuments({ year: 2025, limit: 500 });
      const titles = year2025.map((doc) => doc.title);
      expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b)));
    });
  });

  describe("null-year ordering", () => {
    beforeEach(async () => {
      await loginCouncil();
    });

    it("sorts a document with no year after every dated document", async () => {
      const uploaded = await api.uploadDocument(makePdfFile("no-year-guide.pdf"), {
        title: "Aardvark Null Year Guide",
        semester: "LS4",
        track: "english",
        course: "NullYearCourse",
        kind: "guide",
        exam_type: null,
        year: null,
      });

      const docs = await api.listDocuments({ limit: 500 });
      const last = docs[docs.length - 1];
      if (!last) {
        throw new Error("Seeded library unexpectedly empty");
      }
      expect(last.id).toBe(uploaded.id);
      expect(last.year).toBeNull();
      expect(docs.slice(0, -1).every((doc) => doc.year !== null)).toBe(true);
    });
  });

  describe("seeded new levels", () => {
    beforeEach(async () => {
      await loginStudent();
    });

    it("filters by LS4, LS5, LS6, MS1 and CONCOURS", async () => {
      for (const semester of ["LS4", "LS5", "LS6", "MS1", "CONCOURS"]) {
        const docs = await api.listDocuments({ semester, limit: 500 });
        expect(docs.length).toBeGreaterThan(0);
        expect(docs.every((doc) => doc.semester === semester)).toBe(true);
      }
    });

    it("spans years 2018-2026 and midterm, final and resit sessions", async () => {
      const docs = await api.listDocuments({ limit: 500 });
      const years = docs
        .map((doc) => doc.year)
        .filter((year): year is number => year !== null);

      expect(Math.min(...years)).toBeLessThanOrEqual(2018);
      expect(Math.max(...years)).toBe(2026);
      expect(new Set(docs.map((doc) => doc.exam_type))).toEqual(
        new Set(["midterm", "final", "resit", null]),
      );
    });

    it("includes several study guides and mock exams in the new levels", async () => {
      const guides = await api.listDocuments({ kind: "guide", limit: 500 });
      const mocks = await api.listDocuments({ kind: "mock_exam", limit: 500 });

      expect(guides.length).toBeGreaterThanOrEqual(5);
      expect(mocks.length).toBeGreaterThanOrEqual(5);
      expect(
        guides.some((doc) => doc.semester === "MS1"),
      ).toBe(true);
      expect(
        mocks.some((doc) => doc.semester === "CONCOURS"),
      ).toBe(true);
      expect(
        mocks.some((doc) =>
          ["LS4", "LS5", "LS6", "MS1", "CONCOURS"].includes(doc.semester),
        ),
      ).toBe(true);
    });
  });
});

describe("portal service in mock mode (v4 abuse controls, appended)", () => {
  let api!: PortalApi;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("VITE_PORTAL_MOCK", "1");
    vi.stubEnv("VITE_SUPABASE_URL", "http://localhost:54321");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "mock-anon-key-for-tests");
    window.localStorage.clear();
    api = await import("@/services/portalApi");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  const loginCouncil = async (): Promise<void> => {
    await api.staffLogin(COUNCIL_INPUT.email, COUNCIL_INPUT.password);
  };

  it("creates a personal code bound to one email and enforces it at sign-in", async () => {
    await loginCouncil();
    const created = await api.createAccessCode({
      label: "Nour Personal",
      email: "Nour@Example.com",
    });

    expect(created.email).toBe("nour@example.com");
    expect(created.max_students).toBe(1);
    expect(created.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

    const listed = (await api.listAccessCodes()).find((row) => row.id === created.id);
    expect(listed?.bound_email).toBe("nour@example.com");
    expect(listed?.max_students).toBe(1);
    expect(listed?.students_used).toBe(0);
    expect(JSON.stringify(await api.listAccessCodes())).not.toContain(created.code);

    await expect(
      api.signIn({
        email: "other@example.com",
        secret: created.code,
        full_name: "Other Student",
      }),
    ).rejects.toThrow("Invalid name, email or access code");

    const first = await api.signIn({
      email: "nour@example.com",
      secret: created.code,
      full_name: "Nour Personal",
    });
    expect(first.role).toBe("student");

    const again = await api.signIn({
      email: "nour@example.com",
      secret: created.code,
      full_name: "Nour Personal",
    });
    expect(again.role).toBe("student");

    await expect(
      api.signIn({
        email: "second@example.com",
        secret: created.code,
        full_name: "Second Student",
      }),
    ).rejects.toThrow("Invalid name, email or access code");
  });

  it("keeps the shared DEMO code shared and counts its students", async () => {
    await loginCouncil();
    const before = (await api.listAccessCodes()).find(
      (row) => row.label === "Demo access code",
    );
    expect(before?.max_students).toBeNull();
    expect(before?.bound_email).toBeNull();
    expect(before?.students_used).toBeGreaterThanOrEqual(5);

    await api.studentLogin({
      full_name: "Group One",
      email: "group-one@example.com",
      access_code: "DEMO-1234",
    });
    await api.studentLogin({
      full_name: "Group Two",
      email: "group-two@example.com",
      access_code: "DEMO-1234",
    });

    await loginCouncil();
    const after = (await api.listAccessCodes()).find(
      (row) => row.id === before?.id,
    );
    expect(after?.students_used).toBe((before?.students_used ?? 0) + 2);
  });

  it("requires terms acceptance for a personal-code student before opening a document", async () => {
    await loginCouncil();
    const created = await api.createAccessCode({
      label: "Terms Student",
      email: "terms.student@example.com",
    });
    await api.signIn({
      email: "terms.student@example.com",
      secret: created.code,
      full_name: "Terms Student",
    });

    const statusBefore = await api.getTermsStatus();
    expect(statusBefore.version).toBe("v1");
    expect(statusBefore.accepted).toBe(false);

    const docs = await api.listDocuments({ limit: 1 });
    const doc = docs[0];
    if (!doc) throw new Error("Seeded library unexpectedly empty");

    await expect(api.getDocumentAccess(doc.id)).rejects.toThrow(
      /^terms_required/,
    );
    await expect(api.acceptTerms("v0")).rejects.toThrow(/no longer current/i);

    await api.acceptTerms("v1");
    expect((await api.getTermsStatus()).accepted).toBe(true);

    const access = await api.getDocumentAccess(doc.id);
    expect(access.watermark.viewCode).toMatch(
      /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/,
    );
    expect(access.watermark.name).toBe("Terms Student");
  });

  it("warns Sara about the device allowance and clears it after a reset", async () => {
    const warned = await api.signIn({
      email: "sara@example.com",
      secret: "DEMO-1234",
      full_name: "Sara Haddad",
    });
    expect(warned.warning).toBe("device_limit");
    expect(warned.devices_30d).toBeGreaterThan(3);

    await api.logout();
    await loginCouncil();
    const deleted = await api.resetUserDevices(
      "44444444-4444-4444-8444-000000000001",
    );
    expect(deleted).toBeGreaterThanOrEqual(4);
    expect(
      await api.listUserDevices("44444444-4444-4444-8444-000000000001"),
    ).toEqual([]);

    await api.logout();
    const afterReset = await api.signIn({
      email: "sara@example.com",
      secret: "DEMO-1234",
      full_name: "Sara Haddad",
    });
    expect(afterReset.warning).toBeUndefined();
    expect(afterReset.devices_30d).toBeUndefined();
  });

  it("creates batch personal codes with per-row failures and no code leakage", async () => {
    await loginCouncil();
    const result = await api.createAccessCodesBatch([
      { name: "Batch One", email: "batch-one@example.com" },
      { name: "Batch Two", email: "not-an-email" },
      { name: "Batch One", email: "BATCH-ONE@example.com" },
      { name: "Batch Three", email: "batch-three@example.com" },
    ]);

    expect(result.created).toHaveLength(2);
    expect(result.failed).toHaveLength(2);
    expect(result.failed[0]?.email).toBe("not-an-email");
    expect(result.created[0]?.max_students).toBe(1);
    expect(result.created[0]?.email).toBe("batch-one@example.com");

    const codes = await api.listAccessCodes();
    expect(JSON.stringify(codes)).not.toContain(result.created[0]?.code ?? "");
    expect(codes.filter((row) => row.bound_email?.startsWith("batch-"))).toHaveLength(2);

    const signedIn = await api.signIn({
      email: "batch-three@example.com",
      secret: result.created[1]?.code ?? "",
      full_name: "Batch Three",
    });
    expect(signedIn.role).toBe("student");
  });

  it("gives staff a view code without any terms gate", async () => {
    await loginCouncil();
    const docs = await api.listDocuments({ limit: 1 });
    const doc = docs[0];
    if (!doc) throw new Error("Seeded library unexpectedly empty");

    const first = await api.getDocumentAccess(doc.id);
    const second = await api.getDocumentAccess(doc.id);
    expect(first.watermark.viewCode).toMatch(
      /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/,
    );
    expect(second.watermark.viewCode).not.toBe(first.watermark.viewCode);
    expect(first.watermark.email).toBe("council@example.com");
  });
});
