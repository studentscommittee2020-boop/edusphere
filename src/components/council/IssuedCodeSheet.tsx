import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Mail, MessageCircle, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface IssuedCodeSheetProps {
  open: boolean;
  title: string;
  email: string | null;
  code: string;
  name?: string;
  note?: string;
  kind?: "code" | "password";
  onClose: () => void;
}

type CopyState = "idle" | "copied" | "error";

const MAILTO_EMAIL_PATTERN =
  /^[A-Za-z0-9.!#$%&'*+\-/=?^_`{|}~]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

function safeDisplayText(value: string): string {
  const cleaned = value
    .normalize("NFC")
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u206F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 500).join("");
}

function encodeMailtoAddress(email: string): string {
  return encodeURIComponent(email).replace(/%40/gi, "@");
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  try {
    const clipboard = navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      await clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the manual-selection fallback below.
  }

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.tabIndex = -1;
    textarea.setAttribute("aria-hidden", "true");
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea?.remove();
  }
}

export function IssuedCodeSheet({
  open,
  title,
  email,
  code,
  name,
  note,
  kind,
  onClose,
}: IssuedCodeSheetProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const closeRequestedRef = useRef(false);

  const displayName = safeDisplayText(name ?? "");
  const displayEmail = safeDisplayText(email ?? "");
  const safeTitle = safeDisplayText(title);
  const isPassword = kind
    ? kind === "password"
    : /password/i.test(title);
  const credentialNoun = isPassword ? "password" : "access code";
  const credentialLabel = isPassword ? "Password" : "Access code";
  const shownCode = open ? code : "";
  const baseWarning = isPassword
    ? "Shown once. The old password no longer works."
    : "Shown once. The old code no longer works.";
  const trimmedNote = safeDisplayText(note ?? "");
  const showNote = trimmedNote.length > 0 && trimmedNote !== baseWarning;

  const origin =
    typeof window !== "undefined" &&
    window.location.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : "";
  const greeting = displayName ? `Hello ${displayName}, ` : "Hello, ";
  const atOrigin = origin ? ` at ${origin}` : "";
  const signInSentence = displayEmail
    ? `Sign in with your email (${displayEmail}) and this ${credentialNoun}${atOrigin}.`
    : `Sign in with this ${credentialNoun}${atOrigin}.`;
  const message = `${greeting}your EduSphere ${credentialNoun} is ${shownCode}. ${signInSentence} Do not share it: every copy you open carries your name.`;
  const subject = isPassword
    ? "Your EduSphere password"
    : "Your EduSphere access code";
  const whatsappHref = shownCode
    ? `https://wa.me/?text=${encodeURIComponent(message)}`
    : null;
  const mailtoHref =
    shownCode &&
    displayEmail &&
    MAILTO_EMAIL_PATTERN.test(displayEmail)
      ? `mailto:${encodeMailtoAddress(displayEmail)}?subject=${encodeURIComponent(
          subject,
        )}&body=${encodeURIComponent(message)}`
      : null;

  const copyStatusText =
    copyState === "copied"
      ? `${credentialLabel} copied.`
      : copyState === "error"
        ? `Copying failed. Select the ${credentialNoun} above and copy it manually.`
        : `Copy the ${credentialNoun} before closing this sheet.`;

  useEffect(() => {
    setCopyState("idle");
    if (open) {
      closeRequestedRef.current = false;
    }
  }, [open, code, title]);

  const requestClose = useCallback(() => {
    if (closeRequestedRef.current) {
      return;
    }
    closeRequestedRef.current = true;
    setCopyState("idle");
    onClose();
  }, [onClose]);

  async function handleCopy() {
    if (!shownCode) {
      return;
    }
    const copied = await copyTextToClipboard(shownCode);
    if (closeRequestedRef.current) {
      return;
    }
    if (copied) {
      setCopyState("copied");
      toast.success(
        isPassword ? "Password copied." : "Access code copied.",
      );
    } else {
      setCopyState("error");
      toast.error(
        `Copying failed. Select the ${credentialNoun} above and copy it manually.`,
      );
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          requestClose();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          requestClose();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
          requestClose();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
          requestClose();
        }}
        className="inset-x-0 bottom-0 top-auto max-h-[92dvh] w-full max-w-none translate-x-0 translate-y-0 overflow-y-auto overscroll-contain rounded-b-none rounded-t-2xl pb-[max(1rem,env(safe-area-inset-bottom))] sm:bottom-auto sm:left-1/2 sm:right-auto sm:top-1/2 sm:max-h-[calc(100dvh-2rem)] sm:w-full sm:max-w-lg sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl"
      >
        <DialogHeader className="flex-row items-start justify-between gap-3">
          <div className="min-w-0">
            <DialogTitle className="break-words [overflow-wrap:anywhere]">
              {safeTitle}
            </DialogTitle>
            <DialogDescription className="mt-2 break-words">
              Share this {credentialNoun} privately. It cannot be viewed
              again after this sheet is closed.
            </DialogDescription>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close"
            onClick={requestClose}
            className="h-11 min-h-11 w-11 min-w-11 shrink-0 touch-manipulation"
          >
            <X aria-hidden="true" />
          </Button>
        </DialogHeader>

        {(displayName || displayEmail) && (
          <dl className="min-w-0 space-y-2 text-sm">
            {displayName && (
              <div className="flex min-w-0 gap-2">
                <dt className="shrink-0 text-muted-foreground">For</dt>
                <dd
                  dir="auto"
                  className="min-w-0 break-words font-medium text-foreground [overflow-wrap:anywhere]"
                >
                  {displayName}
                </dd>
              </div>
            )}
            {displayEmail && (
              <div className="flex min-w-0 gap-2">
                <dt className="shrink-0 text-muted-foreground">Email</dt>
                <dd
                  dir="ltr"
                  className="min-w-0 break-all text-start text-foreground [overflow-wrap:anywhere]"
                >
                  {displayEmail}
                </dd>
              </div>
            )}
          </dl>
        )}

        <div
          aria-live="polite"
          className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground"
        >
          <p className="break-words font-medium [overflow-wrap:anywhere]">
            {baseWarning}
          </p>
          {showNote && (
            <p className="mt-1 break-words text-muted-foreground [overflow-wrap:anywhere]">
              {trimmedNote}
            </p>
          )}
        </div>

        {shownCode ? (
          <div
            role="group"
            aria-label={credentialLabel}
            className="min-w-0 rounded-xl border border-border bg-background px-4 py-4"
          >
            <code
              dir="ltr"
              lang="en"
              className="block select-text break-all text-center font-mono text-2xl font-semibold leading-relaxed tracking-wide text-foreground [overflow-wrap:anywhere] sm:text-3xl"
            >
              {shownCode}
            </code>
          </div>
        ) : (
          <p className="rounded-xl border border-border bg-background p-4 text-sm text-muted-foreground">
            No {credentialNoun} to show.
          </p>
        )}

        <p
          aria-live="polite"
          className={`min-h-6 text-sm ${
            copyState === "error" ? "text-destructive" : "text-muted-foreground"
          }`}
        >
          {copyStatusText}
        </p>

        <div className="grid min-w-0 grid-cols-1 gap-2">
          <Button
            type="button"
            disabled={!shownCode}
            onClick={() => void handleCopy()}
            className="h-11 min-h-11 w-full touch-manipulation px-4"
          >
            {copyState === "copied" ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            {copyState === "copied" ? "Copied" : "Copy"}
          </Button>

          {whatsappHref && (
            <a
              href={whatsappHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Share ${credentialNoun} on WhatsApp`}
              className="inline-flex min-h-11 w-full touch-manipulation items-center justify-center gap-2 rounded-md border border-input bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <MessageCircle aria-hidden="true" />
              Share on WhatsApp
            </a>
          )}

          {mailtoHref && (
            <a
              href={mailtoHref}
              aria-label={`Send ${credentialNoun} by email`}
              className="inline-flex min-h-11 w-full touch-manipulation items-center justify-center gap-2 rounded-md border border-input bg-background px-4 text-sm font-medium text-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              <Mail aria-hidden="true" />
              Send by email
            </a>
          )}

          <Button
            type="button"
            variant="outline"
            onClick={requestClose}
            className="h-11 min-h-11 w-full touch-manipulation px-4"
          >
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default IssuedCodeSheet;
