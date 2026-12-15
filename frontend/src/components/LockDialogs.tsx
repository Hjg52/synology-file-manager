import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Lock } from "lucide-react";
import { ApiError, endpoints, type FileItem } from "../api/client";
import { Modal, validateName } from "./Dialogs";
import { Button, Input } from "./ui";

/**
 * Dialogs for password-locked folders. Passwords live only in component state
 * while the dialog is open and are sent once, in a POST body.
 */

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children(id)}
      {hint && <p className="text-xs text-ink-3">{hint}</p>}
    </div>
  );
}

function useSubmit(run: () => Promise<void>, onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await run();
      onClose();
    } catch (err) {
      setError((err as ApiError).message);
      setBusy(false);
    }
  };
  return { busy, error, setError, submit };
}

const ErrorLine = ({ error }: { error: string | null }) =>
  error ? (
    <p className="text-[13px] text-danger" role="alert">
      {error}
    </p>
  ) : null;

const pwProps = { type: "password", autoComplete: "new-password", spellCheck: false, autoCapitalize: "off" } as const;

/** Lock a folder: password twice, optional disguise name. */
export function LockDialog({ item, onDone, onClose }: { item: FileItem; onDone: () => void; onClose: () => void }) {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [disguise, setDisguise] = useState("");
  const local =
    pw.length > 0 && pw.length < 4
      ? "Use at least 4 characters."
      : pw2 && pw !== pw2
        ? "The passwords don't match."
        : disguise && validateName(disguise)
          ? validateName(disguise)
          : disguise && disguise.toLowerCase() === item.name.toLowerCase()
            ? "Pick a different name from the real one."
            : null;
  const { busy, error, submit } = useSubmit(async () => {
    await endpoints.lockCreate(item.path, pw, disguise.trim() ? disguise : null);
    onDone();
  }, onClose);
  return (
    <Modal title="Lock folder" onClose={onClose}>
      <form onSubmit={(e) => (local || !pw || pw !== pw2 ? e.preventDefault() : void submit(e))} className="space-y-4 pb-3" noValidate>
        <p className="text-[13px] text-ink-2">
          <span className="font-medium text-ink">{item.name}</span> will need this password to open in this app. It locks again every time the page is reloaded.
        </p>
        <Field label="Password">{(id) => <Input id={id} {...pwProps} value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />}</Field>
        <Field label="Password again">{(id) => <Input id={id} {...pwProps} value={pw2} onChange={(e) => setPw2(e.target.value)} />}</Field>
        <Field label="Name to show while locked (optional)" hint="Leave empty to keep showing the real name, with a padlock.">
          {(id) => <Input id={id} value={disguise} onChange={(e) => setDisguise(e.target.value)} autoComplete="off" spellCheck={false} placeholder="e.g. Old receipts" />}
        </Field>
        <p className="text-xs text-ink-3">
          This hides the folder inside this app only. It is not encryption: the folder is unchanged on your NAS and still shows normally in DSM, File Station and network shares. There is no way to recover a forgotten password other than resetting the lock on the server.
        </p>
        <ErrorLine error={error ?? local} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={Boolean(local) || !pw || pw !== pw2}>
            <Lock size={14} /> Lock
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Ask for the password of a locked folder. */
export function UnlockDialog({ item, onUnlocked, onClose }: { item: FileItem; onUnlocked: (path: string) => void; onClose: () => void }) {
  const [pw, setPw] = useState("");
  const { busy, error, setError, submit } = useSubmit(async () => {
    const r = await endpoints.unlock(item.lock!.id, pw);
    onUnlocked(r.path);
  }, onClose);
  return (
    <Modal title={`Unlock ${item.name}`} onClose={onClose}>
      <form onSubmit={(e) => (pw ? void submit(e) : e.preventDefault())} className="space-y-3 pb-3" noValidate>
        <Field label="Password">
          {(id) => <Input id={id} type="password" autoComplete="current-password" value={pw} onChange={(e) => (setPw(e.target.value), setError(null))} autoFocus aria-invalid={Boolean(error)} />}
        </Field>
        <p className="text-xs text-ink-3">It stays unlocked until you reload the page or press Lock.</p>
        <ErrorLine error={error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!pw}>
            Unlock
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Change the disguise or password of an unlocked lock, or remove it. Needs the current password. */
export function LockSettingsDialog({ item, onDone, onClose }: { item: FileItem; onDone: () => void; onClose: () => void }) {
  const [pw, setPw] = useState("");
  const [disguise, setDisguise] = useState(item.lock?.disguise ?? "");
  const [newPw, setNewPw] = useState("");
  const [newPw2, setNewPw2] = useState("");
  const [removing, setRemoving] = useState(false);
  const local =
    newPw && newPw.length < 4
      ? "Use at least 4 characters for the new password."
      : newPw2 && newPw !== newPw2
        ? "The new passwords don't match."
        : disguise && validateName(disguise)
          ? validateName(disguise)
          : disguise && disguise.toLowerCase() === item.name.toLowerCase()
            ? "Pick a different name from the real one."
            : null;
  const { busy, error, submit } = useSubmit(async () => {
    if (removing) await endpoints.lockRemove(item.lock!.id, pw);
    else await endpoints.lockUpdate(item.lock!.id, { password: pw, disguise: disguise.trim() ? disguise : null, ...(newPw ? { newPassword: newPw } : {}) });
    onDone();
  }, onClose);
  const ready = Boolean(pw) && (removing || (!local && newPw === newPw2));
  return (
    <Modal title={`Lock settings: ${item.name}`} onClose={onClose}>
      <form onSubmit={(e) => (ready ? void submit(e) : e.preventDefault())} className="space-y-4 pb-3" noValidate>
        <Field label="Current password">{(id) => <Input id={id} type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />}</Field>
        {!removing && (
          <>
            <Field label="Name to show while locked" hint="Leave empty to show the real name, with a padlock.">
              {(id) => <Input id={id} value={disguise} onChange={(e) => setDisguise(e.target.value)} autoComplete="off" spellCheck={false} />}
            </Field>
            <Field label="New password (optional)">{(id) => <Input id={id} {...pwProps} value={newPw} onChange={(e) => setNewPw(e.target.value)} />}</Field>
            {newPw && <Field label="New password again">{(id) => <Input id={id} {...pwProps} value={newPw2} onChange={(e) => setNewPw2(e.target.value)} />}</Field>}
          </>
        )}
        {removing && <p className="text-[13px] text-ink-2">The folder will show under its real name and open without a password.</p>}
        <ErrorLine error={error ?? (removing ? null : local)} />
        <div className="flex items-center justify-between gap-2 pt-1">
          <Button type="button" variant="ghost" className="text-danger hover:text-danger" onClick={() => setRemoving((v) => !v)}>
            {removing ? "Keep the lock" : "Remove lock"}
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant={removing ? "danger" : "primary"} loading={busy} disabled={!ready}>
              {removing ? "Remove lock" : "Save"}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
