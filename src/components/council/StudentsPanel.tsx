import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Activity, Ban, Loader2, RotateCcw, Search } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ResendStudentCodeButton } from "./AccessIssueButtons";
import {
  listStudents,
  setStudentStatus,
} from "@/services/portalApi";
import type { StudentRow } from "@/types/portal";

const INITIAL_VISIBLE_STUDENTS = 50;

const searchInputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background ps-10 pe-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function safeDisplayText(value: string): string {
  const cleaned = value
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 500).join("");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const message = safeDisplayText(error.message);
    if (message) {
      return message;
    }
  }
  return "Something went wrong. Please try again.";
}

function formatDateTime(iso: string | null): string {
  if (!iso) {
    return "Never";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function statusBadge(status: StudentRow["status"]) {
  if (status === "active") {
    return (
      <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-full border border-secondary/40 bg-secondary/10 px-2 py-1 text-xs font-medium text-foreground">
        <span
          aria-hidden="true"
          className="h-2 w-2 rounded-full bg-secondary"
        />
        Active
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-full border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs font-medium text-foreground">
      <span
        aria-hidden="true"
        className="h-2 w-2 rounded-full bg-destructive"
      />
      Revoked
    </span>
  );
}

export interface StudentsPanelProps {
  onOpenStudent?: (userId: string, name: string, email: string) => void;
}

export default function StudentsPanel({ onOpenStudent }: StudentsPanelProps) {
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hasLoadedStudents, setHasLoadedStudents] = useState(false);
  const [search, setSearch] = useState("");
  const [visibleStudentCount, setVisibleStudentCount] = useState(
    INITIAL_VISIBLE_STUDENTS
  );
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [studentToRevoke, setStudentToRevoke] = useState<StudentRow | null>(
    null
  );
  const loadRequestRef = useRef(0);

  const loadStudents = useCallback(async () => {
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await listStudents();
      if (loadRequestRef.current !== requestId) {
        return;
      }
      setStudents(data);
      setHasLoadedStudents(true);
    } catch (error) {
      if (loadRequestRef.current !== requestId) {
        return;
      }
      setLoadError(errorMessage(error));
    } finally {
      if (loadRequestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadStudents();
  }, [loadStudents]);

  useEffect(() => {
    setVisibleStudentCount(INITIAL_VISIBLE_STUDENTS);
  }, [search]);

  const activeCount = students.filter(
    (student) => student.status === "active"
  ).length;

  const filteredStudents = useMemo(() => {
    const query = safeDisplayText(search).toLowerCase();
    if (!query) {
      return students;
    }
    return students.filter(
      (student) =>
        student.full_name.toLowerCase().includes(query) ||
        student.email.toLowerCase().includes(query)
    );
  }, [students, search]);

  const visibleStudents = filteredStudents.slice(0, visibleStudentCount);
  const remainingStudents = filteredStudents.length - visibleStudents.length;

  async function applyStatus(
    student: StudentRow,
    status: StudentRow["status"]
  ) {
    await setStudentStatus(student.user_id, status);
    setStudents((previous) =>
      previous.map((entry) =>
        entry.user_id === student.user_id ? { ...entry, status } : entry
      )
    );
  }

  async function handleRestore(student: StudentRow) {
    if (busyUserId !== null) {
      return;
    }
    setBusyUserId(student.user_id);
    try {
      await applyStatus(student, "active");
      toast.success(
        `Access restored for ${safeDisplayText(student.full_name)}.`
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleRevokeConfirmed() {
    if (!studentToRevoke || busyUserId !== null) {
      return;
    }
    const student = studentToRevoke;
    setBusyUserId(student.user_id);
    try {
      await applyStatus(student, "revoked");
      toast.success(
        `Access revoked for ${safeDisplayText(student.full_name)}.`
      );
      setStudentToRevoke(null);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusyUserId(null);
    }
  }

  return (
    <div className="w-full max-w-full min-w-0">
      <section
        aria-labelledby="council-students-heading"
        className="w-full max-w-full min-w-0"
      >
        <h2 id="council-students-heading" className="text-xl font-semibold">
          Students
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Revoking a student immediately blocks their sign-in. You can
          restore access at any time.
        </p>

        <div className="mt-4 grid max-w-md grid-cols-2 gap-3">
          <div className="min-w-0 rounded-xl border border-border bg-card p-4">
            <p className="text-2xl font-medium tabular-nums">
              {hasLoadedStudents ? activeCount : "—"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              Active students
            </p>
          </div>
          <div className="min-w-0 rounded-xl border border-border bg-card p-4">
            <p className="text-2xl font-medium tabular-nums">
              {hasLoadedStudents ? students.length : "—"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              Total students
            </p>
          </div>
        </div>

        <div className="mt-5 w-full max-w-md min-w-0">
          <label
            htmlFor="council-student-search"
            className="mb-2 block text-sm font-medium text-foreground"
          >
            Search students
          </label>
          <div className="relative min-w-0">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <input
              id="council-student-search"
              name="search"
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Name or email"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              maxLength={254}
              className={searchInputClassName}
            />
          </div>
          <p aria-live="polite" className="sr-only">
            {loading
              ? "Loading students"
              : `${filteredStudents.length} ${
                  filteredStudents.length === 1 ? "student" : "students"
                } shown`}
          </p>
        </div>

        {loadError && students.length > 0 && (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
          >
            <p>{loadError}</p>
          </div>
        )}

        {loading ? (
          <div
            aria-busy="true"
            aria-label="Loading students"
            className="mt-4 space-y-3"
          >
            <span role="status" className="sr-only">
              Loading students…
            </span>
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-20 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : loadError && students.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-sm"
          >
            <p className="font-medium">We couldn’t load students</p>
            <p className="mt-1 text-muted-foreground">{loadError}</p>
            <Button
              type="button"
              className="mt-3 h-11 min-h-11 w-full px-4 sm:w-auto"
              disabled={loading}
              onClick={() => void loadStudents()}
            >
              Try again
            </Button>
          </div>
        ) : filteredStudents.length === 0 ? (
          <div className="mt-4 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No students found</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {search.trim()
                ? "No students match your search."
                : "Students will appear here after their first sign-in."}
            </p>
            {search.trim() && (
              <Button
                type="button"
                variant="outline"
                className="mt-4 h-11 min-h-11 w-full px-4 sm:w-auto"
                onClick={() => setSearch("")}
              >
                Clear search
              </Button>
            )}
          </div>
        ) : (
          <>
            <div className="mt-4 w-full max-w-full min-w-0 space-y-3 md:hidden">
              {visibleStudents.map((student) => {
                const busy = busyUserId === student.user_id;
                const displayName = safeDisplayText(student.full_name);
                const displayEmail = safeDisplayText(student.email);
                return (
                  <article
                    key={student.user_id}
                    className="min-w-0 rounded-xl border border-border bg-card p-4"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <h3 className="min-w-0 max-w-full">
                        <button
                          type="button"
                          dir="auto"
                          onClick={() =>
                            onOpenStudent?.(
                              student.user_id,
                              displayName,
                              displayEmail
                            )
                          }
                          aria-label={`View activity for ${displayName}`}
                          className="-ms-1 inline-flex min-h-11 min-w-11 max-w-full touch-manipulation items-center rounded-lg px-1 py-1 text-start font-medium break-words [overflow-wrap:anywhere] transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {displayName}
                        </button>
                      </h3>
                      <span className="shrink-0 pt-2">
                        {statusBadge(student.status)}
                      </span>
                    </div>
                    <p
                      dir="auto"
                      className="mt-1 min-w-0 break-all text-sm text-muted-foreground"
                      title={displayEmail}
                    >
                      {displayEmail}
                    </p>
                    <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Last login
                        </dt>
                        <dd className="mt-1 break-words [overflow-wrap:anywhere]">
                          {formatDateTime(student.last_login_at)}
                        </dd>
                      </div>
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Logins
                        </dt>
                        <dd className="mt-1">{student.login_count}</dd>
                      </div>
                    </dl>
                    <div className="mt-4 flex flex-col gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 min-h-11 w-full touch-manipulation px-3"
                        aria-label={`View activity for ${displayName}`}
                        onClick={() =>
                          onOpenStudent?.(
                            student.user_id,
                            displayName,
                            displayEmail
                          )
                        }
                      >
                        <Activity aria-hidden="true" />
                        Activity
                      </Button>
                      <ResendStudentCodeButton
                        userId={student.user_id}
                        name={displayName}
                        email={displayEmail}
                        disabled={student.status === "revoked"}
                      />
                      {student.status === "active" ? (
                        <Button
                          type="button"
                          variant="destructive"
                          className="h-11 min-h-11 w-full touch-manipulation px-3"
                          disabled={busyUserId !== null}
                          aria-label={`Revoke access for ${displayName}`}
                          onClick={() => setStudentToRevoke(student)}
                        >
                          {busy ? (
                            <Loader2
                              className="motion-safe:animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <Ban aria-hidden="true" />
                          )}
                          Revoke
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="secondary"
                          className="h-11 min-h-11 w-full touch-manipulation px-3"
                          disabled={busyUserId !== null}
                          aria-label={`Restore access for ${displayName}`}
                          onClick={() => void handleRestore(student)}
                        >
                          {busy ? (
                            <Loader2
                              className="motion-safe:animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <RotateCcw aria-hidden="true" />
                          )}
                          Restore
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>

            <div className="mt-4 hidden w-full max-w-full min-w-0 overflow-x-auto rounded-xl border border-border bg-card md:block">
              <table className="w-full min-w-[840px] text-left text-sm">
                <caption className="sr-only">Registered students</caption>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th scope="col" className="px-4 py-3 font-medium">
                      Name
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Email
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Status
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Last login
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Logins
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {visibleStudents.map((student) => {
                    const busy = busyUserId === student.user_id;
                    const displayName = safeDisplayText(student.full_name);
                    const displayEmail = safeDisplayText(student.email);
                    return (
                      <tr key={student.user_id} className="hover:bg-muted/50">
                        <td className="px-4 py-3 font-medium">
                          <button
                            type="button"
                            dir="auto"
                            onClick={() =>
                              onOpenStudent?.(
                                student.user_id,
                                displayName,
                                displayEmail
                              )
                            }
                            aria-label={`View activity for ${displayName}`}
                            className="-ms-1 inline-flex min-h-11 min-w-11 max-w-full touch-manipulation items-center rounded-lg px-1 py-1 text-start break-words [overflow-wrap:anywhere] transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                          >
                            {displayName}
                          </button>
                        </td>
                        <td className="max-w-[240px] px-4 py-3">
                          <span
                            dir="auto"
                            className="block truncate"
                            title={displayEmail}
                          >
                            {displayEmail}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          {statusBadge(student.status)}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {formatDateTime(student.last_login_at)}
                        </td>
                        <td className="px-4 py-3">{student.login_count}</td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              className="h-11 min-h-11 whitespace-nowrap touch-manipulation px-3"
                              aria-label={`View activity for ${displayName}`}
                              onClick={() =>
                                onOpenStudent?.(
                                  student.user_id,
                                  displayName,
                                  displayEmail
                                )
                              }
                            >
                              <Activity aria-hidden="true" />
                              Activity
                            </Button>
                            <ResendStudentCodeButton
                              userId={student.user_id}
                              name={displayName}
                              email={displayEmail}
                              disabled={student.status === "revoked"}
                            />
                            {student.status === "active" ? (
                              <Button
                                type="button"
                                variant="destructive"
                                className="h-11 min-h-11 whitespace-nowrap touch-manipulation px-3"
                                disabled={busyUserId !== null}
                                aria-label={`Revoke access for ${displayName}`}
                                onClick={() => setStudentToRevoke(student)}
                              >
                                {busy ? (
                                  <Loader2
                                    className="motion-safe:animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Ban aria-hidden="true" />
                                )}
                                Revoke
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="secondary"
                                className="h-11 min-h-11 whitespace-nowrap touch-manipulation px-3"
                                disabled={busyUserId !== null}
                                aria-label={`Restore access for ${displayName}`}
                                onClick={() => void handleRestore(student)}
                              >
                                {busy ? (
                                  <Loader2
                                    className="motion-safe:animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <RotateCcw aria-hidden="true" />
                                )}
                                Restore
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {remainingStudents > 0 && (
              <div className="mt-4 flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 min-h-11 w-full touch-manipulation px-4 sm:w-auto"
                  aria-label={`Show more students, ${remainingStudents} remaining`}
                  onClick={() =>
                    setVisibleStudentCount(
                      (previous) => previous + INITIAL_VISIBLE_STUDENTS
                    )
                  }
                >
                  Show more students
                </Button>
                <p role="status" className="text-sm text-muted-foreground">
                  Showing {visibleStudents.length} of{" "}
                  {filteredStudents.length} students.
                </p>
              </div>
            )}
          </>
        )}
      </section>

      <AlertDialog
        open={studentToRevoke !== null}
        onOpenChange={(open) => {
          if (!open && busyUserId === null) {
            setStudentToRevoke(null);
          }
        }}
      >
        <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-lg">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke student access?</AlertDialogTitle>
            <AlertDialogDescription>
              {studentToRevoke ? (
                <span
                  dir="auto"
                  className="break-words [overflow-wrap:anywhere]"
                >
                  {`${safeDisplayText(studentToRevoke.full_name)} (${safeDisplayText(studentToRevoke.email)}) will no longer be able to sign in or view documents. You can restore access later.`}
                </span>
              ) : (
                "This student will no longer be able to sign in."
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <AlertDialogCancel
              disabled={busyUserId !== null}
              className="min-h-11 w-full sm:w-auto"
            >
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busyUserId !== null}
              className="min-h-11 w-full sm:w-auto"
              onClick={(event) => {
                event.preventDefault();
                void handleRevokeConfirmed();
              }}
            >
              {busyUserId !== null && (
                <Loader2
                  className="motion-safe:animate-spin"
                  aria-hidden="true"
                />
              )}
              {busyUserId !== null ? "Revoking…" : "Revoke access"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
