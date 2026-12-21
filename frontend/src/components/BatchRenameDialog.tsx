import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { endpoints, type ApiError, type FileItem, type RenameResult } from "../api/client";
import { buildNames, parseStart, TOKENS } from "../lib/rename";
import { Modal } from "./Dialogs";
import { Button, Field, Input, Notice } from "./ui";

export const MAX_BATCH = 500;
/** Sent in small groups: progress shows, and no request runs long. */
const APPLY_CHUNK = 25;

/**
 * Rename many files with a pattern. Every change of the pattern is checked by
 * the server without touching anything; only Apply renames, and only the files
 * the preview marked as fine.
 */
export function BatchRenameDialog({ items, onRenamed, onClose }: { items: FileItem[]; onRenamed: () => void; onClose: () => void }) {
  const qc = useQueryClient();
  const files = useMemo(() => items.filter((i) => !i.isDir), [items]);
  const folders = items.length - files.length;
  const [pattern, setPattern] = useState("{name} {n}");
  const [start, setStart] = useState("001");
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ renamed: number; failed: { name: string; message: string }[]; error?: string } | null>(null);
  const patternRef = useRef<HTMLInputElement>(null);
  const ids = { pattern: useId(), start: useId() };

  const startOk = parseStart(start) !== null;
  const names = useMemo(() => buildNames(files, pattern, start), [files, pattern, start]);
  const checked = useDebounced(names, 300);
  const tooMany = files.length > MAX_BATCH;
  const check = useQuery({
    queryKey: ["rename-preview", checked],
    queryFn: () => endpoints.renameBatch(files.map((f, i) => ({ path: f.path, name: checked[i] ?? "" })), true),
    enabled: files.length > 0 && !tooMany && startOk && progress === null && !result,
    // Always ask again: the folder may have changed.
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  // Only a finished check of exactly these names may be applied.
  const verdict = checked === names && startOk && !check.isFetching ? check.data?.results : undefined;
  const ok = verdict?.flatMap((r, i) => (r.status === "ok" ? [i] : [])) ?? [];
  const skipped = verdict ? files.length - ok.length : 0;

  const insert = (token: string) => {
    const el = patternRef.current;
    const a = el?.selectionStart ?? pattern.length;
    const b = el?.selectionEnd ?? pattern.length;
    setPattern(pattern.slice(0, a) + token + pattern.slice(b));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(a + token.length, a + token.length);
    });
  };

  const apply = async () => {
    const todo = ok.map((i) => ({ path: files[i]!.path, name: names[i]!, old: files[i]!.name }));
    if (!todo.length) return;
    let renamed = 0;
    const failed: { name: string; message: string }[] = [];
    let error: string | undefined;
    setProgress(0);
    try {
      for (let i = 0; i < todo.length; i += APPLY_CHUNK) {
        const part = todo.slice(i, i + APPLY_CHUNK);
        const { results } = await endpoints.renameBatch(part.map(({ path, name }) => ({ path, name })), false);
        results.forEach((r, n) => (r.status === "renamed" ? renamed++ : failed.push({ name: part[n]!.old, message: r.message ?? "Skipped." })));
        setProgress(Math.min(1, (i + part.length) / todo.length));
      }
    } catch (e) {
      error = (e as ApiError).message;
    }
    setProgress(null);
    setResult({ renamed, failed, error });
    for (const key of ["list", "favourites", "recents"]) void qc.invalidateQueries({ queryKey: [key] });
    onRenamed();
  };

  if (result) {
    return (
      <Modal title="Rename files" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
        <div className="space-y-3 text-sm" role="status">
          <p>{count(result.renamed)} renamed.</p>
          {result.error && <Notice tone="danger" title="It stopped before the end">{result.error} The list shows which files have their new name.</Notice>}
          {result.failed.length > 0 && (
            <>
              <p className="text-ink-2">{count(result.failed.length)} kept the old name:</p>
              <ul className="max-h-48 space-y-1 overflow-y-auto text-[13px] text-ink-2">
                {result.failed.map((f) => (
                  <li key={f.name} className="break-words">
                    <span className="text-ink">{f.name}</span>: {f.message}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </Modal>
    );
  }

  const busy = progress !== null;
  return (
    <Modal
      title={`Rename ${count(files.length)}`}
      // Closing wouldn't stop a rename that is under way, so stay until it ends.
      onClose={() => !busy && onClose()}
      wide
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void apply()} loading={busy} disabled={!ok.length}>
            {busy ? `Renaming, ${Math.round(progress * 100)}%` : ok.length ? `Apply to ${count(ok.length)}` : "Apply"}
          </Button>
        </>
      }
    >
      {tooMany ? (
        <Notice tone="danger" title={`Choose up to ${MAX_BATCH} files at a time.`} />
      ) : files.length === 0 ? (
        <p className="text-sm text-ink-2">Only folders are selected. Rename folders one at a time.</p>
      ) : (
        <fieldset disabled={busy} className="space-y-3">
          <div className="flex gap-3">
            <div className="min-w-0 flex-1">
              <Field label="New name" htmlFor={ids.pattern}>
                <Input id={ids.pattern} ref={patternRef} value={pattern} onChange={(e) => setPattern(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
              </Field>
            </div>
            <div className="w-24 shrink-0">
              <Field label="Count from" htmlFor={ids.start}>
                <Input id={ids.start} value={start} onChange={(e) => setStart(e.target.value)} inputMode="numeric" autoComplete="off" aria-invalid={!startOk} />
              </Field>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Add to the name">
            {TOKENS.map((t) => (
              <Button key={t.token} type="button" size="sm" onClick={() => insert(t.token)}>
                {t.label}
              </Button>
            ))}
          </div>
          <p className="text-xs text-ink-3">
            Endings like .jpg stay as they are. Files are counted in the order shown.
            {folders > 0 ? ` ${folders} selected ${folders === 1 ? "folder is" : "folders are"} left out.` : ""}
          </p>
          {!startOk && <p className="text-[13px] text-danger" role="alert">Enter a whole number to count from.</p>}
          {check.error && <Notice tone="danger" title={(check.error as ApiError).message} />}
          <div>
            <p className="mb-1 text-[13px] text-ink-2" aria-live="polite">
              {verdict ? `Preview: ${count(ok.length)} will be renamed${skipped ? `, ${skipped} skipped` : ""}.` : check.error || !startOk ? "Preview" : "Checking names…"}
            </p>
            <ul className="max-h-64 divide-y divide-line overflow-y-auto rounded-lg border border-line text-[13px]" aria-label="Preview">
              {files.map((f, i) => {
                const r = verdict?.[i];
                const skip = r && r.status !== "ok";
                return (
                  <li key={f.path} className="px-3 py-1.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink-2" title={f.name}>{f.name}</span>
                      <ArrowRight size={13} className="shrink-0 text-ink-3" aria-label="becomes" />
                      <span className={`min-w-0 flex-1 truncate ${skip ? "text-ink-3 line-through" : "font-medium"}`} title={names[i] ?? ""}>{names[i] || "(no name)"}</span>
                    </div>
                    {skip && <p className="text-xs text-danger">Skipped: {reason(r, names[i] ?? null)}</p>}
                  </li>
                );
              })}
            </ul>
          </div>
        </fieldset>
      )}
    </Modal>
  );
}

const count = (n: number) => `${n} ${n === 1 ? "file" : "files"}`;

function reason(r: RenameResult, name: string | null): string {
  if (name === null) return "this file has no date.";
  if (r.status === "same") return "that is already its name.";
  if (r.status === "taken") return "that name is already taken.";
  return r.message ?? "can't be renamed.";
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
