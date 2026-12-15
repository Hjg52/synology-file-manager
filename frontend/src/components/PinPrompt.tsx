import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Modal } from "./Dialogs";
import { Button, Field, Input } from "./ui";
import type { AskPin } from "../lib/passkey";

/**
 * PIN for passkeys saved in apps without PRF, such as Bitwarden (TD-033).
 * The PIN goes to the server with the sign-in and is never stored anywhere.
 */
export function usePinPrompt(): [ReactNode, AskPin] {
  const [mode, setMode] = useState<"create" | "enter" | null>(null);
  const [pin, setPin] = useState("");
  const [pin2, setPin2] = useState("");
  const [error, setError] = useState<string>();
  const resolver = useRef<((v: string | null) => void) | null>(null);

  const ask = useCallback<AskPin>((m) => {
    setPin("");
    setPin2("");
    setError(undefined);
    setMode(m);
    return new Promise((resolve) => (resolver.current = resolve));
  }, []);

  const done = (v: string | null) => {
    resolver.current?.(v);
    resolver.current = null;
    setMode(null);
    setPin("");
    setPin2("");
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{4,6}$/.test(pin)) return setError("Use 4 to 6 digits.");
    if (mode === "create" && pin !== pin2) return setError("The PINs don't match.");
    done(pin);
  };

  const digits = (v: string) => v.replace(/\D/g, "").slice(0, 6);
  const el = mode
    ? createPortal(
        <Modal title={mode === "create" ? "Choose a passkey PIN" : "Enter your passkey PIN"} onClose={() => done(null)}>
          <form className="space-y-3 pb-4 text-[13px]" onSubmit={submit} noValidate>
            <p className="text-ink-2">
              {mode === "create"
                ? "Your password manager doesn't give this app a secure key, so this passkey also needs a 4-6 digit PIN each time. It isn't stored anywhere. 5 wrong tries remove the passkey."
                : "This passkey also needs its PIN."}
            </p>
            {error && <p className="text-danger">{error}</p>}
            <Field label="PIN" htmlFor="pk-pin">
              <Input id="pk-pin" type="password" inputMode="numeric" autoComplete="off" autoFocus className="tabular tracking-[0.3em]" value={pin} onChange={(e) => setPin(digits(e.target.value))} />
            </Field>
            {mode === "create" && (
              <Field label="PIN again" htmlFor="pk-pin2">
                <Input id="pk-pin2" type="password" inputMode="numeric" autoComplete="off" className="tabular tracking-[0.3em]" value={pin2} onChange={(e) => setPin2(digits(e.target.value))} />
              </Field>
            )}
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={pin.length < 4}>
                {mode === "create" ? "Save passkey" : "Sign in"}
              </Button>
              <Button type="button" onClick={() => done(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Modal>,
        document.body,
      )
    : null;
  return [el, ask];
}
