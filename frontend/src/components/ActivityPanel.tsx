import { useState } from "react";
import { AlertCircle, Check, ChevronDown, ChevronUp, Copy, FolderInput, Loader2, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { isFinished, useActivity, type Activity } from "../lib/activity";
import { IconButton } from "./ui";

const ICON = { upload: Upload, copy: Copy, move: FolderInput, delete: Trash2, folder: FolderInput };

/** Bottom-right panel for uploads and copy/move/delete tasks. */
export function ActivityPanel() {
  const { items, dismiss, clearFinished } = useActivity();
  const [collapsed, setCollapsed] = useState(false);
  if (!items.length) return null;
  const active = items.filter((a) => !isFinished(a)).length;
  const failed = items.filter((a) => a.state === "error" || a.state === "conflict").length;
  const heading = active ? `${active} in progress` : failed ? `${failed} need${failed === 1 ? "s" : ""} attention` : "All done";
  return (
    <section className="fixed bottom-[calc(0.75rem+env(safe-area-inset-bottom))] right-3 z-50 w-[min(24rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-line bg-surface shadow-pop" aria-label="Activity">
      <header className="flex h-11 items-center gap-2 border-b border-line pl-4 pr-2">
        <p className="text-[13.5px] font-medium" aria-live="polite">
          {heading}
        </p>
        <div className="ml-auto flex items-center">
          {items.some(isFinished) && (
            <button className="rounded-md px-2 py-1 text-xs text-ink-2 hover:bg-surface-2 hover:text-ink" onClick={clearFinished}>
              Clear finished
            </button>
          )}
          <IconButton label={collapsed ? "Expand" : "Collapse"} onClick={() => setCollapsed((c) => !c)}>
            {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </IconButton>
        </div>
      </header>
      {!collapsed && (
        <ul className="max-h-72 overflow-y-auto">
          {items.map((a) => (
            <Row key={a.key} a={a} onDismiss={() => dismiss(a.key)} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Row({ a, onDismiss }: { a: Activity; onDismiss: () => void }) {
  const Icon = ICON[a.kind];
  const status =
    a.state === "queued"
      ? "Waiting"
      : a.state === "running"
        ? a.transfer
          ? a.transfer
          : a.progress !== null
            ? `${Math.round(a.progress * 100)}%`
            : "Working…"
        : a.state === "saving"
          ? `Saving to NAS…${a.progress ? ` ${Math.round(a.progress * 100)}%` : ""}`
          : a.state === "verifying"
            ? "Checking the copy on the NAS…"
            : a.state === "done"
            ? "Done"
            : a.state === "cancelled"
              ? "Cancelled"
              : (a.error ?? "Failed");
  const bad = a.state === "error" || a.state === "conflict";
  return (
    <li className="border-b border-line px-4 py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <span className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${bad ? "bg-danger-soft text-danger" : "bg-surface-2 text-ink-2"}`}>
          {a.state === "done" ? <Check size={15} /> : bad ? <AlertCircle size={15} /> : a.state === "saving" || a.state === "verifying" ? <Loader2 size={15} className="animate-spin" /> : <Icon size={15} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] text-ink" title={a.title}>
            {a.title}
          </p>
          <p className={`truncate text-xs ${bad ? "text-danger" : "text-ink-3"}`} title={a.detail}>
            {status}
            {a.detail && !bad && a.state !== "done" && !a.transfer ? `, ${a.detail}` : ""}
          </p>
        </div>
        {a.retry && (
          <button className="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-accent hover:bg-accent-soft" onClick={a.retry}>
            {a.state === "conflict" ? "Replace" : <RotateCcw size={14} aria-label="Retry" />}
          </button>
        )}
        {a.cancel ? (
          <IconButton label={`Cancel ${a.title}`} onClick={a.cancel} className="h-7 w-7">
            <X size={15} />
          </IconButton>
        ) : (
          isFinished(a) && (
            <IconButton label={`Dismiss ${a.title}`} onClick={onDismiss} className="h-7 w-7">
              <X size={15} />
            </IconButton>
          )
        )}
      </div>
      {(a.state === "running" || a.state === "queued" || (a.state === "saving" && a.progress !== null)) && (
        <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-2" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={a.progress !== null ? Math.round(a.progress * 100) : undefined} aria-label={a.title}>
          <div className={`h-full rounded-full bg-accent transition-[width] ${a.progress === null ? "skeleton w-full" : ""}`} style={a.progress !== null ? { width: `${a.progress * 100}%` } : undefined} />
        </div>
      )}
    </li>
  );
}
