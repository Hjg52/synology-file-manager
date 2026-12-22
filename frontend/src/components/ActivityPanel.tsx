import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, ChevronDown, ChevronUp, Copy, FolderInput, Loader2, RotateCcw, Trash2, Upload, X } from "lucide-react";
import { isFinished, useActivity, type Activity } from "../lib/activity";
import { pulse } from "../lib/motion";
import { Collapse, IconSwap } from "./motion";
import { IconButton } from "./ui";

const ICON = { upload: Upload, copy: Copy, move: FolderInput, delete: Trash2, folder: FolderInput };

/** Bottom-right panel for uploads and copy/move/delete tasks. Under menus and dialogs (z-50): above them it took the taps meant for a phone's menu sheet. `lifted`: phones have a button or toolbar below it. */
export function ActivityPanel({ lifted = false }: { lifted?: boolean }) {
  const { items, dismiss, clearFinished } = useActivity();
  const [collapsed, setCollapsed] = useState(false);
  // Lists leave room at their end (`.list-end`), so the panel never sits on the last rows' buttons for good.
  const open = items.length > 0;
  useEffect(() => {
    if (!open) return;
    document.documentElement.dataset.activity = collapsed ? "collapsed" : "open";
    return () => void delete document.documentElement.dataset.activity;
  }, [open, collapsed]);
  if (!open) return null;
  const active = items.filter((a) => !isFinished(a)).length;
  const failed = items.filter((a) => a.state === "error" || a.state === "conflict").length;
  const heading = active ? `${active} in progress` : failed ? `${failed} need${failed === 1 ? "s" : ""} attention` : items.every((a) => a.state === "cancelled") ? "Cancelled" : "All done";
  return (
    <section
      className={`reveal-up fixed bottom-[calc(0.75rem+env(safe-area-inset-bottom))] right-3 z-45 w-[min(24rem,calc(100vw-1.5rem))] overflow-hidden rounded-xl border border-line bg-surface shadow-pop ${lifted ? "max-sm:bottom-[calc(6.25rem+env(safe-area-inset-bottom))]" : ""}`}
      aria-label="Activity"
    >
      <header className="flex h-11 items-center gap-2 border-b border-line pl-4 pr-2">
        <p className="text-[13.5px] font-medium" aria-live="polite">
          {heading}
        </p>
        <div className="ml-auto flex items-center">
          {items.some(isFinished) && (
            <button className="press rounded-md px-2 py-1 text-xs text-ink-2 pointer-coarse:min-h-11 hover:bg-surface-2 hover:text-ink" onClick={clearFinished}>
              Clear finished
            </button>
          )}
          <IconButton label={collapsed ? "Expand" : "Collapse"} aria-expanded={!collapsed} aria-controls="activity-list" onClick={() => setCollapsed((c) => !c)}>
            <IconSwap show={collapsed ? "up" : "down"} icons={{ up: <ChevronUp size={16} />, down: <ChevronDown size={16} /> }} />
          </IconButton>
        </div>
      </header>
      <Collapse open={!collapsed} id="activity-list">
        <ul className="max-h-72 overflow-y-auto">
          {items.map((a) => (
            <Row key={a.key} a={a} onDismiss={() => dismiss(a.key)} />
          ))}
        </ul>
      </Collapse>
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
  const done = a.state === "done";
  // Pulse only when the NAS has reported success, never while it is still working.
  const badge = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (done) pulse(badge.current);
  }, [done]);
  const icon = done ? "done" : bad ? "bad" : a.state === "saving" || a.state === "verifying" ? "wait" : "work";
  return (
    <li className="border-b border-line px-4 py-2.5 last:border-b-0">
      <div className="flex items-center gap-3">
        <span ref={badge} className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${bad ? "bg-danger-soft text-danger" : done ? "bg-accent-soft text-ok" : "bg-surface-2 text-ink-2"}`}>
          <IconSwap
            show={icon}
            icons={{
              work: <Icon size={15} />,
              wait: icon === "wait" ? <Loader2 size={15} className="animate-spin" /> : null,
              done: <Check size={15} />,
              bad: <AlertCircle size={15} />,
            }}
          />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] text-ink" title={a.title}>
            {a.title}
          </p>
          {/* Errors wrap: a cut-off reason can't be read on a phone, where there is no hover. */}
          <p className={`text-xs ${bad ? "break-words text-danger" : "truncate text-ink-3"}`} title={a.detail}>
            {status}
            {a.detail && !bad && a.state !== "done" && !a.transfer ? `, ${a.detail}` : ""}
          </p>
          {(a.replace || a.addAsWell) && (
            <div className="-ml-2 mt-1 flex gap-1">
              {a.replace && <Choice label="Replace" title={a.title} onClick={a.replace} />}
              {a.addAsWell && <Choice label="Add as well" title={a.title} onClick={a.addAsWell} />}
            </div>
          )}
        </div>
        {a.retry && (
          <button className="press inline-flex shrink-0 items-center justify-center rounded-md px-2 py-1 text-xs font-medium text-accent pointer-coarse:h-11 pointer-coarse:min-w-11 hover:bg-accent-soft" onClick={a.retry}>
            <RotateCcw size={14} aria-label="Retry" />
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
          <div className={`h-full rounded-full bg-accent transition-[width] duration-300 ${a.progress === null ? "skeleton w-full" : ""}`} style={a.progress !== null ? { width: `${a.progress * 100}%` } : undefined} />
        </div>
      )}
    </li>
  );
}

function Choice({ label, title, onClick }: { label: string; title: string; onClick: () => void }) {
  return (
    <button className="press rounded-md px-2 py-1 text-xs font-medium text-accent pointer-coarse:min-h-11 hover:bg-accent-soft" aria-label={`${label}: ${title}`} onClick={onClick}>
      {label}
    </button>
  );
}
