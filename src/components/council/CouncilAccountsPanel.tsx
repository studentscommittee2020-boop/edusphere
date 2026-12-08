import { useCallback, useEffect, useRef, useState } from "react";
import {
  Eye,
  EyeOff,
  Loader2,
  Shield,
  Trash2,
  UserPlus,
} from "lucide-react";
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
import { ResetCouncilPasswordButton } from "./AccessIssueButtons";
import { useAuth } from "@/contexts/AuthContext";
import {
  createCouncil,
  listCouncil,
  removeCouncil,
} from "@/services/portalApi";
import type { CouncilMember } from "@/types/portal";
import { cn } from "@/lib/utils";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const inputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-base leading-6 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const passwordInputClassName =
  "h-11 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background pl-3 pr-12 text-base leading-6 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

const labelClassName = "mb-2 block text-sm font-medium text-foreground";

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

function formatDateOnly(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
    date
  );
}

function passwordStrength(password: string): { score: number; label: string } {
  let score = 0;
  if (password.length >= 12) {
    score += 1;
  }
  if (password.length >= 16) {
    score += 1;
  }
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) {
    score += 1;
  }
  if (/\d/.test(password) && /[^A-Za-z0-9]/.test(password)) {
    score += 1;
  }
  const labels = ["Very weak", "Weak", "Fair", "Strong", "Very strong"];
  return { score, label: labels[score] ?? "Very weak" };
}

