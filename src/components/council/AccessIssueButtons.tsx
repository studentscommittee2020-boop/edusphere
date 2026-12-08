import { useEffect, useRef, useState } from "react";
import { KeyRound, Loader2, RefreshCcw, Send } from "lucide-react";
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
import { IssuedCodeSheet } from "./IssuedCodeSheet";
import {
  regenerateAccessCode,
  resendStudentCode,
  resetCouncilPassword,
} from "@/services/portalApi";

export interface ResendStudentCodeButtonProps {
  userId: string;
  name: string;
  email: string;
  disabled?: boolean;
}

export interface RegenerateCodeButtonProps {
  codeId: string;
  label: string;
  email: string | null;
  disabled?: boolean;
}

export interface ResetCouncilPasswordButtonProps {
  userId: string;
  email: string;
}

interface IssuedCredential {
  code: string;
  email: string | null;
  name?: string;
  note?: string;
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  warning: string;
  detail: string;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  error: string | null;
  errorHint?: string;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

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

function emailOrNull(value: string | null | undefined): string | null {
  const trimmed = safeDisplayText(value ?? "");
  return trimmed ? trimmed : null;
}

function ConfirmActionDialog({
  open,
  title,
  warning,
  detail,
  confirmLabel,
  busyLabel,
  busy,
  error,
  errorHint,
  onOpenChange,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (busy && !nextOpen) {
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-base leading-6">
            <span
              dir="auto"
              className="block break-words [overflow-wrap:anywhere]"
            >
              {warning}
            </span>
            <span className="mt-2 block break-words [overflow-wrap:anywhere]">
              {detail}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>

        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="break-words rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground"
          >
            <p>{safeDisplayText(error)}</p>
            {errorHint && (
              <p className="mt-1 text-muted-foreground">{errorHint}</p>
            )}
          </div>
        )}

        <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <AlertDialogCancel
            disabled={busy}
            className="min-h-11 w-full text-base leading-6 sm:w-auto"
          >
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            className="min-h-11 w-full text-base leading-6 sm:w-auto"
            onClick={(event) => {
              event.preventDefault();
              if (!busy) {
                onConfirm();
              }
            }}
          >
            {busy && (
              <Loader2 className="motion-safe:animate-spin" aria-hidden="true" />
            )}
            {busy ? busyLabel : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ResendStudentCodeButton({
  userId,
  name,
  email,
  disabled,
}: ResendStudentCodeButtonProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedCredential | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayName = safeDisplayText(name);
  const warning = displayName
    ? `This replaces ${displayName}'s current code immediately.`
    : "This replaces this student's current code immediately.";
  const sheetTitle = displayName
    ? `New access code for ${displayName}`
    : "New access code";
  const errorHint =
    error === "Restore this student first."
      ? "Restore this student in the Students tab, then try again."
      : undefined;

  function openConfirm() {
    if (disabled || busyRef.current) {
      return;
    }
    setError(null);
    setConfirmOpen(true);
  }

  function handleConfirmOpenChange(nextOpen: boolean) {
    if (busyRef.current && !nextOpen) {
      return;
    }
    setConfirmOpen(nextOpen);
    if (!nextOpen) {
      setError(null);
    }
  }

  function handleSheetClose() {
    setSheetOpen(false);
    setIssued(null);
  }

  async function handleConfirm() {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await resendStudentCode(userId);
      if (!mountedRef.current) {
        return;
      }
      setIssued({
        code: result.code,
        email: emailOrNull(result.email) ?? emailOrNull(email),
        name: displayName || undefined,
      });
      setConfirmOpen(false);
      setSheetOpen(true);
    } catch (catchError) {
      if (!mountedRef.current) {
        return;
      }
      const message = errorMessage(catchError);
      setError(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={Boolean(disabled) || busy}
        onClick={openConfirm}
        aria-label={
          displayName
            ? `Send new access code for ${displayName}`
            : "Send new access code"
        }
        className="h-11 min-h-11 touch-manipulation px-3"
      >
        <Send aria-hidden="true" />
        Send new access code
      </Button>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={handleConfirmOpenChange}
        title="Send a new access code?"
        warning={warning}
        detail="The new code is shown only once. Share it privately with the student."
        confirmLabel="Send new code"
        busyLabel="Sending…"
        busy={busy}
        error={error}
        errorHint={errorHint}
        onConfirm={() => {
          void handleConfirm();
        }}
      />

      <IssuedCodeSheet
        open={sheetOpen}
        title={sheetTitle}
        kind="code"
        email={issued?.email ?? emailOrNull(email)}
        code={issued?.code ?? ""}
        name={issued?.name ?? (displayName || undefined)}
        onClose={handleSheetClose}
      />
    </>
  );
}

export function RegenerateCodeButton({
  codeId,
  label,
  email,
  disabled,
}: RegenerateCodeButtonProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedCredential | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayLabel = safeDisplayText(label);
  const warning = displayLabel
    ? `This replaces ${displayLabel}'s current code immediately.`
    : "This replaces the current code immediately.";
  const sheetTitle = displayLabel
    ? `New code for ${displayLabel}`
    : "New code";

  function openConfirm() {
    if (disabled || busyRef.current) {
      return;
    }
    setError(null);
    setConfirmOpen(true);
  }

  function handleConfirmOpenChange(nextOpen: boolean) {
    if (busyRef.current && !nextOpen) {
      return;
    }
    setConfirmOpen(nextOpen);
    if (!nextOpen) {
      setError(null);
    }
  }

  function handleSheetClose() {
    setSheetOpen(false);
    setIssued(null);
  }

  async function handleConfirm() {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await regenerateAccessCode(codeId, {
        reactivate: true,
      });
      if (!mountedRef.current) {
        return;
      }
      setIssued({
        code: result.code,
        email: emailOrNull(result.email) ?? emailOrNull(email),
        name: displayLabel || undefined,
      });
      setConfirmOpen(false);
      setSheetOpen(true);
    } catch (catchError) {
      if (!mountedRef.current) {
        return;
      }
      const message = errorMessage(catchError);
      setError(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={Boolean(disabled) || busy}
        onClick={openConfirm}
        aria-label={
          displayLabel ? `New code for ${displayLabel}` : "New code"
        }
        className="h-11 min-h-11 touch-manipulation px-3"
      >
        <RefreshCcw aria-hidden="true" />
        New code
      </Button>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={handleConfirmOpenChange}
        title="Generate a new code?"
        warning={warning}
        detail="The generated code is shown only once and will be active. Share it privately."
        confirmLabel="Generate new code"
        busyLabel="Generating…"
        busy={busy}
        error={error}
        onConfirm={() => {
          void handleConfirm();
        }}
      />

      <IssuedCodeSheet
        open={sheetOpen}
        title={sheetTitle}
        kind="code"
        email={issued?.email ?? emailOrNull(email)}
        code={issued?.code ?? ""}
        name={issued?.name ?? (displayLabel || undefined)}
        onClose={handleSheetClose}
      />
    </>
  );
}

export function ResetCouncilPasswordButton({
  userId,
  email,
}: ResetCouncilPasswordButtonProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedCredential | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const displayEmail = safeDisplayText(email);
  const warning = displayEmail
    ? `This replaces ${displayEmail}'s current password immediately.`
    : "This replaces this council member's current password immediately.";

  function openConfirm() {
    if (busyRef.current) {
      return;
    }
    setError(null);
    setConfirmOpen(true);
  }

  function handleConfirmOpenChange(nextOpen: boolean) {
    if (busyRef.current && !nextOpen) {
      return;
    }
    setConfirmOpen(nextOpen);
    if (!nextOpen) {
      setError(null);
    }
  }

  function handleSheetClose() {
    setSheetOpen(false);
    setIssued(null);
  }

  async function handleConfirm() {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await resetCouncilPassword(userId);
      if (!mountedRef.current) {
        return;
      }
      const issuedEmail =
        emailOrNull(result.email) ?? emailOrNull(displayEmail);
      setIssued({
        code: result.password,
        email: issuedEmail,
        note: "All existing sessions for this council member have been revoked.",
      });
      setConfirmOpen(false);
      setSheetOpen(true);
    } catch (catchError) {
      if (!mountedRef.current) {
        return;
      }
      const message = errorMessage(catchError);
      setError(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={openConfirm}
        aria-label={
          displayEmail
            ? `Reset password for ${displayEmail}`
            : "Reset password"
        }
        className="h-11 min-h-11 touch-manipulation px-3"
      >
        <KeyRound aria-hidden="true" />
        Reset password
      </Button>

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={handleConfirmOpenChange}
        title="Reset council password?"
        warning={warning}
        detail="The new password is shown only once. Share it privately and securely."
        confirmLabel="Reset password"
        busyLabel="Resetting…"
        busy={busy}
        error={error}
        onConfirm={() => {
          void handleConfirm();
        }}
      />

      <IssuedCodeSheet
        open={sheetOpen}
        title="New council password"
        kind="password"
        email={issued?.email ?? emailOrNull(displayEmail)}
        code={issued?.code ?? ""}
        note={issued?.note}
        onClose={handleSheetClose}
      />
    </>
  );
}
