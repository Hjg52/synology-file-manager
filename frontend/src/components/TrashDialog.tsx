import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, RotateCcw, Trash2 } from "lucide-react";
import { endpoints, isLocked, type FileItem } from "../api/client";
import { useActivity } from "../lib/activity";
import { formatBytes } from "../lib/format";
import { FileIcon } from "./FileIcon";
import { Modal } from "./Dialogs";
import { Button, LoadError, Notice, SkeletonRows } from "./ui";

const RECYCLE = "#recycle";

/** "/docs/#recycle/a/b.txt" -> "/docs/a/b.txt" */
const originalOf = (p: string) => p.replace(`/${RECYCLE}/`, "/").replace(new RegExp(`/${RECYCLE}$`), "");
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

/**
 * Recently deleted: DSM's Recycle Bin (the #recycle folder of each shared
 * folder), shown together. Everything goes through the normal list / move /
 * delete routes with your own DSM session, so DSM's permissions apply; if an
 * administrator keeps the Recycle Bin admin-only, it simply doesn't show.
 */
export function TrashDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const activity = useActivity();
  const [at, setAt] = useState<string | null>(null); // a folder inside a #recycle, or null = overview
  const [msg, setMsg] = useState<{ ok: boolean; text: string }>();
  /** Items with a restore or delete still running on the NAS. */
  const [busy, setBusy] = useState<Set<string>>(() => new Set());
  const mark = (items: FileItem[], on: boolean) =>
    setBusy((b) => {
      const next = new Set(b);
      for (const i of items) on ? next.add(i.path) : next.delete(i.path);
      return next;
    });

  const overview = useQuery({
    queryKey: ["trash", "overview"],
    queryFn: async () => {
      const shares = (await endpoints.shares()).items.filter((s) => !isLocked(s));
      const out: { share: string; items: FileItem[] }[] = [];
      for (const s of shares) {
        try {
          const l = await endpoints.list({ path: `${s.path}/${RECYCLE}`, sortBy: "mtime", sortDir: "desc", limit: 500 });
          if (l.items.length) out.push({ share: s.path, items: l.items });
        } catch {
          /* no Recycle Bin here, or not allowed to see it */
        }
      }
      return out;
    },
    enabled: at === null,
  });
  const inside = useQuery({
    queryKey: ["trash", "in", at],
    queryFn: () => endpoints.list({ path: at!, sortBy: "name", sortDir: "asc", limit: 500 }),
    enabled: at !== null,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["trash"] });

  const restore = async (item: FileItem) => {
    setMsg(undefined);
    const dest = parentOf(originalOf(item.path));
    mark([item], true);
    const ok = await activity.runTask("move", `Restore ${item.name}`, () => endpoints.transfer({ paths: [item.path], dest, mode: "move", overwrite: false }));
    setMsg(ok ? { ok, text: `Restored to ${dest}.` } : { ok, text: `Couldn't restore ${item.name}. Its folder may be gone, or something with that name is already there.` });
    await refresh();
    mark([item], false);
  };
  const purge = async (items: FileItem[], what: string) => {
    if (!window.confirm(`Delete ${what} for good? This can't be undone.`)) return;
    setMsg(undefined);
    mark(items, true);
    const ok = await activity.runTask("delete", `Delete ${what} for good`, () => endpoints.remove(items.map((i) => i.path)));
    if (!ok) setMsg({ ok, text: `Not everything was deleted. ${items.length === 1 ? "It" : "What's left"} is still listed here.` });
    await refresh();
    mark(items, false);
  };

  const row = (item: FileItem) => (
    <li key={item.path} className={`flex items-center gap-2.5 px-3 py-2 transition-opacity ${busy.has(item.path) ? "pointer-events-none opacity-45" : ""}`} aria-busy={busy.has(item.path)} inert={busy.has(item.path)}>
      <FileIcon name={item.name} isDir={item.isDir} size="sm" />
      <button
        className={`min-w-0 flex-1 text-left ${item.isDir ? "hover:underline" : "cursor-default"}`}
        onClick={() => item.isDir && setAt(item.path)}
        disabled={!item.isDir}
        title={originalOf(item.path)}
      >
        <p className="truncate font-medium">{item.name}</p>
        <p className="truncate text-xs text-ink-3">
          from {parentOf(originalOf(item.path))}
          {!item.isDir && item.size !== undefined ? ` · ${formatBytes(item.size)}` : ""}
        </p>
      </button>
      <Button size="sm" variant="ghost" aria-label={`Restore ${item.name}`} title="Restore" onClick={() => void restore(item)}>
        <RotateCcw size={14} />
      </Button>
      <Button size="sm" variant="ghost" aria-label={`Delete ${item.name} for good`} title="Delete for good" onClick={() => void purge([item], item.name)}>
        <Trash2 size={14} />
      </Button>
    </li>
  );

  return (
    <Modal title="Recently deleted" onClose={onClose} wide>
      <div className="space-y-3 pb-4 text-[13px]">
        {at === null ? (
          <p className="text-ink-2">Files you delete go to your NAS's Recycle Bin (if it's switched on for that shared folder). Restore puts them back where they were.</p>
        ) : (
          <button className="press inline-flex items-center gap-1 text-ink-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setAt(at.endsWith(`/${RECYCLE}`) || parentOf(at).endsWith(`/${RECYCLE}`) ? null : parentOf(at))}>
            <ChevronLeft size={14} /> Back
          </button>
        )}
        {msg && <Notice tone={msg.ok ? "info" : "danger"} title={msg.text} />}
        {(overview.isLoading || inside.isLoading) && <SkeletonRows />}
        {at === null && overview.isError && !overview.data && <LoadError what="deleted items" onRetry={() => void overview.refetch()} />}
        {at !== null && inside.isError && <LoadError what="this folder" onRetry={() => void inside.refetch()} />}
        {at !== null && inside.data?.items.length === 0 && <p className="text-ink-3">This folder is empty.</p>}
        {at === null && overview.data?.length === 0 && <p className="text-ink-3">Nothing here. Either nothing has been deleted, or the Recycle Bin is off for your shared folders.</p>}
        {at === null &&
          overview.data?.map((g) => (
            <section key={g.share}>
              <div className="mb-1 flex items-center justify-between">
                <h3 className="font-medium">{g.share.slice(1)}</h3>
                <Button size="sm" variant="ghost" onClick={() => void purge(g.items, `everything deleted from ${g.share.slice(1)}`)}>
                  Empty
                </Button>
              </div>
              <ul className="divide-y divide-line rounded-lg border border-line">{g.items.map(row)}</ul>
            </section>
          ))}
        {at !== null && Boolean(inside.data?.items.length) && <ul className="divide-y divide-line rounded-lg border border-line">{inside.data?.items.map(row)}</ul>}
      </div>
    </Modal>
  );
}