export default function CouncilAccountsPanel() {
  const { isOwner, user } = useAuth();

  const [members, setMembers] = useState<CouncilMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [memberToRemove, setMemberToRemove] = useState<CouncilMember | null>(
    null
  );
  const [removing, setRemoving] = useState(false);
  const loadRequestRef = useRef(0);

  // Contract v3.9: the list is readable by council too (read-only). A council
  // member must NEVER see create/remove controls: the create form, remove
  // buttons and the confirmation dialog render only for isOwner, and the
  // handlers below also bail out unless isOwner. The server enforces the same.
  const loadMembers = useCallback(async () => {
    const requestId = loadRequestRef.current + 1;
    loadRequestRef.current = requestId;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await listCouncil();
      if (loadRequestRef.current !== requestId) {
        return;
      }
      setMembers(data);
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
    void loadMembers();
  }, [loadMembers]);

  useEffect(() => {
    if (!isOwner) {
      setPassword("");
      setShowPassword(false);
    }
  }, [isOwner]);

  const strength = passwordStrength(password);
  const strengthPercent = (strength.score / 4) * 100;

  async function handleCreate() {
    if (!isOwner || creating) {
      return;
    }
    setFormError(null);

    const trimmedEmail = email.trim().toLowerCase();
    if (
      trimmedEmail.length > 254 ||
      /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u206F]/.test(
        trimmedEmail,
      ) ||
      !EMAIL_RE.test(trimmedEmail)
    ) {
      setFormError("Enter a valid email address.");
      return;
    }
    if (password.length < 12) {
      setFormError("Password must be at least 12 characters.");
      return;
    }

    setCreating(true);
    try {
      await createCouncil({ email: trimmedEmail, password });
      toast.success(
        `Council account created for ${safeDisplayText(trimmedEmail)}.`,
      );
      setEmail("");
      setPassword("");
      setShowPassword(false);
      void loadMembers();
    } catch (error) {
      const message = errorMessage(error);
      setFormError(message);
      toast.error(message);
    } finally {
      setCreating(false);
    }
  }

  async function handleRemoveConfirmed() {
    if (!isOwner || !memberToRemove || removing) {
      return;
    }
    const member = memberToRemove;
    setRemoving(true);
    try {
      await removeCouncil(member.user_id);
      toast.success(
        `Removed council account ${safeDisplayText(member.email)}.`,
      );
      setMemberToRemove(null);
      void loadMembers();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-8">
      {!isOwner ? (
        <div
          role="note"
          className="min-w-0 max-w-full rounded-xl border border-border bg-card p-4 text-base leading-6 sm:p-6"
        >
          <div className="flex min-w-0 items-start gap-3">
            <Shield
              className="mt-1 h-5 w-5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="font-semibold text-foreground">
                You can view council accounts
              </p>
              <p className="mt-1 break-words text-muted-foreground">
                Only the hidden owner account can create or remove council
                accounts, so this list is read-only for you.
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {isOwner ? (
        <section
          aria-labelledby="council-accounts-create-heading"
          className="min-w-0 max-w-full rounded-xl border border-border bg-card p-4 sm:p-6"
        >
          <h2
            id="council-accounts-create-heading"
            className="text-xl font-semibold"
          >
            Create a council account
          </h2>
          <p className="mt-1 break-words text-base leading-6 text-muted-foreground">
            The new council member signs in with this email and password on the
            council login. Share the password securely, offline.
          </p>

          <form
            className="mt-5 min-w-0"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreate();
            }}
          >
            <fieldset disabled={creating} className="min-w-0">
              <legend className="sr-only">Create a council account</legend>
              <div className="min-w-0 space-y-4">
                <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="min-w-0">
                    <label
                      htmlFor="council-account-email"
                      className={labelClassName}
                    >
                      Email
                    </label>
                    <input
                      id="council-account-email"
                      name="email"
                      type="email"
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="council@example.com"
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      inputMode="email"
                      className={inputClassName}
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor="council-account-password"
                      className={labelClassName}
                    >
                      Password
                    </label>
                    <div className="relative min-w-0">
                      <input
                        id="council-account-password"
                        name="password"
                        type={showPassword ? "text" : "password"}
                        value={password}
                        onChange={(event) => setPassword(event.target.value)}
                        placeholder="At least 12 characters"
                        autoComplete="new-password"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        aria-describedby="council-account-password-hint"
                        className={passwordInputClassName}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="absolute right-1 top-1/2 h-11 min-h-11 w-11 min-w-11 -translate-y-1/2"
                        aria-label={showPassword ? "Hide password" : "Show password"}
                        aria-pressed={showPassword}
                        onClick={() => setShowPassword((previous) => !previous)}
                      >
                        {showPassword ? (
                          <EyeOff aria-hidden="true" />
                        ) : (
                          <Eye aria-hidden="true" />
                        )}
                      </Button>
                    </div>
                  </div>
                </div>

                <p
                  id="council-account-password-hint"
                  className="break-words text-base leading-6 text-muted-foreground"
                >
                  At least 12 characters. Longer passwords with a mix of upper
                  and lower case letters, a number, and a symbol are stronger.
                </p>
                {password.length > 0 && (
                  <div className="min-w-0 space-y-2">
                    <div
                      role="meter"
                      aria-label="Password strength"
                      aria-valuemin={0}
                      aria-valuemax={4}
                      aria-valuenow={strength.score}
                      className="h-2.5 overflow-hidden rounded-full bg-muted"
                    >
                      <div
                        className={cn(
                          "h-full",
                          strength.score <= 1
                            ? "bg-destructive"
                            : strength.score === 2
                              ? "bg-primary"
                              : "bg-secondary"
                        )}
                        style={{ width: `${strengthPercent}%` }}
                      />
                    </div>
                    <p aria-live="polite" className="break-words text-base leading-6">
                      <span className="font-medium">
                        Strength: {strength.label}
                      </span>
                      {password.length < 12 && (
                        <span className="text-muted-foreground">
                          {" "}
                          — add {12 - password.length} more{" "}
                          {12 - password.length === 1
                            ? "character"
                            : "characters"}
                          .
                        </span>
                      )}
                    </p>
                  </div>
                )}

                {formError && (
                  <p
                    role="alert"
                    aria-live="polite"
                    className="break-words text-base leading-6 text-destructive"
                  >
                    {formError}
                  </p>
                )}

                <Button
                  type="submit"
                  disabled={creating}
                  className="h-11 min-h-11 w-full px-4 text-base leading-6 sm:w-auto"
                >
                  {creating ? (
                    <Loader2
                      className="motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <UserPlus aria-hidden="true" />
                  )}
                  {creating ? "Creating…" : "Create council account"}
                </Button>
              </div>
            </fieldset>
          </form>
        </section>
      ) : null}

      <section
        aria-labelledby="council-accounts-list-heading"
        className="min-w-0 max-w-full"
      >
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
          <div className="min-w-0">
            <h2
              id="council-accounts-list-heading"
              className="text-xl font-semibold"
            >
              Council accounts
            </h2>
            {!loading && (
              <p className="mt-1 text-base leading-6 text-muted-foreground">
                {members.length}{" "}
                {members.length === 1 ? "account" : "accounts"}
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={loading}
            className="h-11 min-h-11 w-full px-4 text-base leading-6 sm:w-auto"
            onClick={() => void loadMembers()}
          >
            {loading && (
              <Loader2
                className="motion-safe:animate-spin"
                aria-hidden="true"
              />
            )}
            Refresh
          </Button>
        </div>

        {loadError && members.length > 0 && (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 break-words rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-base leading-6"
          >
            <p>{loadError}</p>
          </div>
        )}

        {loading ? (
          <div
            aria-busy="true"
            aria-label="Loading council accounts"
            className="mt-4 min-w-0 space-y-3"
          >
            <span role="status" className="sr-only">
              Loading council accounts…
            </span>
            {[0, 1].map((index) => (
              <div
                key={index}
                className="h-20 animate-pulse rounded-xl border border-border bg-card motion-reduce:animate-none"
              />
            ))}
          </div>
        ) : loadError && members.length === 0 ? (
          <div
            role="alert"
            aria-live="polite"
            className="mt-4 break-words rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-base leading-6"
          >
            <p className="font-medium">We couldn’t load council accounts</p>
            <p className="mt-1 text-muted-foreground">{loadError}</p>
            <Button
              type="button"
              className="mt-3 h-11 min-h-11 w-full px-4 text-base leading-6 sm:w-auto"
              onClick={() => void loadMembers()}
            >
              Try again
            </Button>
          </div>
        ) : members.length === 0 ? (
          <div className="mt-4 min-w-0 rounded-xl border border-dashed border-border bg-card p-6 text-center sm:p-8">
            <p className="font-medium">No council accounts found</p>
            <p className="mt-1 break-words text-base leading-6 text-muted-foreground">
              {isOwner
                ? "Create the first council account using the form above."
                : "Accounts created by the owner will appear here."}
            </p>
          </div>
        ) : (
          <>
            <div className="mt-4 min-w-0 max-w-full space-y-3 sm:hidden">
              {members.map((member) => {
                const isCurrent = member.user_id === user?.id;
                const displayEmail = safeDisplayText(member.email);
                return (
                  <article
                    key={member.user_id}
                    className="min-w-0 max-w-full rounded-xl border border-border bg-card p-4"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <h3
                        dir="auto"
                        className="min-w-0 break-all text-start text-base leading-6 font-medium"
                        title={displayEmail}
                      >
                        {displayEmail}
                      </h3>
                      {isCurrent && (
                        <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-medium text-foreground">
                          You
                        </span>
                      )}
                    </div>
                    <dl className="mt-3 text-base leading-6">
                      <div className="min-w-0">
                        <dt className="text-xs text-muted-foreground">
                          Created
                        </dt>
                        <dd className="mt-1 break-words">
                          {formatDateOnly(member.created_at)}
                        </dd>
                      </div>
                    </dl>
                    {isOwner ? (
                      <div className="mt-4 flex flex-col gap-2">
                        <ResetCouncilPasswordButton
                          userId={member.user_id}
                          email={displayEmail}
                        />
                        <Button
                          type="button"
                          variant="destructive"
                          className="h-11 min-h-11 w-full px-3 text-base leading-6"
                          disabled={removing || isCurrent}
                          aria-label={`Remove council account for ${displayEmail}`}
                          onClick={() => setMemberToRemove(member)}
                        >
                          <Trash2 aria-hidden="true" />
                          Remove
                        </Button>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>

            <div className="mt-4 hidden max-w-full min-w-0 overflow-x-auto rounded-xl border border-border bg-card sm:block">
              <table className="w-full min-w-[560px] text-left text-base leading-6">
                <caption className="sr-only">Council accounts</caption>
                <thead>
                  <tr className="border-b border-border text-xs text-muted-foreground">
                    <th scope="col" className="px-4 py-3 font-medium">
                      Email
                    </th>
                    <th scope="col" className="px-4 py-3 font-medium">
                      Created
                    </th>
                    {isOwner ? (
                      <th scope="col" className="px-4 py-3 font-medium">
                        <span className="sr-only">Actions</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {members.map((member) => {
                    const isCurrent = member.user_id === user?.id;
                    const displayEmail = safeDisplayText(member.email);
                    return (
                      <tr key={member.user_id} className="hover:bg-muted/50">
                        <td className="max-w-[320px] px-4 py-3 font-medium">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              dir="auto"
                              className="min-w-0 truncate text-start"
                              title={displayEmail}
                            >
                              {displayEmail}
                            </span>
                            {isCurrent && (
                              <span className="inline-flex shrink-0 items-center whitespace-nowrap rounded-full border border-border bg-muted px-2.5 py-1 text-xs font-medium text-foreground">
                                You
                              </span>
                            )}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          {formatDateOnly(member.created_at)}
                        </td>
                        {isOwner ? (
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <ResetCouncilPasswordButton
                                userId={member.user_id}
                                email={displayEmail}
                              />
                              <Button
                                type="button"
                                variant="destructive"
                                className="h-11 min-h-11 whitespace-nowrap px-3 text-base leading-6"
                                disabled={removing || isCurrent}
                                aria-label={`Remove council account for ${displayEmail}`}
                                onClick={() => setMemberToRemove(member)}
                              >
                                <Trash2 aria-hidden="true" />
                                Remove
                              </Button>
                            </div>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {isOwner ? (
        <AlertDialog
          open={memberToRemove !== null}
          onOpenChange={(open) => {
            if (!open && !removing) {
              setMemberToRemove(null);
            }
          }}
        >
          <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-lg">
            <AlertDialogHeader>
              <AlertDialogTitle>Remove council account?</AlertDialogTitle>
              <AlertDialogDescription className="break-all text-start text-base leading-6">
                {memberToRemove
                  ? `Remove the council account for ${safeDisplayText(memberToRemove.email)}? They will no longer be able to sign in. This cannot be undone.`
                  : "This council account will be removed."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <AlertDialogCancel
                disabled={removing}
                className="min-h-11 w-full text-base leading-6 sm:w-auto"
              >
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={removing}
                className="min-h-11 w-full text-base leading-6 sm:w-auto"
                onClick={(event) => {
                  event.preventDefault();
                  void handleRemoveConfirmed();
                }}
              >
                {removing && (
                  <Loader2
                    className="motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                )}
                {removing ? "Removing…" : "Remove"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}
