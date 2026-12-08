import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Behavioural tests for the v5.11 reissue services (resend a student's
 * access code, regenerate a personal code, reset a council password)
 * exercised through the real service layer (`portalApi`) in mock mode.
 *
 * `portalApi` captures `USE_MOCK` from `import.meta.env` when the module
 * is first evaluated, so every test resets the module registry, stubs
 * `VITE_PORTAL_MOCK=1`, and only then dynamically imports the service.
 * Resetting modules per test also reseeds the mock store, so tests are
 * independent of execution order.
 */
type PortalApi = typeof import("@/services/portalApi");

const COUNCIL_INPUT = {
  email: "council@example.com",
  password: "council-demo-pass",
};

const OWNER_INPUT = {
  email: "owner@example.com",
  password: "owner-demo-pass",
};

const PERSONAL_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const RESET_PASSWORD_PATTERN = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$/;

describe("portal reissue services in mock mode (v5.11)", () => {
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

  const loginOwner = async (): Promise<void> => {
    await api.staffLogin(OWNER_INPUT.email, OWNER_INPUT.password);
  };

  it("resend replaces a personal code in place and the old code no longer signs in", async () => {
    await loginCouncil();
    const created = await api.createAccessCode({
      label: "Reissue Student",
      email: "reissue.student@example.com",
    });
    const oldCode = created.code;
    expect(oldCode).toMatch(PERSONAL_CODE_PATTERN);
    expect(created.max_students).toBe(1);

    const first = await api.signIn({
      email: "reissue.student@example.com",
      secret: oldCode,
      full_name: "Reissue Student",
    });
    expect(first.role).toBe("student");

    await api.logout();
    await loginCouncil();
    const students = await api.listStudents();
    const student = students.find(
      (row) => row.email === "reissue.student@example.com",
    );
    expect(student).toBeDefined();
    if (!student) {
      throw new Error("Reissue student missing from the mock store");
    }

    const resent = await api.resendStudentCode(student.user_id);
    expect(resent.id).toBe(created.id);
    expect(resent.code).not.toBe(oldCode);
    expect(resent.code).toMatch(PERSONAL_CODE_PATTERN);
    expect(resent.max_students).toBe(1);
    expect(resent.email).toBe("reissue.student@example.com");

    const listed = await api.listAccessCodes();
    expect(JSON.stringify(listed)).not.toContain(resent.code);
    expect(JSON.stringify(listed)).not.toContain(oldCode);
    const listedRow = listed.find((row) => row.id === created.id);
    expect(listedRow?.bound_email).toBe("reissue.student@example.com");
    expect(listedRow?.max_students).toBe(1);

    await api.logout();
    await expect(
      api.signIn({
        email: "reissue.student@example.com",
        secret: oldCode,
        full_name: "Reissue Student",
      }),
    ).rejects.toThrow("Invalid name, email or access code");

    const second = await api.signIn({
      email: "reissue.student@example.com",
      secret: resent.code,
      full_name: "Reissue Student",
    });
    expect(second.role).toBe("student");
  });

  it("resend moves a shared-code student to a personal code and leaves the group code untouched", async () => {
    await loginCouncil();
    const students = await api.listStudents();
    const sara = students.find((row) => row.email === "sara@example.com");
    expect(sara).toBeDefined();
    if (!sara) {
      throw new Error("Seeded student Sara missing from the mock store");
    }
    expect(sara.status).toBe("active");

    const demoBefore = (await api.listAccessCodes()).find(
      (row) => row.max_students === null,
    );
    expect(demoBefore).toBeDefined();
    if (!demoBefore) {
      throw new Error("Seeded group code missing from the mock store");
    }

    const resent = await api.resendStudentCode(sara.user_id);
    expect(resent.id).not.toBe(demoBefore.id);
    expect(resent.max_students).toBe(1);
    expect(resent.email).toBe("sara@example.com");
    expect(resent.code).toMatch(PERSONAL_CODE_PATTERN);

    const codesAfter = await api.listAccessCodes();
    const demoAfter = codesAfter.find((row) => row.id === demoBefore.id);
    expect(demoAfter).toBeDefined();
    expect(demoAfter?.max_students).toBeNull();
    const personal = codesAfter.find((row) => row.id === resent.id);
    expect(personal?.bound_email).toBe("sara@example.com");
    expect(personal?.max_students).toBe(1);
    expect(JSON.stringify(codesAfter)).not.toContain(resent.code);

    await api.logout();
    const saraAgain = await api.signIn({
      email: "sara@example.com",
      secret: resent.code,
      full_name: "Sara Haddad",
    });
    expect(saraAgain.role).toBe("student");

    await api.logout();
    await expect(
      api.signIn({
        email: "someone.else@example.com",
        secret: resent.code,
        full_name: "Someone Else",
      }),
    ).rejects.toThrow("Invalid name, email or access code");

    const groupWitness = await api.signIn({
      email: "group.witness@example.com",
      secret: "DEMO-1234",
      full_name: "Group Witness",
    });
    expect(groupWitness.role).toBe("student");
  });

  it("regenerate replaces an unredeemed personal code and only the new code signs in", async () => {
    await loginCouncil();
    const created = await api.createAccessCode({
      label: "Unredeemed Student",
      email: "unredeemed.student@example.com",
    });
    const oldCode = created.code;

    const regenerated = await api.regenerateAccessCode(created.id);
    expect(regenerated.id).toBe(created.id);
    expect(regenerated.code).not.toBe(oldCode);
    expect(regenerated.code).toMatch(PERSONAL_CODE_PATTERN);
    expect(regenerated.max_students).toBe(1);
    expect(regenerated.email).toBe("unredeemed.student@example.com");

    const listed = await api.listAccessCodes();
    expect(JSON.stringify(listed)).not.toContain(regenerated.code);
    expect(JSON.stringify(listed)).not.toContain(oldCode);

    await api.logout();
    await expect(
      api.signIn({
        email: "unredeemed.student@example.com",
        secret: oldCode,
        full_name: "Unredeemed Student",
      }),
    ).rejects.toThrow("Invalid name, email or access code");

    const signedIn = await api.signIn({
      email: "unredeemed.student@example.com",
      secret: regenerated.code,
      full_name: "Unredeemed Student",
    });
    expect(signedIn.role).toBe("student");
  });

  it("regenerate refuses group codes and the group code keeps working", async () => {
    await loginCouncil();
    const demo = (await api.listAccessCodes()).find(
      (row) => row.max_students === null,
    );
    expect(demo).toBeDefined();
    if (!demo) {
      throw new Error("Seeded group code missing from the mock store");
    }

    await expect(api.regenerateAccessCode(demo.id)).rejects.toThrow(
      "Group codes cannot be regenerated. Create a personal code instead.",
    );

    await api.logout();
    const signedIn = await api.signIn({
      email: "group.after.refusal@example.com",
      secret: "DEMO-1234",
      full_name: "Group After Refusal",
    });
    expect(signedIn.role).toBe("student");
  });

  it("owner reset-password returns a new 16-character password that replaces the old one", async () => {
    await loginOwner();
    const member = (await api.listCouncil()).find(
      (row) => row.email === "council@example.com",
    );
    expect(member).toBeDefined();
    if (!member) {
      throw new Error("Seeded council member missing from the mock store");
    }

    const reset = await api.resetCouncilPassword(member.user_id);
    expect(reset.email).toBe("council@example.com");
    expect(reset.password).toHaveLength(16);
    expect(reset.password).toMatch(RESET_PASSWORD_PATTERN);
    expect(reset.password).not.toBe(COUNCIL_INPUT.password);

    await api.logout();
    await expect(
      api.staffLogin(COUNCIL_INPUT.email, COUNCIL_INPUT.password),
    ).rejects.toThrow(/invalid/i);

    const signedIn = await api.staffLogin(reset.email, reset.password);
    expect(signedIn.role).toBe("council");
  });

  it("council caller is refused a password reset and the password is unchanged", async () => {
    await loginCouncil();
    const member = (await api.listCouncil()).find(
      (row) => row.email === "council@example.com",
    );
    expect(member).toBeDefined();
    if (!member) {
      throw new Error("Seeded council member missing from the mock store");
    }

    await expect(api.resetCouncilPassword(member.user_id)).rejects.toThrow(
      /permission/i,
    );

    await api.logout();
    const signedIn = await api.staffLogin(
      COUNCIL_INPUT.email,
      COUNCIL_INPUT.password,
    );
    expect(signedIn.role).toBe("council");
  });

  it("resend refuses a revoked student with the restore-first message", async () => {
    await loginCouncil();
    const revoked = (await api.listStudents()).find(
      (row) => row.status === "revoked",
    );
    expect(revoked).toBeDefined();
    if (!revoked) {
      throw new Error("Seeded revoked student missing from the mock store");
    }
    expect(revoked.email).toBe("youssef@example.com");

    await expect(api.resendStudentCode(revoked.user_id)).rejects.toThrow(
      "Restore this student first.",
    );
  });

  it("resend refuses an unknown student and refuses a student caller", async () => {
    await loginCouncil();
    await expect(
      api.resendStudentCode("00000000-0000-4000-8000-000000000000"),
    ).rejects.toThrow(/not found/i);

    await api.logout();
    await api.studentLogin({
      full_name: "Reissue Caller",
      email: "reissue.caller@example.com",
      access_code: "DEMO-1234",
    });
    const own = (await api.listStudents())[0];
    expect(own).toBeDefined();
    if (!own) {
      throw new Error("Student caller missing from the mock store");
    }
    await expect(api.resendStudentCode(own.user_id)).rejects.toThrow(
      /permission/i,
    );
  });
});
