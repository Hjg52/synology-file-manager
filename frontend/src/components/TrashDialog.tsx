import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, RotateCcw, Trash2 } from "lucide-react";
import { endpoints, isLocked, type ApiError, type FileItem, type RestoreResult } from "../api/client";
import { useActivityActions } from "../lib/activity";
import { formatBytes, formatDate } from "../lib/format";
import { FileIcon } from "./FileIcon";
import { Modal } from "./Dialogs";
import { TrashTimer } from "./TrashTimer";
import { Button, LoadError, Notice, SkeletonRows } from "./ui";

const RECYCLE = "#recycle";

/** "/docs/#recycle/a/b.txt" -> "/docs/a/b.txt" */
const originalOf = (p: string) => p.replace(`/${RECYCLE}/`, "/").replace(new RegExp(`/${RECYCLE}$`), "");
const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

/**
 * Recently deleted: DSM's Recycle Bin (the #recycle folder of each shared
 * folder), shown together. Everything runs with your own DSM session, so DSM's
 * permissions apply; if an administrator keeps the Recycle Bin admin-only, it
 * simply doesn't show.
 */
export function TrashDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const activity = useActivityActions();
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

  const [restoring, setRestoring] = useState(false);
  const restore = async (items: FileItem[]) => {
    setMsg(undefined);
    mark(items, true);
    setRestoring(true);
    const results: RestoreResult[] = [];
    let stopped = "";
    try {
      // In small groups, so no request runs long.
      for (let i = 0; i < items.length; i += 10) results.push(...(await endpoints.trashRestore(items.slice(i, i + 10).map((x) => x.path))).results);
    } catch (e) {
      stopped = (e as ApiError).message;
    }
    setMsg({ ok: !stopped && results.every((r) => r.status !== "failed"), text: [restoreMessage(items, results), stopped].filter(Boolean).join(" ") });
    setRestoring(false);
    void qc.invalidateQueries({ queryKey: ["list"] });
    await refresh();
    mark(items, false);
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
        className={`min-w-0 flex-1 text-left pointer-coarse:min-h-10 ${item.isDir ? "hover:underline" : "cursor-default"}`}
        onClick={() => item.isDir && setAt(item.path)}
        disabled={!item.isDir}
        title={originalOf(item.path)}
      >
        <p className="truncate font-medium">{item.name}</p>
        <p className="truncate text-xs text-ink-3">
          from {parentOf(originalOf(item.path))}
          {!item.isDir && item.size !== undefined ? ` · ${formatBytes(item.size)}` : ""}
          {at === null && item.changedAt ? ` · deleted ${formatDate(item.changedAt)}` : ""}
        </p>
      </button>
      <Button size="sm" variant="ghost" className="shrink-0 pointer-coarse:min-w-10" aria-label={`Restore ${item.name}`} title="Restore" disabled={restoring} onClick={() => void restore([item])}>
        <RotateCcw size={14} />
      </Button>
      <Button size="sm" variant="ghost" className="shrink-0 pointer-coarse:min-w-10" aria-label={`Delete ${item.name} for good`} title="Delete for good" onClick={() => void purge([item], item.name)}>
        <Trash2 size={14} />
      </Button>
    </li>
  );

  return (
    <Modal title="Recently deleted" onClose={onClose} wide>
      <div className="space-y-3 pb-4 text-[13px]">
        {at === null ? (
          <p className="text-ink-2">Files you delete go to your NAS's Recycle Bin (if it's switched on for that shared folder). Restore puts them back where they were and never overwrites anything.</p>
        ) : (
          <button className="press inline-flex items-center gap-1 text-ink-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setAt(at.endsWith(`/${RECYCLE}`) || parentOf(at).endsWith(`/${RECYCLE}`) ? null : parentOf(at))}>
            <ChevronLeft size={14} /> Back
          </button>
        )}
        {at === null && <TrashTimer />}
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
                <span className="flex">
                  <Button size="sm" variant="ghost" disabled={restoring} onClick={() => void restore(g.items)}>
                    Restore all
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void purge(g.items, `everything deleted from ${g.share.slice(1)}`)}>
                    Empty
                  </Button>
                </span>
              </div>
              <ul className="divide-y divide-line rounded-lg border border-line">{g.items.map(row)}</ul>
            </section>
          ))}
        {at !== null && Boolean(inside.data?.items.length) && <ul className="divide-y divide-line rounded-lg border border-line">{inside.data?.items.map(row)}</ul>}
      </div>
    </Modal>
  );
}

/** What happened, in one or two sentences. */
export function restoreMessage(items: Pick<FileItem, "name" | "path">[], results: RestoreResult[]): string {
  const done = results.filter((r) => r.status !== "failed");
  const failed = results.filter((r) => r.status === "failed");
  const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  if (items.length === 1 && results.length === 1) {
    const r = results[0]!;
    if (r.status === "failed") return `Couldn't restore ${items[0]!.name}. ${r.message}`;
    const to = parentOf(r.to);
    if (r.status === "restored") return `Restored to ${to}.`;
    return nameOf(r.to) === items[0]!.name
      ? `Restored to ${to}. Files whose name was taken came back with a number added, like name-1.`
      : `Restored to ${to} as ${nameOf(r.to)}, because its old name is taken.`;
  }
  const parts: string[] = [];
  if (done.length) parts.push(`Restored ${done.length} ${done.length === 1 ? "item" : "items"}.`);
  if (done.some((r) => r.status === "renamed")) parts.push("Where a name was taken, the restored file has a number added, like name-1.");
  if (failed.length) parts.push(`${failed.length} couldn't be restored: ${[...new Set(failed.map((r) => r.message))].join(" ")}`);
  return parts.join(" ");
}
