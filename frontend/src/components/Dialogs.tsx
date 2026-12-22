import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Folder, HardDrive, X } from "lucide-react";
import { ApiError, endpoints } from "../api/client";
import { pathCrumbs } from "../lib/format";
import { Button, IconButton, Input, SkeletonRows } from "./ui";

/** Accessible modal: focus moves in, Esc closes, background is inert to clicks. */
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  // Callers often pass a new onClose each render. Keep it in a ref so focus is
  // only moved in once, when the dialog opens: re-running this on every
  // keystroke sent focus back to the first field (seen on iPhone, TD-034).
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[autofocus], input, button:not([data-close])");
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      prev?.focus?.();
    };
  }, []);
  return (
    <div className="fade-in fixed inset-0 z-[60] flex items-end justify-center bg-black/40 p-0 pb-[env(safe-area-inset-bottom)] sm:items-center sm:p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        className={`dialog-in flex max-h-[90dvh] w-full flex-col rounded-t-2xl border border-line bg-surface shadow-pop sm:rounded-2xl ${wide ? "sm:max-w-lg" : "sm:max-w-sm"}`}
      >
        <div className="flex items-center justify-between px-5 pb-2 pt-4">
          <h2 id={id} className="text-[15px] font-semibold">
            {title}
          </h2>
          <IconButton label="Close" onClick={onClose} data-close>
            <X size={17} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-2">{children}</div>
        {footer && <div className="flex justify-end gap-2 px-5 pb-5 pt-3 max-sm:*:flex-1">{footer}</div>}
      </div>
    </div>
  );
}

/** One-field form for "New folder" and "Rename". Shows DSM's error inline. */
export function NameDialog({
  title,
  label,
  initial = "",
  action,
  onSubmit,
  onClose,
}: {
  title: string;
  label: string;
  initial?: string;
  action: string;
  onSubmit: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const inputId = useId();
  useEffect(() => {
    // Select the name without its extension, like a desktop file manager.
    const el = ref.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }, [initial]);
  const local = validateName(name);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (local || name === initial) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(name);
      onClose();
    } catch (err) {
      setError((err as ApiError).message);
      setBusy(false);
    }
  }
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 pb-3" noValidate>
        <label htmlFor={inputId} className="block text-[13px] font-medium text-ink-2">
          {label}
        </label>
        <Input id={inputId} ref={ref} value={name} onChange={(e) => (setName(e.target.value), setError(null))} autoComplete="off" spellCheck={false} aria-invalid={Boolean(error || (name && local))} />
        {(error || (name && local)) && (
          <p className="text-[13px] text-danger" role="alert">
            {error ?? local}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={Boolean(local) || name === initial}>
            {action}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function validateName(n: string): string | null {
  if (!n.trim()) return "Enter a name.";
  if (n !== n.trim()) return "Names can't start or end with a space.";
  if (n === "." || n === "..") return "That name isn't allowed.";
  if (/[/\\]/.test(n)) return "Names can't contain / or \\.";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(n)) return "Names can't contain control characters.";
  if (n.length > 255) return "That name is too long.";
  return null;
}

export function ConfirmDialog({ title, children, action, danger, onConfirm, onClose }: { title: string; children: ReactNode; action: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={() => (onConfirm(), onClose())} autoFocus>
            {action}
          </Button>
        </>
      }
    >
      <div className="text-sm text-ink-2">{children}</div>
    </Modal>
  );
}

/**
 * Pick a destination folder for copy/move. Browses with the user's own DSM
 * session, so it only shows folders DSM lets them see.
 */
export function FolderPicker({ title, action, start, exclude, onPick, onClose, noun = "Destination" }: { title: string; action: string; start: string | null; exclude: string[]; onPick: (dest: string) => void; onClose: () => void; noun?: string }) {
  const [at, setAt] = useState<string | null>(start);
  const q = useQuery({
    queryKey: ["picker", at],
    queryFn: async () => (at === null ? endpoints.shares() : endpoints.list({ path: at, sortBy: "name", sortDir: "asc", limit: 1000 })),
  });
  // Locked folders can't be a destination (and have no real path to offer).
  const folders = (q.data?.items ?? []).filter((i) => i.isDir && i.lock?.state !== "locked");
  const blocked = (p: string) => exclude.some((x) => p === x || p.startsWith(x + "/"));
  const up = at === null ? null : at.lastIndexOf("/") > 0 ? at.slice(0, at.lastIndexOf("/")) : null;
  return (
    <Modal
      title={title}
      onClose={onClose}
      wide
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={at === null || blocked(at)} onClick={() => at && (onPick(at), onClose())}>
            {action}
          </Button>
        </>
      }
    >
      <div className="mb-2 flex min-h-8 items-center gap-1 text-[13px]">
        <IconButton label="Up one level" disabled={at === null} onClick={() => setAt(up)}>
          <ChevronLeft size={16} />
        </IconButton>
        <button className="shrink-0 rounded px-1 text-ink-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setAt(null)}>
          All folders
        </button>
        {at &&
          pathCrumbs(at).map((c) => (
            <span key={c.path} className="flex min-w-0 items-center">
              <ChevronRight size={13} className="shrink-0 text-ink-3" aria-hidden />
              <button className="truncate rounded px-1 text-ink-2 hover:text-ink pointer-coarse:min-h-11" onClick={() => setAt(c.path)}>
                {c.name}
              </button>
            </span>
          ))}
      </div>
      <ul className="h-72 overflow-y-auto rounded-lg border border-line" aria-label="Folders">
        {q.isLoading && (
          <li className="p-2">
            <SkeletonRows rows={4} />
          </li>
        )}
        {q.error && <li className="p-3 text-[13px] text-danger">{(q.error as ApiError).message}</li>}
        {!q.isLoading && !q.error && folders.length === 0 && <li className="p-3 text-[13px] text-ink-3">No folders here.</li>}
        {folders.map((f) => (
          <li key={f.path}>
            <button
              className="flex h-10 w-full items-center gap-2.5 border-b transition-colors pointer-coarse:h-12 border-line px-3 text-left text-[13.5px] last:border-b-0 hover:bg-surface-2 disabled:opacity-40"
              disabled={blocked(f.path)}
              onClick={() => setAt(f.path)}
            >
              {at === null ? <HardDrive size={15} className="shrink-0 text-ink-3" /> : <Folder size={15} className="shrink-0 text-accent" />}
              <span className="truncate">{f.name}</span>
              <ChevronRight size={14} className="ml-auto shrink-0 text-ink-3" aria-hidden />
            </button>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-ink-3">{at ? `${noun}: ${at}` : "Choose a shared folder, then the folder inside it."}</p>
    </Modal>
  );
}
