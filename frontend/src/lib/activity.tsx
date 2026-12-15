import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, endpoints, putChunk } from "../api/client";

/**
 * Background work the user started: uploads and DSM tasks (copy, move,
 * delete). Lives above the browser page so it survives folder navigation.
 */

export type ActivityState = "queued" | "running" | "saving" | "done" | "error" | "conflict" | "cancelled";

export interface Activity {
  key: string;
  kind: "upload" | "copy" | "move" | "delete" | "folder";
  title: string;
  detail?: string;
  state: ActivityState;
  /** 0..1, or null when unknown. */
  progress: number | null;
  error?: string;
  cancel?: () => void;
  retry?: () => void;
  finishedAt?: number;
}

interface Ctx {
  items: Activity[];
  busy: boolean;
  upload: (dest: string, files: File[]) => void;
  runTask: (kind: "copy" | "move" | "delete", title: string, start: () => Promise<{ taskId: string }>) => Promise<boolean>;
  dismiss: (key: string) => void;
  clearFinished: () => void;
}

const ActivityContext = createContext<Ctx | null>(null);
const UPLOAD_CONCURRENCY = 2;
const CHUNK_RETRIES = 4;

let seq = 0;
const nextKey = () => `a${++seq}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function ActivityProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Activity[]>([]);
  const qc = useQueryClient();
  const queue = useRef<(() => Promise<void>)[]>([]);
  const running = useRef(0);

  const patch = useCallback((key: string, p: Partial<Activity>) => {
    const stamp = p.state === "done" || p.state === "cancelled" ? { finishedAt: Date.now() } : {};
    setItems((list) => list.map((a) => (a.key === key ? { ...a, ...p, ...stamp } : a)));
  }, []);
  const add = useCallback((a: Activity) => setItems((list) => [...list, a]), []);
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ["list"] }), [qc]);

  const pump = useCallback(() => {
    while (running.current < UPLOAD_CONCURRENCY && queue.current.length) {
      const job = queue.current.shift()!;
      running.current++;
      void job().finally(() => {
        running.current--;
        pump();
      });
    }
  }, []);

  const startUpload = useCallback(
    (key: string, dest: string, file: File, overwrite: boolean) => {
      const ctl = new AbortController();
      patch(key, { state: "queued", progress: 0, error: undefined, cancel: () => ctl.abort(), retry: undefined });
      queue.current.push(async () => {
        if (ctl.signal.aborted) return patch(key, { state: "cancelled", cancel: undefined });
        let id: string | null = null;
        try {
          patch(key, { state: "running" });
          const created = await endpoints.uploadCreate({ dest, name: file.name, size: file.size, mtime: file.lastModified || undefined, overwrite });
          id = created.id;
          const chunk = created.chunkSize;
          let offset = 0;
          while (offset < file.size) {
            const end = Math.min(offset + chunk, file.size);
            let attempt = 0;
            for (;;) {
              try {
                const st = await putChunk(id, offset, file.slice(offset, end), (n) => patch(key, { progress: (offset + n) / file.size }), ctl.signal);
                offset = st.received;
                break;
              } catch (e) {
                if ((e as Error).name === "AbortError" || (e instanceof ApiError && e.status && e.status !== 409 && e.status < 500 && e.code !== "INVALID_REQUEST")) throw e;
                if (++attempt > CHUNK_RETRIES) throw e;
                await sleep(1000 * 2 ** attempt);
                // Resume from wherever the server actually got to.
                offset = (await endpoints.uploadStatus(id)).received;
              }
            }
            patch(key, { progress: offset / file.size });
          }
          patch(key, { state: "saving", progress: null, cancel: undefined });
          await endpoints.uploadComplete(id);
          for (;;) {
            await sleep(800);
            const st = await endpoints.uploadStatus(id);
            if (st.state === "done") break;
            if (st.state === "error") throw new ApiError(st.error?.code ?? "INTERNAL", st.error?.message ?? "Upload failed.", 500);
          }
          patch(key, { state: "done", progress: 1, cancel: undefined });
          void refresh();
        } catch (e) {
          if ((e as Error).name === "AbortError") {
            if (id) void endpoints.uploadAbort(id).catch(() => undefined);
            return patch(key, { state: "cancelled", cancel: undefined });
          }
          const err = e as ApiError;
          if (err.code === "CONFLICT" && !overwrite) {
            return patch(key, {
              state: "conflict",
              cancel: undefined,
              error: "A file with this name already exists.",
              retry: () => startUpload(key, dest, file, true),
            });
          }
          patch(key, { state: "error", cancel: undefined, error: err.message, retry: () => startUpload(key, dest, file, overwrite) });
        }
      });
      pump();
    },
    [patch, pump, refresh],
  );

  const upload = useCallback(
    (dest: string, files: File[]) => {
      for (const f of files) {
        const key = nextKey();
        add({ key, kind: "upload", title: f.name, detail: `to ${dest}`, state: "queued", progress: 0 });
        startUpload(key, dest, f, false);
      }
    },
    [add, startUpload],
  );

  const runTask = useCallback(
    async (kind: "copy" | "move" | "delete", title: string, start: () => Promise<{ taskId: string }>) => {
      const key = nextKey();
      add({ key, kind, title, state: "running", progress: null });
      try {
        const { taskId } = await start();
        let cancelled = false;
        patch(key, {
          cancel: () => {
            cancelled = true;
            void endpoints.cancelTask(taskId).catch(() => undefined);
          },
        });
        for (;;) {
          await sleep(700);
          if (cancelled) {
            patch(key, { state: "cancelled", cancel: undefined });
            void refresh();
            return false;
          }
          const st = await endpoints.task(taskId);
          patch(key, { progress: st.progress || null, detail: st.current });
          if (st.finished) break;
        }
        patch(key, { state: "done", progress: 1, cancel: undefined, detail: undefined });
        void refresh();
        return true;
      } catch (e) {
        patch(key, { state: (e as ApiError).code === "CONFLICT" ? "conflict" : "error", cancel: undefined, error: (e as ApiError).message, detail: undefined });
        void refresh();
        return false;
      }
    },
    [add, patch, refresh],
  );

  const dismiss = useCallback((key: string) => setItems((l) => l.filter((a) => a.key !== key)), []);
  const clearFinished = useCallback(() => setItems((l) => l.filter((a) => !isFinished(a))), []);

  // Finished, successful work drops off by itself after a few seconds.
  const hasDone = items.some((a) => a.finishedAt);
  useEffect(() => {
    if (!hasDone) return;
    const t = setInterval(() => setItems((l) => l.filter((a) => !a.finishedAt || Date.now() - a.finishedAt < 6000)), 1000);
    return () => clearInterval(t);
  }, [hasDone]);

  const busy = items.some((a) => !isFinished(a));

  // Warn before closing the tab mid-upload.
  useEffect(() => {
    if (!busy) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [busy]);

  const value = useMemo(() => ({ items, busy, upload, runTask, dismiss, clearFinished }), [items, busy, upload, runTask, dismiss, clearFinished]);
  return <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>;
}

export const isFinished = (a: Activity) => a.state === "done" || a.state === "error" || a.state === "conflict" || a.state === "cancelled";

export function useActivity(): Ctx {
  const c = useContext(ActivityContext);
  if (!c) throw new Error("useActivity outside ActivityProvider");
  return c;
}
