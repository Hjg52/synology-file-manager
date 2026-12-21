import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, FolderOpen, Gauge, HardDrive, Search } from "lucide-react";
import { endpoints, isLocked, type FileItem } from "../api/client";
import { formatBytes } from "../lib/format";
import { Modal } from "./Dialogs";
import { Button, LoadError } from "./ui";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Measures one folder with DSM's DirSize; polls until done. Throws "cancelled" if stopped. */
async function measure(path: string, stopped: () => boolean): Promise<{ size: number; files: number }> {
  const { id } = await endpoints.measureStart(path);
  for (let wait = 300; ; wait = Math.min(wait * 1.5, 2000)) {
    if (stopped()) {
      await endpoints.measureCancel(id).catch(() => undefined);
      throw new Error("cancelled");
    }
    const st = await endpoints.measureStatus(id);
    if (st.finished) return st;
    await sleep(wait);
  }
}

/**
 * Storage overview: free space per volume, what takes the space in a shared
 * folder (measured on request, one folder at a time so the NAS's disks aren't
 * hammered), and the biggest files.
 */
export function StorageDialog({ onClose, onShowFolder }: { onClose: () => void; onShowFolder: (path: string) => void }) {
  const vols = useQuery({ queryKey: ["storage", "volumes"], queryFn: endpoints.storageVolumes });
  const shares = useQuery({ queryKey: ["shares"], queryFn: endpoints.shares });
  const open = (shares.data?.items ?? []).filter((s) => !isLocked(s));
  const [share, setShare] = useState<string>("");
  useEffect(() => {
    if (!share && open[0]) setShare(open[0].path);
  }, [open, share]);

  return (
    <Modal title="Storage" onClose={onClose} wide>
      <div className="space-y-6 pb-4 text-[13px]">
        <section aria-labelledby="st-vol">
          <h3 id="st-vol" className="mb-2 flex items-center gap-2 font-medium">
            <HardDrive size={15} /> Space on the NAS
          </h3>
          {vols.isLoading && <div className="skeleton h-10" />}
          {vols.isError && <LoadError what="the free space" onRetry={() => void vols.refetch()} />}
          {vols.data?.volumes.map((v, i) => {
            const used = v.total - v.free;
            const pct = v.total ? Math.round((used / v.total) * 100) : 0;
            return (
              <div key={i} className="mb-3">
                <div className="mb-1 flex justify-between text-ink-2">
                  <span className="truncate">{v.shares.join(", ")}</span>
                  <span className="tabular shrink-0">
                    {formatBytes(v.free)} free of {formatBytes(v.total)}
                  </span>
                </div>
                <div className="h-2.5 overflow-hidden rounded-full bg-surface-2" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${pct}% used`}>
                  <div className={`reveal-right h-full rounded-full ${pct >= 90 ? "bg-danger" : "bg-accent"}`} style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </section>

        {open.length > 0 && (
          <label className="flex items-center gap-2 text-ink-2">
            Shared folder
            <select className="h-8 pointer-coarse:h-11 flex-1 rounded-lg border border-line bg-surface px-2 text-ink" value={share} onChange={(e) => setShare(e.target.value)}>
              {open.map((s) => (
                <option key={s.path} value={s.path}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {share && <FolderSizes key={`f${share}`} share={share} onShowFolder={onShowFolder} />}
        {share && <BigFiles key={`b${share}`} share={share} onShowFolder={onShowFolder} />}
      </div>
    </Modal>
  );
}

function FolderSizes({ share, onShowFolder }: { share: string; onShowFolder: (path: string) => void }) {
  const [rows, setRows] = useState<{ item: FileItem; size?: number; files?: number; failed?: boolean }[] | null>(null);
  const [running, setRunning] = useState(false);
  const stop = useRef(false);
  useEffect(() => () => void (stop.current = true), []);

  const run = async () => {
    stop.current = false;
    setRunning(true);
    try {
      const list = await endpoints.list({ path: share, limit: 500, sortBy: "name", sortDir: "asc" });
      // Locked folders are left out: measuring one would reveal how big it is.
      const dirs = list.items.filter((i) => i.isDir && !isLocked(i));
      const r: NonNullable<typeof rows> = dirs.map((item) => ({ item }));
      setRows([...r]);
      for (const row of r) {
        if (stop.current) break;
        try {
          Object.assign(row, await measure(row.item.path, () => stop.current));
        } catch (e) {
          if ((e as Error).message === "cancelled") break;
          row.failed = true;
        }
        setRows([...r].sort((a, b) => (b.size ?? -1) - (a.size ?? -1)));
      }
    } finally {
      setRunning(false);
    }
  };

  const max = Math.max(1, ...(rows ?? []).map((r) => r.size ?? 0));
  return (
    <section aria-labelledby="st-fold">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 id="st-fold" className="flex items-center gap-2 font-medium">
          <Gauge size={15} /> Biggest folders
        </h3>
        {running ? (
          <Button size="sm" variant="ghost" onClick={() => (stop.current = true)}>
            Stop
          </Button>
        ) : (
          <Button size="sm" onClick={() => void run()}>
            {rows ? "Measure again" : "Measure"}
          </Button>
        )}
      </div>
      {!rows && <p className="text-ink-3">Adds up every folder at the top of this shared folder. Large folders can take a few minutes; the NAS does the counting.</p>}
      {rows?.length === 0 && <p className="text-ink-3">No folders here.</p>}
      <ul className="space-y-1.5">
        {rows?.map((r) => (
          <li key={r.item.path}>
            <button className="w-full rounded-md px-1 py-0.5 text-left pointer-coarse:py-2 hover:bg-surface-2" onClick={() => onShowFolder(r.item.path)}>
              <div className="flex justify-between gap-2">
                <span className="truncate">{r.item.name}</span>
                <span className="tabular shrink-0 text-ink-2">{r.failed ? "Couldn't measure" : r.size === undefined ? (running ? "…" : "") : formatBytes(r.size)}</span>
              </div>
              <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-surface-2">
                <div className="h-full rounded-full bg-accent/70 transition-[width] duration-300" style={{ width: `${((r.size ?? 0) / max) * 100}%` }} />
              </div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function BigFiles({ share, onShowFolder }: { share: string; onShowFolder: (path: string) => void }) {
  const [minMb, setMinMb] = useState(100);
  const [items, setItems] = useState<FileItem[] | null>(null);
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const run = async () => {
    setRunning(true);
    setNote(null);
    try {
      const { id } = await endpoints.bigStart(share, minMb);
      if (!id) return setNote("Files in encrypted folders aren't included.");
      for (let wait = 500; alive.current; wait = Math.min(wait * 1.5, 3000)) {
        const r = await endpoints.bigStatus(id);
        setItems(r.items);
        if (r.finished) break;
        await sleep(wait);
      }
    } catch {
      setNote("The search didn't work. Try again.");
    } finally {
      setRunning(false);
    }
  };

  const parent = (p: string) => p.slice(0, p.lastIndexOf("/"));
  return (
    <section aria-labelledby="st-big">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 id="st-big" className="flex items-center gap-2 font-medium">
          <Search size={15} /> Biggest files
        </h3>
        <div className="flex items-center gap-2">
          <select className="h-8 pointer-coarse:h-11 rounded-lg border border-line bg-surface px-2 text-ink" value={minMb} onChange={(e) => setMinMb(Number(e.target.value))} aria-label="Smallest size to list">
            {[50, 100, 500, 1024, 4096].map((n) => (
              <option key={n} value={n}>
                over {n >= 1024 ? `${n / 1024} GB` : `${n} MB`}
              </option>
            ))}
          </select>
          <Button size="sm" loading={running} onClick={() => void run()}>
            Find
          </Button>
        </div>
      </div>
      {note && <p className="text-ink-3">{note}</p>}
      {items && items.length === 0 && !running && <p className="text-ink-3">No files that big.</p>}
      <ul className="divide-y divide-line">
        {items?.map((f) => (
          <li key={f.path} className="flex items-center gap-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="truncate">{f.name}</p>
              <p className="tabular text-xs text-ink-3">{formatBytes(f.size)}</p>
            </div>
            <button className="press inline-flex items-center justify-center rounded-md p-1.5 text-ink-2 pointer-coarse:h-11 pointer-coarse:w-11 hover:bg-surface-2 hover:text-ink" onClick={() => onShowFolder(parent(f.path))} aria-label={`Show ${f.name} in its folder`} title="Show in folder">
              <FolderOpen size={15} />
            </button>
            <a className="press inline-flex items-center justify-center rounded-md p-1.5 text-ink-2 pointer-coarse:h-11 pointer-coarse:w-11 hover:bg-surface-2 hover:text-ink" href={endpoints.downloadUrl(f.ref)} aria-label={`Download ${f.name}`} title="Download">
              <Download size={15} />
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
