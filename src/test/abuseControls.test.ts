import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * v4 abuse-control behaviour of the mock portal, exercised through the
 * real service layer (`portalApi`) with `VITE_PORTAL_MOCK=1`:
 * personal codes bound to emails and capped by `max_students`, batch
 * creation, the soft device allowance (warning at the 4th device in
 * 30 days) and device reset, terms acceptance in memory, and the
 * per-view code stamped into every `DocumentAccess`.
 */
type PortalApi = typeof import("@/services/portalApi");

const COUNCIL_EMAIL = "council@example.com";
const COUNCIL_PASSWORD = "council-demo-pass";
const SARA_USER_ID = "44444444-4444-4444-8444-000000000001";
const VIEW_CODE_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;
const PERSONAL_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

function setMockUserAgent(userAgent: string): void {
  try {
    Object.defineProperty(window.navigator, "userAgent", {
      value: userAgent,
      configurable: true,
    });
    if (window.navigator.userAgent === userAgent) {
      return;
    }
  } catch {
    // Fall through to replacing the navigator object itself.
  }
  Object.defineProperty(window, "navigator", {
    value: { userAgent },
    configurable: true,
  });
}

const UA_CHROME_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const UA_FIREFOX_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0";
const UA_SAFARI_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";
const UA_CHROME_ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
const UA_SAFARI_IPAD =
  "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15";

