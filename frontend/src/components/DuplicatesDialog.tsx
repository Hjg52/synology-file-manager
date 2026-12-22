import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { Folder, FolderOpen } from "lucide-react";
import { ApiError, endpoints, type DuplicateGroup, type DuplicateStatus } from "../api/client";
import { useActivityActions } from "../lib/activity";
import { batches, extraCopies, toggle, without } from "../lib/duplicates";
import { formatBytes, formatDate } from "../lib/format";
import { ConfirmDialog, FolderPicker, Modal } from "./Dialogs";
import { ListThumb } from "./Thumb";
import { Button, IconButton, Notice } from "./ui";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** A check in progress or finished. Memory only: it names files. */
export interface DuplicateRun {
  id: string;
  folder: string;
  /** Deleted since the check, with the space that freed. */
  removed: Set<string>;
  freed: number;
}

/**
 * Finds files with identical contents in one folder and everything below it.
 * The check only reads. Files are deleted only when picked here and confirmed,
 * through the normal delete, and one copy of each always stays.
 */
export function DuplicatesDialog({ start, run, onClose, onShowFolder }: { start: string | null; run: MutableRefObject<DuplicateRun | null>; onClose: () => void; onShowFolder: (path: string) => void }) {
  const activity = useActivityActions();
  const [folder, setFolder] = useState<string | null>(run.current?.folder ?? start);
  const [scanId, setScanId] = useState<string | null>(run.current?.id ?? null);
  const [status, setStatus] = useState<DuplicateStatus | null>(null);
  const [loaded, setLoaded] = useState<DuplicateGroup[]>([]);
  const [next, setNext] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [removed, setRemoved] = useState<ReadonlySet<string>>(run.current?.removed ?? new Set());
  const [step, setStep] = useState<"main" | "pick" | "confirm">("main");
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const reset = () => {
    run.current = null;
    setScanId(null);
    setStatus(null);
    setLoaded([]);
    setNext(0);
    setSelected(new Set());
    setRemoved(new Set());
  };
  /** The server no longer has the results (stopped, signed out elsewhere, everything locked). */
  const fail = (e: unknown) => {
    if (!alive.current) return;
    if (e instanceof ApiError && e.status === 404) reset();
    setError((e as Error).message);
  };

  // Progress. Closing this window leaves the check running; opening it again picks it up here.
  useEffect(() => {
    if (!scanId) return;
    let on = true;
    void (async () => {
      for (let wait = 400; on; wait = Math.min(wait * 1.5, 2500)) {
        try {
          const st = await endpoints.duplicatesStatus(scanId);
          if (!on) return;
          setStatus(st);
          if (st.state === "done" || st.state === "error") return;
        } catch (e) {
          // A dropped connection isn't the end of the check; it carries on at the NAS.
          if (!(e instanceof ApiError && (e.code === "NETWORK" || e.status >= 500))) return void (on && fail(e));
        }
        await sleep(wait);
      }
    })();
    return () => void (on = false);
  }, [scanId]);

  const loadingMore = useRef(false);
  const loadMore = async () => {
    if (!scanId || loadingMore.current) return;
    loadingMore.current = true;
    try {
      const r = await endpoints.duplicatesGroups(scanId, next);
      if (!alive.current || run.current?.id !== scanId) return;
      setLoaded((l) => [...l, ...r.groups]);
      setNext(r.next);
    } catch (e) {
      fail(e);
    } finally {
      loadingMore.current = false;
    }
  };
  const more = (status?.found ?? 0) > next;
  // The first screenful fills by itself as groups are found; the rest on request.
  useEffect(() => {
    if (more && loaded.length < 20) void loadMore();
  });

  const begin = async () => {
    if (!folder) return;
    setError(null);
    setStarting(true);
    try {
      const { id } = await endpoints.duplicatesStart(folder);
      reset();
      run.current = { id, folder, removed: new Set(), freed: 0 };
      if (alive.current) setScanId(id);
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setStarting(false);
    }
  };
  const stop = () => {
    if (scanId) void endpoints.duplicatesStop(scanId).catch(() => undefined);
    reset();
  };

  const groups = useMemo(() => without(loaded, removed), [loaded, removed]);
  const chosen = useMemo(() => groups.flatMap((g) => g.files.filter((f) => selected.has(f.path))), [groups, selected]);
  const chosenBytes = chosen.reduce((n, f) => n + (f.size ?? 0), 0);

  const doDelete = async () => {
    const current = run.current;
    if (!current) return;
    setDeleting(true);
    setError(null);
    for (const batch of batches(chosen)) {
      const paths = batch.map((f) => f.path);
      const ok = await activity.runTask("delete", batch.length === 1 ? `Delete ${batch[0]!.name}` : `Delete ${batch.length} duplicates`, async () => {
        try {
          await endpoints.duplicatesCheck(current.id, paths);
          return await endpoints.remove(paths);
        } catch (e) {
          if (alive.current) setError((e as Error).message);
          throw e;
        }
      });
      if (!ok) {
        if (alive.current) setError((m) => m ?? "Not everything was deleted. Check for duplicates again to see what is left.");
        break;
      }
      for (const p of paths) current.removed.add(p);
      current.freed += batch.reduce((n, f) => n + (f.size ?? 0), 0);
      if (alive.current) {
        setRemoved(new Set(current.removed));
        setSelected((s) => new Set([...s].filter((p) => !current.removed.has(p))));
      }
    }
    if (alive.current) setDeleting(false);
  };

  if (step === "pick") {
    return <FolderPicker title="Check which folder?" action="Choose" noun="Folder" start={folder} exclude={[]} onPick={setFolder} onClose={() => setStep("main")} />;
  }
  if (step === "confirm") {
    return (
      <ConfirmDialog title={`Delete ${plural(chosen.length, "file")}?`} action="Delete" danger onConfirm={() => void doDelete()} onClose={() => setStep("main")}>
        <p>
          {plural(chosen.length, "duplicate")} ({formatBytes(chosenBytes)}) will be deleted from your NAS. One copy of each file stays.
        </p>
        <p className="mt-2 text-ink-3">If the shared folder's Recycle Bin is on, you can restore them from Recently deleted.</p>
      </ConfirmDialog>
    );
  }

  const running = status?.state === "listing" || status?.state === "comparing" || (scanId !== null && !status);
  const pct = status?.compareBytes ? Math.min(100, Math.round((status.comparedBytes / status.compareBytes) * 100)) : 0;
  const copies = Math.max(0, (status?.copies ?? 0) - removed.size);
  const wasted = Math.max(0, (status?.wasted ?? 0) - (run.current?.freed ?? 0));

  return (
    <Modal
      title="Find duplicates"
      onClose={onClose}
      wide
      footer={
        groups.length > 0 && (
          <>
            {selected.size > 0 ? (
              <Button variant="ghost" onClick={() => setSelected(new Set())} disabled={deleting}>
                Clear
              </Button>
            ) : (
              <Button onClick={() => setSelected(extraCopies(groups))} disabled={deleting} title="Selects every copy in the list except the oldest of each">
                Select extra copies
              </Button>
            )}
            <Button variant="danger" disabled={!chosen.length} loading={deleting} onClick={() => setStep("confirm")}>
              {chosen.length ? `Delete ${chosen.length} (${formatBytes(chosenBytes)})` : "Delete"}
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4 pb-3 text-[13px]">
        <div className="flex items-center gap-2 rounded-lg border border-line px-3 py-2">
          <Folder size={16} className="shrink-0 text-accent" aria-hidden />
          <span className="min-w-0 flex-1 truncate" title={folder ?? undefined}>
            {folder ? folder.slice(1) : "No folder chosen"}
          </span>
          {!scanId && (
            <Button size="sm" variant="ghost" onClick={() => setStep("pick")}>
              {folder ? "Change" : "Choose"}
            </Button>
          )}
          {!scanId && (
            <Button size="sm" variant="primary" disabled={!folder} loading={starting} onClick={() => void begin()}>
              Check
            </Button>
          )}
          {scanId && (
            <Button size="sm" variant={running ? "secondary" : "ghost"} onClick={stop} disabled={deleting}>
              {running ? "Stop" : "Start over"}
            </Button>
          )}
        </div>

        {error && <Notice tone="danger" title={error} />}
        {!scanId && (
          <p className="text-ink-3">
            Finds files with exactly the same contents in this folder and the folders inside it, whatever they're called. Locked and encrypted folders are left out. Nothing is deleted unless you choose it.
          </p>
        )}

        {running && (
          <div role="status">
            <p className="tabular mb-1.5 text-ink-2">
              {status?.state === "comparing"
                ? `Comparing files of the same size: ${formatBytes(status.comparedBytes)} of ${formatBytes(status.compareBytes)}`
                : `Looking through the folder…${status?.files ? ` ${plural(status.files, "file")}` : ""}`}
            </p>
            {status?.state === "comparing" ? (
              <div className="h-1.5 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-label="Comparing files" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
                <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${pct}%` }} />
              </div>
            ) : (
              <div className="skeleton h-1.5" />
            )}
            <p className="mt-1.5 text-xs text-ink-3">The NAS does the comparing, so large videos take a while. You can close this window and come back; it stops if you reload the page or sign out.</p>
          </div>
        )}
        {status?.state === "error" && <Notice tone="danger" title={status.error?.message ?? "The check didn't finish."} />}

        {status && copies > 0 && (
          <p>
            <span className="font-medium">
              {plural(copies, "extra copy", "extra copies")} {copies === 1 ? "takes" : "take"} up {formatBytes(wasted)}
            </span>
            {running && <span className="text-ink-3"> so far</span>}
          </p>
        )}
        {status?.state === "done" && copies === 0 && (
          <p className="text-ink-2">{removed.size ? "No duplicates left." : `No duplicates among ${plural(status.files, "file")}.`}</p>
        )}
        {status?.state === "done" && status.partial && <p className="text-ink-3">This folder has too many files for one check, so only the biggest {status.files.toLocaleString()} were compared. Check its subfolders one at a time for the rest.</p>}
        {status?.state === "done" && status.skipped > 0 && <p className="text-ink-3">{plural(status.skipped, "file")} couldn't be compared.</p>}

        {groups.map((g) => (
          <section key={g.id} className="rounded-lg border border-line" aria-label={`${g.files.length} copies of ${g.files[0]!.name}`}>
            <div className="flex items-center gap-2.5 border-b border-line px-3 py-2">
              <ListThumb item={g.files[0]!} />
              <span className="tabular text-ink-2">
                {g.files.length} copies, {formatBytes(g.files[0]!.size)} each
              </span>
            </div>
            <ul className="divide-y divide-line">
              {g.files.map((f) => {
                const on = selected.has(f.path);
                // At least one copy stays, so the last one can't be picked.
                const last = !on && g.files.every((x) => x === f || selected.has(x.path));
                return (
                  <li key={f.path} className="flex items-center gap-1 pl-3 pr-1.5">
                    <label className={`flex min-w-0 flex-1 items-center gap-2.5 py-2 ${last ? "" : "cursor-pointer"}`}>
                      <input type="checkbox" className="h-4 w-4 shrink-0 accent-accent" checked={on} disabled={last || deleting} onChange={() => setSelected((s) => toggle(s, g, f.path))} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{f.name}</span>
                        <span className="block truncate text-xs text-ink-3" title={parentOf(f.path).slice(1)}>
                          {last && <span className="font-medium text-ink-2">Stays · </span>}
                          {f.modifiedAt ? `${formatDate(f.modifiedAt)} · ` : ""}
                          {parentOf(f.path).slice(1)}
                        </span>
                      </span>
                    </label>
                    <IconButton label={`Show ${f.name} in its folder`} onClick={() => onShowFolder(parentOf(f.path))}>
                      <FolderOpen size={15} />
                    </IconButton>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {more && (loaded.length >= 20 || !running) && (
          <Button className="w-full" onClick={() => void loadMore()}>
            Show more
          </Button>
        )}
      </div>
    </Modal>
  );
}
