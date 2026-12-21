import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { ApiError, endpoints, type FileItem, type LockStatus, type VaultJob } from "../api/client";
import { formatBytes } from "../lib/format";
import { Modal } from "./Dialogs";
import { Button, Input, LoadError, SkeletonRows } from "./ui";

/**
 * Encrypt a locked folder on the NAS (two steps), follow progress, finish,
 * cancel or decrypt it again. Every step asks for the folder password.
 */
export function EncryptionDialog({ item, onChanged, onClose }: { item: FileItem; onChanged: () => void; onClose: () => void }) {
  const id = item.lock!.id;
  const pwId = useId();
  const [pw, setPw] = useState("");
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ["lockStatus", id],
    queryFn: () => endpoints.lockStatus(id),
    refetchInterval: (query) => (query.state.data?.job?.running ? 1000 : false),
  });
  const st = q.data;
  const running = Boolean(st?.job?.running);

  // Refresh the listing when a step ends.
  const [wasRunning, setWasRunning] = useState(false);
  useEffect(() => {
    if (running) setWasRunning(true);
    else if (wasRunning) {
      setWasRunning(false);
      onChanged();
    }
  }, [running, wasRunning, onChanged]);

  const act = async (fn: (id: string, pw: string) => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn(id, pw);
      setPw("");
      setAck(false);
      await q.refetch();
      onChanged();
    } catch (e) {
      setError((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  };

  const pwField = (
    <div className="space-y-1.5">
      <label htmlFor={pwId} className="block text-[13px] font-medium text-ink-2">
        Folder password
      </label>
      <Input id={pwId} type="password" autoComplete="current-password" value={pw} onChange={(e) => (setPw(e.target.value), setError(null))} />
    </div>
  );

  return (
    <Modal title={`Encryption: ${item.name}`} onClose={onClose} wide>
      <div className="space-y-4 pb-4 text-[13px] text-ink-2">
        {q.isLoading && <SkeletonRows rows={2} />}
        {q.isError && !st && <LoadError what="the encryption status" onRetry={() => void q.refetch()} />}
        {st && <Summary st={st} />}
        {st?.job && (running || st.job.error) && <Progress job={st.job} />}
        {running && <p>This runs on the NAS: you can close this page or turn the computer off and it carries on. "Sign out everywhere", the panic button or restarting the app stop it; then open this again and press Resume to carry on where it stopped.</p>}

        {!running && st && !st.encrypted && (
          <>
            <ul className="list-disc space-y-1.5 pl-5">
              <li>Every file and folder name and every file's contents get encrypted with AES-256, using a key protected by this folder's password. On the NAS (DSM, File Station, network shares) the folder then only holds unreadable <code>.sfm</code> files.</li>
              <li>
                <strong className="text-ink">Step 1</strong> makes encrypted copies and leaves your files alone. <strong className="text-ink">Step 2</strong> checks every copy decrypts to the exact original, and only then deletes the originals.
              </li>
              <li>During step 1 the folder needs about twice its size in free space. On a DS223 expect roughly 1 to 3 GB a minute.</li>
            </ul>
            {pwField}
            <Footer error={error}>
              <Button variant="primary" loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockEncrypt)}>
                Step 1: Make encrypted copies
              </Button>
            </Footer>
          </>
        )}

        {!running && st?.state === "encrypting" && (
          <>
            <p>Step 1 didn't finish. Resume it, or cancel to delete the encrypted copies made so far (your originals are untouched).</p>
            {pwField}
            <Footer error={error}>
              <Button variant="ghost" loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockDiscard)}>
                Cancel encryption
              </Button>
              <Button variant="primary" loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockEncrypt)}>
                Resume step 1
              </Button>
            </Footer>
          </>
        )}

        {!running && st?.state === "copies" && (
          <>
            <div className="rounded-lg border border-danger/30 bg-danger-soft p-3 text-ink">
              <p className="flex items-center gap-2 font-medium">
                <ShieldAlert size={16} className="text-danger" /> Before step 2
              </p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5">
                <li>
                  <strong>If you forget this password, the files are gone for good.</strong> There is no reset and no back door.
                </li>
                <li>If this shared folder has DSM's Recycle Bin on, the deleted originals land there, still readable. Empty it afterwards (DSM, Control Panel, Shared Folder, Empty Recycle Bin).</li>
                <li>Snapshots (Snapshot Replication) and backups made earlier still hold the unencrypted files.</li>
                <li>Keep a copy of <code>scripts/decrypt-vault.mjs</code>: with it and the password you can decrypt the folder without this app.</li>
              </ul>
            </div>
            <label className="flex items-start gap-2 text-ink pointer-coarse:py-2">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 accent-[var(--accent)]" />
              I understand that a forgotten password means these files can't be recovered.
            </label>
            {pwField}
            <Footer error={error}>
              <Button variant="ghost" loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockDiscard)}>
                Cancel encryption
              </Button>
              <Button variant="danger" loading={busy} disabled={!pw || !ack} onClick={() => void act(endpoints.lockFinish)}>
                Step 2: Verify and delete originals
              </Button>
            </Footer>
          </>
        )}

        {!running && (st?.state === "encrypted" || st?.state === "decrypting") && (
          <>
            {st.state === "decrypting" && <p>Decryption didn't finish. Resume it to write the rest of the files back.</p>}
            <p>Decrypting writes every file back under its real name, checks it, and then removes the encrypted files. The folder stays locked with its password.</p>
            {pwField}
            <Footer error={error}>
              <Button loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockDecrypt)}>
                {st.state === "decrypting" ? "Resume decryption" : "Decrypt to a normal folder"}
              </Button>
            </Footer>
          </>
        )}

        {!running && st?.job?.error && st.state !== "copies" && st.job.kind === "finish" && (
          <>
            {pwField}
            <Footer error={error}>
              <Button variant="primary" loading={busy} disabled={!pw} onClick={() => void act(endpoints.lockFinish)}>
                Resume step 2
              </Button>
            </Footer>
          </>
        )}
      </div>
    </Modal>
  );
}

