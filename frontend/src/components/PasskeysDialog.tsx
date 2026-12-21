import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Fingerprint, Trash2 } from "lucide-react";
import { ApiError, endpoints } from "../api/client";
import { addPasskey, passkeysSupported } from "../lib/passkey";
import { Modal } from "./Dialogs";
import { Button, Field, Input, LoadError, Notice, SkeletonRows } from "./ui";
import { Collapse } from "./motion";
import { usePinPrompt } from "./PinPrompt";

const when = (t: number | null) => (t ? new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "never");

function guessName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows";
  return "Passkey";
}

/**
 * Passkeys for this account (TD-031). Setting one up asks for the NAS password
 * (and 2-step code) once; DSM checks it and trusts the passkey for 2-step
 * verification from then on.
 */
export function PasskeysDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["passkeys"], queryFn: endpoints.passkeys });
  const [adding, setAdding] = useState(false);
  const [help, setHelp] = useState(false);
  const [name, setName] = useState(guessName);
  const [password, setPassword] = useState("");
  const [otp, setOtp] = useState("");
  const [needOtp, setNeedOtp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();

  const [pinPrompt, askPin] = usePinPrompt();
  const refresh = () => qc.invalidateQueries({ queryKey: ["passkeys"] });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(undefined);
    setBusy(true);
    try {
      await addPasskey({ password, name: name.trim() || "Passkey", ...(needOtp ? { otp: otp.trim() } : {}) }, askPin);
      setPassword("");
      setOtp("");
      setNeedOtp(false);
      setAdding(false);
      setDone("Passkey added. Next time, choose “Sign in with a passkey”.");
      void refresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === "OTP_REQUIRED") {
        setNeedOtp(true);
      } else {
        setError((err as Error).message);
        if (err instanceof ApiError && err.code === "OTP_INVALID") setOtp("");
      }
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (!window.confirm("Remove this passkey? It won't be able to sign in here any more.")) return;
    try {
      await endpoints.passkeyRemove(id);
      setDone("Passkey removed. You can also delete it from your phone's or browser's password manager.");
    } catch (err) {
      setError((err as Error).message);
    }
    void refresh();
  }

  const items = list.data?.items ?? [];
  return (
    <Modal title="Passkeys" onClose={onClose}>
      {pinPrompt}
      <div className="space-y-4 pb-4 text-[13px]">
        <p className="text-ink-2">
          Sign in with Face ID, Touch ID or your device PIN instead of your password and verification code. The passkey also counts as your second step, so no
          code is needed.
        </p>
        {done && <Notice title={done} />}
        {error && <Notice tone="danger" title={error} />}
        {list.data && !list.data.available && <Notice tone="danger" title="Passkeys aren't set up on this server (PUBLIC_ORIGIN is missing)." />}
        {!passkeysSupported() && <Notice tone="danger" title="This browser doesn't support passkeys." />}

        {list.isLoading && <SkeletonRows rows={2} />}
        {list.isError && !list.data && <LoadError what="your passkeys" onRetry={() => void list.refetch()} />}
        {items.length > 0 && (
          <ul className="divide-y divide-line rounded-lg border border-line">
            {items.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                <Fingerprint size={16} className="shrink-0 text-ink-3" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">{p.name}</p>
                  <p className="text-xs text-ink-3">
                    {p.keySource === "device" ? "Only on the device where it was set up · " : ""}Added {when(p.createdAt)} · last used {when(p.lastUsedAt)}
                  </p>
                </div>
                <Button size="sm" variant="ghost" aria-label={`Remove ${p.name}`} onClick={() => void remove(p.id)}>
                  <Trash2 size={14} />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {list.data && items.length === 0 && !adding && <p className="text-ink-3">No passkeys yet.</p>}

        {list.data?.available && passkeysSupported() && !adding && (
          <Button variant="primary" className="gap-2" onClick={() => (setAdding(true), setDone(undefined), setError(undefined))}>
            <Fingerprint size={16} aria-hidden /> Add a passkey on this device
          </Button>
        )}

        {adding && (
          <form className="space-y-3 rounded-lg border border-line p-3" onSubmit={submit} noValidate>
            <Field label="Name" htmlFor="pk-name">
              <Input id="pk-name" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Your NAS password" htmlFor="pk-pw" hint="Checked by your NAS, then kept encrypted so that only this passkey can unlock it.">
              <Input id="pk-pw" type="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            {needOtp && (
              <Field label="Verification code" htmlFor="pk-otp">
                <Input
                  id="pk-otp"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={8}
                  className="tabular tracking-[0.2em]"
                  autoFocus
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
                />
              </Field>
            )}
            <div className="flex gap-2">
              <Button type="submit" variant="primary" loading={busy} disabled={!password || (needOtp && otp.length < 6)}>
                {needOtp ? "Verify and create passkey" : "Continue"}
              </Button>
              <Button type="button" onClick={() => (setAdding(false), setPassword(""), setOtp(""), setNeedOtp(false))}>
                Cancel
              </Button>
            </div>
          </form>
        )}
        {/* Rarely needed, so it opens in place instead of filling the dialog (Hick's law). */}
        <div>
          <button className="press flex w-full items-center gap-1.5 text-left text-ink-2 hover:text-ink pointer-coarse:min-h-11" aria-expanded={help} aria-controls="pk-help" onClick={() => setHelp((h) => !h)}>
            <ChevronDown size={14} className={`transition-transform ${help ? "" : "-rotate-90"}`} aria-hidden /> Which devices can use a passkey?
          </button>
          <Collapse open={help} id="pk-help">
            <p className="pt-2 text-xs text-ink-3">
              Passkeys from Apple Passwords or Google work on all your devices. Passkeys from Bitwarden and similar apps also need a PIN, only work in the browser or
              home-screen app where you set them up, and need setting up again after the panic button. A passkey only works on a device that has signed in here with your password and code at least once. After the panic button, every device needs your
              password and code once more before its passkey works again. If you change your NAS password, passkeys are removed the next time they're used; set them
              up again.
            </p>
          </Collapse>
        </div>
      </div>
    </Modal>
  );
}
