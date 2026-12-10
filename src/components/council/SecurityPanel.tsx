import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Loader2, ShieldCheck } from "lucide-react";
import {
  changeStaffPassword,
  enableTotp,
  getSecurityStatus,
  startTotpSetup,
  type SecurityStatus,
} from "@/services/portalApi";

const INPUT =
  "min-h-11 w-full rounded-lg border border-border bg-input px-3 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary";
const BUTTON =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-primary px-4 text-base font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50";

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
}

export default function SecurityPanel() {
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [pwCode, setPwCode] = useState("");

  const load = useCallback(async () => {
    try {
      setStatus(await getSecurityStatus());
      setLoadError(null);
    } catch (e) {
      setLoadError(messageOf(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<void>, ok: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
      setNotice(ok);
    } catch (e) {
      setNotice(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const onStart = () => run(async () => setSetup(await startTotpSetup()), "Scan the key with your authenticator app, then type the 6-digit code below.");
  const onEnable = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => { await enableTotp(code.trim()); setSetup(null); setCode(""); await load(); }, "Two-factor is on.");
  };
  const onChange = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await changeStaffPassword({ currentPassword: current, newPassword: next, code: pwCode.trim() });
      setCurrent(""); setNext(""); setPwCode("");
    }, "Password changed. Every other session of this account was signed out.");
  };

  if (loadError) return <p role="alert" className="text-base text-destructive">{loadError}</p>;
  if (!status) return <p className="flex items-center gap-2 text-base text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading</p>;

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-6">
      <section className="rounded-xl border border-border bg-card p-4">
        <h2 className="flex items-center gap-2 text-lg font-medium"><ShieldCheck className="h-5 w-5" aria-hidden="true" /> Account security</h2>
        <p className="mt-2 text-base text-muted-foreground">
          Two-factor: <b>{status.totpEnabled ? "on" : "off"}</b>. This device: <b>{status.deviceRecognised ? "recognised" : "not recognised yet"}</b>.
        </p>
        <p className="mt-1 text-sm text-muted-foreground">
          A password can be changed only from a device this account has signed in from before, with the current password and a fresh authenticator code.
        </p>
      </section>

      {!status.totpEnabled ? (
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="text-base font-medium">Turn on two-factor (authenticator app)</h3>
          {!setup ? (
            <button type="button" className={`${BUTTON} mt-3`} onClick={() => void onStart()} disabled={busy}>Start setup</button>
          ) : (
            <form className="mt-3 flex flex-col gap-3" onSubmit={onEnable}>
              <p className="text-sm text-muted-foreground">Add this key in Google Authenticator, Microsoft Authenticator or similar (enter key manually, time based):</p>
              <code className="break-all rounded-lg bg-muted p-3 text-base select-all">{setup.secret}</code>
              <a className="text-sm underline" href={setup.otpauthUri}>Open in authenticator app</a>
              <input className={INPUT} inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} aria-label="6-digit code" />
              <button type="submit" className={BUTTON} disabled={busy || code.trim().length < 6}>Turn on</button>
            </form>
          )}
        </section>
      ) : (
        <section className="rounded-xl border border-border bg-card p-4">
          <h3 className="text-base font-medium">Change password</h3>
          <form className="mt-3 flex flex-col gap-3" onSubmit={onChange}>
            <input className={INPUT} type="password" autoComplete="current-password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} aria-label="Current password" />
            <input className={INPUT} type="password" autoComplete="new-password" placeholder="New password (12+ characters)" value={next} onChange={(e) => setNext(e.target.value)} aria-label="New password" />
            <input className={INPUT} inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="6-digit authenticator code" value={pwCode} onChange={(e) => setPwCode(e.target.value)} aria-label="Authenticator code" />
            <button type="submit" className={BUTTON} disabled={busy || !current || next.length < 12 || pwCode.trim().length < 6}>Change password</button>
          </form>
        </section>
      )}
      {notice ? <p role="status" className="text-base">{notice}</p> : null}
    </div>
  );
}