function Summary({ st }: { st: LockStatus }) {
  const text = !st.encrypted
    ? "Not encrypted. Only this app's lock protects it."
    : st.state === "encrypted"
      ? "Encrypted on the NAS."
      : st.state === "copies"
        ? "Step 1 done: encrypted copies made. Your originals are still there."
        : st.state === "encrypting"
          ? "Step 1 in progress."
          : st.state === "decrypting"
            ? "Being decrypted."
            : "Unlock the folder to see its encryption status.";
  return (
    <p className="flex items-center gap-2 font-medium text-ink">
      {st.state === "encrypted" ? <ShieldCheck size={16} className="text-accent" /> : <ShieldAlert size={16} className="text-ink-3" />} {text}
    </p>
  );
}

function Progress({ job }: { job: VaultJob }) {
  const frac = job.bytesTotal ? job.bytesDone / job.bytesTotal : job.total ? job.done / job.total : 0;
  const label = job.kind === "encrypt" ? "Encrypting" : job.kind === "finish" ? "Checking copies" : "Decrypting";
  return (
    <div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(frac * 100)}>
        <div className="h-full bg-accent transition-all" style={{ width: `${Math.round(frac * 100)}%` }} />
      </div>
      <p className="tabular mt-1.5 text-xs text-ink-3">
        {label}: {job.done} of {job.total} files, {formatBytes(job.bytesDone)} of {formatBytes(job.bytesTotal)}
        {job.running ? "" : " (stopped)"}
      </p>
      {job.error && (
        <p className="mt-1 text-danger" role="alert">
          {job.error}
        </p>
      )}
    </div>
  );
}

function Footer({ error, children }: { error: string | null; children: React.ReactNode }) {
  return (
    <>
      {error && (
        <p className="text-danger" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2 pt-1">{children}</div>
    </>
  );
}