describe("v4 abuse controls (mock)", () => {
  let api!: PortalApi;
  const originalUserAgent = window.navigator.userAgent;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv("VITE_PORTAL_MOCK", "1");
    vi.stubEnv("VITE_SUPABASE_URL", "http://localhost:54321");
    vi.stubEnv("VITE_SUPABASE_ANON_KEY", "mock-anon-key-for-tests");
    window.localStorage.clear();
    api = await import("@/services/portalApi");
  });

  afterEach(() => {
    setMockUserAgent(originalUserAgent);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  const loginCouncil = async (): Promise<void> => {
    await api.staffLogin(COUNCIL_EMAIL, COUNCIL_PASSWORD);
  };

  describe("personal codes bound to emails and max_students", () => {
    it("defaults a code with an email to one student and returns the plain code once", async () => {
      await loginCouncil();

      const created = await api.createAccessCode({
        label: "Bound Student",
        email: "Bound@Example.COM",
      });

      expect(created.id).toBeTruthy();
      expect(created.label).toBe("Bound Student");
      expect(created.email).toBe("bound@example.com");
      expect(created.max_students).toBe(1);
      expect(created.code).toMatch(PERSONAL_CODE_PATTERN);
      expect(created.code).toHaveLength(14);
    });

    it("shows bound email, cap and usage in the list without ever exposing the plain code", async () => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "Listed Student",
        email: "listed@example.com",
      });

      const codes = await api.listAccessCodes();
      const listed = codes.find((row) => row.id === created.id);

      expect(listed).toBeDefined();
      expect(listed?.bound_email).toBe("listed@example.com");
      expect(listed?.max_students).toBe(1);
      expect(listed?.students_used).toBe(0);
      expect(listed?.active).toBe(true);
      expect(listed).not.toHaveProperty("code");
      expect(JSON.stringify(codes)).not.toContain(created.code);
    });

    it("lets the bound student sign in and sign in again with the same code", async () => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "Repeat Student",
        email: "repeat@example.com",
      });

      const first = await api.signIn({
        email: "repeat@example.com",
        secret: created.code,
        full_name: "Repeat Student",
      });
      expect(first.role).toBe("student");

      const again = await api.signIn({
        email: "repeat@example.com",
        secret: created.code,
        full_name: "Repeat Student",
      });
      expect(again.role).toBe("student");

      const codesAsStaff = await (async (): Promise<unknown> => {
        await api.logout();
        await loginCouncil();
        return api.listAccessCodes();
      })();
      const listed = (codesAsStaff as { id: string; students_used: number }[]).find(
        (row) => row.id === created.id,
      );
      expect(listed?.students_used).toBe(1);
    });

    it("rejects the same personal code for a different email with the generic message", async () => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "Owner Of Code",
        email: "owner-of-code@example.com",
      });

      await expect(
        api.signIn({
          email: "someone-else@example.com",
          secret: created.code,
          full_name: "Someone Else",
        }),
      ).rejects.toThrow("Invalid name, email or access code");
    });

    it("rejects a second student once a personal code is full", async () => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "First Holder",
        email: "first-holder@example.com",
      });
      await api.signIn({
        email: "first-holder@example.com",
        secret: created.code,
        full_name: "First Holder",
      });

      await loginCouncil();
      const secondCode = await api.createAccessCode({
        label: "Shared Seat Pair",
        max_students: 2,
      });
      expect(secondCode.max_students).toBe(2);
      expect(secondCode.email).toBeNull();

      await api.signIn({
        email: "seat-one@example.com",
        secret: secondCode.code,
        full_name: "Seat One",
      });
      await api.signIn({
        email: "seat-two@example.com",
        secret: secondCode.code,
        full_name: "Seat Two",
      });
      await expect(
        api.signIn({
          email: "seat-three@example.com",
          secret: secondCode.code,
          full_name: "Seat Three",
        }),
      ).rejects.toThrow("Invalid name, email or access code");
    });

    it("validates bound email, max_students and label on creation", async () => {
      await loginCouncil();

      await expect(
        api.createAccessCode({ label: "Bad Email", email: "not-an-email" }),
      ).rejects.toThrow(/valid email/i);
      await expect(
        api.createAccessCode({ label: "Zero Cap", max_students: 0 }),
      ).rejects.toThrow(/at least 1/i);
      await expect(
        api.createAccessCode({ label: "Fractional Cap", max_students: 1.5 }),
      ).rejects.toThrow(/at least 1/i);
      await expect(api.createAccessCode({ label: "   " })).rejects.toThrow(
        /label/i,
      );
      await expect(
        api.createAccessCode({ label: "Bad Expiry", expires_at: "not-a-date" }),
      ).rejects.toThrow(/expiry/i);
    });

    it("keeps the shared group code valid for many students", async () => {
      const one = await api.signIn({
        email: "group-a@example.com",
        secret: "DEMO-1234",
        full_name: "Group A",
      });
      const two = await api.signIn({
        email: "group-b@example.com",
        secret: "DEMO-1234",
        full_name: "Group B",
      });

      expect(one.role).toBe("student");
      expect(two.role).toBe("student");
      expect(one.warning).toBeUndefined();
      expect(two.warning).toBeUndefined();
    });
  });

  describe("batch creation", () => {
    it("creates one personal code per valid row and reports the rest per row", async () => {
      await loginCouncil();

      const result = await api.createAccessCodesBatch([
        { name: "Batch Alpha", email: "alpha@example.com" },
        { name: "Batch Beta", email: "beta@" },
        { name: "X", email: "short-name@example.com" },
        { name: "Batch Alpha", email: "ALPHA@example.com" },
        { name: "Batch Gamma", email: "gamma@example.com" },
      ]);

      expect(result.created).toHaveLength(2);
      expect(result.failed).toHaveLength(3);
      expect(result.created.map((entry) => entry.email)).toEqual([
        "alpha@example.com",
        "gamma@example.com",
      ]);
      expect(result.created.every((entry) => entry.max_students === 1)).toBe(true);
      expect(result.created.every((entry) => entry.label.length >= 2)).toBe(true);
      expect(result.failed[0]?.email).toBe("beta@");
      expect(result.failed[1]?.error).toMatch(/full name/i);
      expect(result.failed[2]?.error).toMatch(/already in the list/i);
    });

    it("rejects a duplicate of an already bound email without creating a second code", async () => {
      await loginCouncil();
      await api.createAccessCode({
        label: "Existing Holder",
        email: "existing-holder@example.com",
      });

      const result = await api.createAccessCodesBatch([
        { name: "Existing Holder", email: "existing-holder@example.com" },
      ]);

      expect(result.created).toHaveLength(0);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0]?.error).toMatch(/already exists/i);
      const bound = (await api.listAccessCodes()).filter(
        (row) => row.bound_email === "existing-holder@example.com",
      );
      expect(bound).toHaveLength(1);
    });

    it("never leaks plain batch codes into the list or the activity log", async () => {
      await loginCouncil();
      const result = await api.createAccessCodesBatch([
        { name: "Quiet One", email: "quiet-one@example.com" },
        { name: "Quiet Two", email: "quiet-two@example.com" },
      ]);
      const plainCodes = result.created.map((entry) => entry.code);
      expect(plainCodes).toHaveLength(2);

      const codesJson = JSON.stringify(await api.listAccessCodes());
      for (const plain of plainCodes) {
        expect(codesJson).not.toContain(plain);
      }

      const events = await api.listActivity({ event: "staff_action", limit: 50 });
      const batchEvent = events.find(
        (event) => event.detail["action"] === "create_access_codes_batch",
      );
      expect(batchEvent).toBeDefined();
      expect(batchEvent?.detail["count"]).toBe(2);
      const eventsJson = JSON.stringify(events);
      for (const plain of plainCodes) {
        expect(eventsJson).not.toContain(plain);
      }
      expect(eventsJson).not.toContain("quiet-one@example.com");
    });

    it("rejects more than 300 rows and an invalid expiry before creating anything", async () => {
      await loginCouncil();
      const many = Array.from({ length: 301 }, (_, index) => ({
        name: `Student ${index}`,
        email: `student-${index}@example.com`,
      }));

      await expect(api.createAccessCodesBatch(many)).rejects.toThrow(/300/);
      await expect(
        api.createAccessCodesBatch(
          [{ name: "Expiry Student", email: "expiry-student@example.com" }],
          "not-a-date",
        ),
      ).rejects.toThrow(/expiry/i);
      const bound = (await api.listAccessCodes()).filter(
        (row) => row.bound_email !== null,
      );
      expect(bound).toHaveLength(0);
    });

    it("produces codes that actually sign their students in (each under its own name)", async () => {
      await loginCouncil();
      const result = await api.createAccessCodesBatch([
        { name: "Usable One", email: "usable-one@example.com" },
        { name: "Usable Two", email: "usable-two@example.com" },
      ]);
      const first = result.created[0];
      const second = result.created[1];
      if (!first || !second) throw new Error("Batch creation unexpectedly failed");

      const signedOne = await api.signIn({
        email: "usable-one@example.com",
        secret: first.code,
        full_name: "Usable One",
      });
      expect(signedOne.role).toBe("student");

      await expect(
        api.signIn({
          email: "usable-one@example.com",
          secret: second.code,
          full_name: "Usable One",
        }),
      ).rejects.toThrow("Invalid name, email or access code");

      const signedTwo = await api.signIn({
        email: "usable-two@example.com",
        secret: second.code,
        full_name: "Usable Two",
      });
      expect(signedTwo.role).toBe("student");
    });
  });

  describe("device allowance warning and reset", () => {
    it("warns at the 4th distinct device in 30 days, not before", async () => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "Device Tester",
        email: "device-tester@example.com",
      });
      const signInAs = async (userAgent: string) => {
        setMockUserAgent(userAgent);
        return api.signIn({
          email: "device-tester@example.com",
          secret: created.code,
          full_name: "Device Tester",
        });
      };

      const first = await signInAs(UA_CHROME_WINDOWS);
      expect(first.role).toBe("student");
      expect(first.warning).toBeUndefined();
      expect(first.devices_30d).toBeUndefined();

      const second = await signInAs(UA_FIREFOX_WINDOWS);
      expect(second.warning).toBeUndefined();

      const third = await signInAs(UA_SAFARI_MAC);
      expect(third.warning).toBeUndefined();
      expect(third.devices_30d).toBeUndefined();

      const fourth = await signInAs(UA_CHROME_ANDROID);
      expect(fourth.warning).toBe("device_limit");
      expect(fourth.devices_30d).toBe(4);

      const fifth = await signInAs(UA_SAFARI_IPAD);
      expect(fifth.warning).toBe("device_limit");
      expect(fifth.devices_30d).toBe(5);
    });

    it("returns no device warning for staff sign-ins", async () => {
      const result = await api.signIn({
        email: COUNCIL_EMAIL,
        secret: COUNCIL_PASSWORD,
      });
      expect(result.role).toBe("council");
      expect(result.warning).toBeUndefined();
      expect(result.devices_30d).toBeUndefined();
    });

    it("resets a seeded student's devices: count returned, list emptied, warning cleared", async () => {
      await loginCouncil();

      const before = await api.listUserDevices(SARA_USER_ID);
      expect(before.length).toBeGreaterThanOrEqual(4);

      const deleted = await api.resetUserDevices(SARA_USER_ID);
      expect(deleted).toBe(before.length);
      expect(deleted).toBeGreaterThanOrEqual(4);
      expect(await api.listUserDevices(SARA_USER_ID)).toEqual([]);

      await api.logout();
      const afterReset = await api.signIn({
        email: "sara@example.com",
        secret: "DEMO-1234",
        full_name: "Sara Haddad",
      });
      expect(afterReset.role).toBe("student");
      expect(afterReset.warning).toBeUndefined();

      const devicesAfter = await (async (): Promise<
        { device_id: string }[]
      > => {
        await api.logout();
        await loginCouncil();
        return api.listUserDevices(SARA_USER_ID);
      })();
      expect(devicesAfter.length).toBeGreaterThanOrEqual(1);
    });

    it("records a device_limit violation when the warning fires", async () => {
      const warned = await api.signIn({
        email: "sara@example.com",
        secret: "DEMO-1234",
        full_name: "Sara Haddad",
      });
      expect(warned.warning).toBe("device_limit");

      await api.logout();
      await loginCouncil();
      const violations = await api.listActivity({
        user_id: SARA_USER_ID,
        event: "violation",
        limit: 50,
      });
      const deviceViolations = violations.filter(
        (event) => event.detail["kind"] === "device_limit",
      );
      expect(deviceViolations.length).toBeGreaterThanOrEqual(1);
      expect(typeof deviceViolations[0]?.detail["devices"]).toBe("number");
    });

    it("forbids students from resetting devices and rejects unknown users", async () => {
      await api.signIn({
        email: "outer@example.com",
        secret: "DEMO-1234",
        full_name: "Outer Student",
      });

      await expect(api.resetUserDevices(SARA_USER_ID)).rejects.toThrow(
        /permission/i,
      );

      await loginCouncil();
      await expect(
        api.resetUserDevices("00000000-0000-4000-8000-000000000000"),
      ).rejects.toThrow(/not found/i);
    });
  });

  describe("terms acceptance in memory", () => {
    const createPersonalStudent = async (): Promise<string> => {
      await loginCouncil();
      const created = await api.createAccessCode({
        label: "Terms Tester",
        email: "terms-tester@example.com",
      });
      await api.signIn({
        email: "terms-tester@example.com",
        secret: created.code,
        full_name: "Terms Tester",
      });
      return created.code;
    };

    it("starts unaccepted, blocks document access, then accepts exactly once", async () => {
      await createPersonalStudent();

      const before = await api.getTermsStatus();
      expect(before.version).toBe("v1");
      expect(before.accepted).toBe(false);

      const docs = await api.listDocuments({ limit: 1 });
      const doc = docs[0];
      if (!doc) throw new Error("Seeded library unexpectedly empty");

      let caught: unknown = null;
      try {
        await api.getDocumentAccess(doc.id);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(api.isTermsRequiredError(caught)).toBe(true);
      expect(api.isTermsRequiredError(new Error("something else"))).toBe(false);

      await expect(api.acceptTerms("v0")).rejects.toThrow(/no longer current/i);
      expect((await api.getTermsStatus()).accepted).toBe(false);

      await api.acceptTerms("v1");
      expect((await api.getTermsStatus()).accepted).toBe(true);

      // Accepting again is harmless and stays accepted.
      await api.acceptTerms("v1");
      expect((await api.getTermsStatus()).accepted).toBe(true);

      const access = await api.getDocumentAccess(doc.id);
      expect(access.watermark.viewCode).toMatch(VIEW_CODE_PATTERN);
    });

    it("does not let staff accept terms and reports staff as not accepted", async () => {
      await loginCouncil();

      const status = await api.getTermsStatus();
      expect(status.version).toBe("v1");
      expect(status.accepted).toBe(false);
      await expect(api.acceptTerms("v1")).rejects.toThrow(/permission/i);
    });

    it("keeps staff exempt from the terms gate when opening documents", async () => {
      await loginCouncil();
      const docs = await api.listDocuments({ limit: 1 });
      const doc = docs[0];
      if (!doc) throw new Error("Seeded library unexpectedly empty");

      const access = await api.getDocumentAccess(doc.id);
      expect(access.data.byteLength).toBeGreaterThan(0);
      expect(access.watermark.email).toBe(COUNCIL_EMAIL);
      expect(access.watermark.viewCode).toMatch(VIEW_CODE_PATTERN);
    });
  });

  describe("per-view codes in DocumentAccess", () => {
    it("stamps a fresh 8-character view code on every open, unique per view", async () => {
      await loginCouncil();
      const docs = await api.listDocuments({ limit: 1 });
      const doc = docs[0];
      if (!doc) throw new Error("Seeded library unexpectedly empty");

      const first = await api.getDocumentAccess(doc.id);
      const second = await api.getDocumentAccess(doc.id);
      const otherDocs = await api.listDocuments({ limit: 2 });
      const other = otherDocs[1];
      if (!other) throw new Error("Seeded library unexpectedly empty");
      const third = await api.getDocumentAccess(other.id);

      expect(first.watermark.viewCode).toMatch(VIEW_CODE_PATTERN);
      expect(second.watermark.viewCode).toMatch(VIEW_CODE_PATTERN);
      expect(third.watermark.viewCode).toMatch(VIEW_CODE_PATTERN);
      expect(first.watermark.viewCode).toHaveLength(8);
      expect(second.watermark.viewCode).not.toBe(first.watermark.viewCode);
      expect(third.watermark.viewCode).not.toBe(first.watermark.viewCode);
      expect(third.watermark.viewCode).not.toBe(second.watermark.viewCode);
      expect(first.watermark.name).toBe("Student Council");
      expect(first.title).toBe(doc.title);
      expect(first.kind).toBe(doc.kind);
    });

    it("returns real PDF bytes alongside the view code", async () => {
      await loginCouncil();
      const docs = await api.listDocuments({ limit: 1 });
      const doc = docs[0];
      if (!doc) throw new Error("Seeded library unexpectedly empty");

      const access = await api.getDocumentAccess(doc.id);
      expect(access.data).toBeInstanceOf(ArrayBuffer);
      expect(access.data.byteLength).toBeGreaterThan(0);
      const header = new TextDecoder().decode(
        new Uint8Array(access.data.slice(0, 4)),
      );
      expect(header).toBe("%PDF");
      expect(access.watermark.viewCode).toBeTruthy();
    });
  });

  describe("sign-in result shape", () => {
    it("studentLogin and staffLogin resolve to the sign-in result", async () => {
      await expect(
        api.studentLogin({
          full_name: "Compat Student",
          email: "compat@example.com",
          access_code: "DEMO-1234",
        }),
      ).resolves.toMatchObject({ role: "student" });

      await api.logout();
      await expect(
        api.staffLogin(COUNCIL_EMAIL, COUNCIL_PASSWORD),
      ).resolves.toMatchObject({ role: "council" });
    });

    it("ignores a turnstile token in mock mode without changing the outcome", async () => {
      const result = await api.signIn({
        email: "turnstile-case@example.com",
        secret: "DEMO-1234",
        full_name: "Turnstile Case",
        turnstile_token: "mock-token-that-is-not-verified",
      });
      expect(result.role).toBe("student");

      await expect(
        api.signIn({
          email: "turnstile-case@example.com",
          secret: "DEMO-9999",
          full_name: "Turnstile Case",
          turnstile_token: "mock-token-that-is-not-verified",
        }),
      ).rejects.toThrow("Invalid name, email or access code");
    });
  });
});
