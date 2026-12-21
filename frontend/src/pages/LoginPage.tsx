import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Fingerprint, KeyRound, ShieldCheck } from "lucide-react";
import { ApiError, endpoints } from "../api/client";
import { useAuth } from "../lib/auth";
import { passkeysSupported, signInWithPasskey } from "../lib/passkey";
import { usePinPrompt } from "../components/PinPrompt";
import { Button, Field, Input, Logo, Notice } from "../components/ui";

export function LoginPage() {
  const { signedIn, notice, passkeys } = useAuth();
  const status = useQuery({ queryKey: ["status"], queryFn: endpoints.status, retry: false, staleTime: 60_000 });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"password" | "otp">("password");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const otpRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step === "otp") otpRef.current?.focus();
  }, [step]);

  const notReady = status.data && (!status.data.configured || !status.data.dsm.reachable);

  const [pinPrompt, askPin] = usePinPrompt();
  const showPasskey = passkeys && passkeysSupported() && step === "password";

  async function passkey() {
    setError(undefined);
    setBusy(true);
    try {
      signedIn(await signInWithPasskey(askPin));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      const s = await endpoints.login({ username: username.trim(), password, ...(step === "otp" ? { otp: otp.trim() } : {}) });
      setPassword("");
      setOtp("");
      signedIn(s);
    } catch (err) {
      const e = err instanceof ApiError ? err : new ApiError("INTERNAL", "Sign-in failed.", 500);
      if (e.code === "OTP_REQUIRED") {
        setStep("otp");
      } else {
        setError(e.message);
        if (e.code === "OTP_INVALID") {
          setOtp("");
          otpRef.current?.focus();
        }
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      {pinPrompt}
      <header className="px-6 py-5">
        <Logo />
      </header>
      <main className="flex flex-1 items-start justify-center px-4 pb-16 pt-[8vh]">
        <div className="w-full max-w-[380px]">
          <div className="reveal-center rounded-2xl border border-line bg-surface p-7 shadow-pop">
            {step === "password" ? (
              <>
                <h1 className="reveal-right text-xl font-semibold tracking-tight">Sign in</h1>
                <p className="mt-1 text-sm text-ink-2">Use your Synology account. Your folders and permissions come straight from your NAS.</p>
              </>
            ) : (
              <>
                <span className="pulse-once mb-3 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
                  <ShieldCheck size={20} strokeWidth={1.75} />
                </span>
                <h1 className="reveal-right text-xl font-semibold tracking-tight">Enter your verification code</h1>
                <p className="mt-1 text-sm text-ink-2">
                  Open your authenticator app and enter the code for <span className="font-medium text-ink">{username}</span>.
                </p>
              </>
            )}

            <div className="mt-5 space-y-3">
              {notice && !error && <Notice title={notice} />}
              {error && <Notice tone="danger" title={error} />}
              {notReady && (
                <Notice tone="danger" title={!status.data!.configured ? "Setup isn't finished" : "Can't reach your NAS"}>
                  <Link to="/setup" className="font-medium text-accent underline-offset-2 hover:underline">
                    See what's wrong
                  </Link>
                </Notice>
              )}
            </div>

            <form className="mt-5 space-y-4" onSubmit={submit} noValidate>
              {step === "password" ? (
                <>
                  <Field label="Username" htmlFor="username">
                    <Input id="username" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} autoFocus required value={username} onChange={(e) => setUsername(e.target.value)} />
                  </Field>
                  <Field label="Password" htmlFor="password">
                    <Input id="password" name="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
                  </Field>
                </>
              ) : (
                <Field label="Verification code" htmlFor="otp">
                  <Input
                    ref={otpRef}
                    id="otp"
                    name="otp"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="[0-9]*"
                    maxLength={8}
                    className="tabular text-center text-lg tracking-[0.3em]"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                  />
                </Field>
              )}
              <Button
                type="submit"
                variant="primary"
                className="w-full"
                loading={busy}
                disabled={Boolean(notReady) || !username || !password || (step === "otp" && otp.length < 6)}
              >
                {step === "otp" ? "Verify and sign in" : "Sign in"}
              </Button>
              {showPasskey && (
                <>
                  <div className="flex items-center gap-3 text-xs text-ink-3" aria-hidden>
                    <span className="h-px flex-1 bg-line" />
                    or
                    <span className="h-px flex-1 bg-line" />
                  </div>
                  <Button type="button" className="w-full gap-2" disabled={busy || Boolean(notReady)} onClick={passkey}>
                    <Fingerprint size={16} aria-hidden /> Sign in with a passkey
                  </Button>
                </>
              )}
              {step === "otp" && (
                <button
                  type="button"
                  className="press inline-flex items-center gap-1.5 text-[13px] text-ink-2 hover:text-ink pointer-coarse:min-h-11"
                  onClick={() => {
                    setStep("password");
                    setOtp("");
                    setError(undefined);
                  }}
                >
                  <ArrowLeft size={14} /> Use a different account
                </button>
              )}
            </form>
          </div>
          <p className="mt-5 flex items-center justify-center gap-1.5 text-xs text-ink-3">
            <KeyRound size={13} aria-hidden /> Your password goes only to your NAS. It's kept only if you set up a passkey, and then locked by that passkey.
          </p>
        </div>
      </main>
    </div>
  );
}
