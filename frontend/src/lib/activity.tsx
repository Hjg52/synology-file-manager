import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError, endpoints, putChunk } from "../api/client";
import { formatBytes } from "./format";
import { backoffMs, CHUNK_ATTEMPTS, CHUNKS_IN_FLIGHT, CHUNKS_PER_FILE, canGzip, chunksToSend, FILES_FINISHING_MAX, Gate, mayStartFile, formatEta, isCompressible, isRetryable, numberedName, prepareChunk, RateMeter, sleep, waitOnline } from "./transfer";

/**
 * Background work the user started: uploads and DSM tasks (copy, move,
 * delete). Lives above the browser page so it survives folder navigation.
 */

export type ActivityState = "queued" | "running" | "saving" | "verifying" | "done" | "error" | "conflict" | "cancelled";

export interface Activity {
  key: string;
  kind: "upload" | "copy" | "move" | "delete" | "folder";
  title: string;
  detail?: string;
  state: ActivityState;
  /** 0..1, or null when unknown. */
  progress: number | null;
  /** Uploads: "1.2 GB of 7.7 GB, 11 MB/s, 9 min left". */
  transfer?: string;
  error?: string;
  cancel?: () => void;
  retry?: () => void;
  /** Uploads whose name is taken: overwrite it (files only), or keep both under a numbered name. */
  replace?: () => void;
  addAsWell?: () => void;
  finishedAt?: number;
}

interface State {
  items: Activity[];
  busy: boolean;
}
interface Actions {
  upload: (dest: string, files: File[]) => void;
  runTask: (kind: "copy" | "move" | "delete", title: string, start: () => Promise<{ taskId: string }>) => Promise<boolean>;
  dismiss: (key: string) => void;
  clearFinished: () => void;
}

// Two contexts: progress changes several times a second, the actions never do.
// A component that only starts work isn't re-rendered by its progress.
const StateContext = createContext<State | null>(null);
const ActionsContext = createContext<Actions | null>(null);

let seq = 0;
const nextKey = () => `a${++seq}`;

export function ActivityProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Activity[]>([]);
  const qc = useQueryClient();
  // Each job gets a `sent` callback to call once its bytes are all on the server.
  const queue = useRef<{ size: number; run: (sent: () => void) => Promise<void> }[]>([]);
  // Sizes of files sending data, and the count of files sent but still being saved/verified on the NAS.
  const sending = useRef(new Map<object, number>());
  const finishing = useRef(0);
  // Chunk requests are shared fairly across all files sending at once.
  const chunkGate = useRef(new Gate(CHUNKS_IN_FLIGHT)).current;

  const patch = useCallback((key: string, p: Partial<Activity>) => {
    const stamp = p.state === "done" || p.state === "cancelled" ? { finishedAt: Date.now() } : {};
    setItems((list) => list.map((a) => (a.key === key ? { ...a, ...p, ...stamp } : a)));
  }, []);
  const add = useCallback((a: Activity) => setItems((list) => [...list, a]), []);
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ["list"] }), [qc]);
  // Finished uploads share refreshes: one at a time, with a pause in between.
  // One per file restarted the listing over and over, on a NAS busy saving.
  const refreshing = useRef<{ again: boolean } | null>(null);
  const refreshSoon = useCallback(async () => {
    if (refreshing.current) return void (refreshing.current.again = true);
    const run = (refreshing.current = { again: false });
    try {
      do {
        run.again = false;
        await refresh();
        await sleep(REFRESH_GAP_MS);
      } while (run.again);
    } finally {
      refreshing.current = null;
    }
  }, [refresh]);

  const pump = useCallback(() => {
    // Files start in the order they were added; how many send at once depends on their sizes.
    while (queue.current.length && finishing.current < FILES_FINISHING_MAX && mayStartFile([...sending.current.values()], queue.current[0]!.size)) {
      const job = queue.current.shift()!;
      const slot = {};
      sending.current.set(slot, job.size);
      let phase: "sending" | "finishing" | "ended" = "sending";
      const sent = () => {
        if (phase !== "sending") return;
        phase = "finishing";
        sending.current.delete(slot);
        finishing.current++;
        pump();
      };
      void job.run(sent).finally(() => {
        if (phase === "sending") sending.current.delete(slot);
        else if (phase === "finishing") finishing.current--;
        phase = "ended";
        pump();
      });
    }
  }, []);

  // Where each unfinished upload will be saved, so two files here never aim for one name unasked.
  const targets = useRef(new Map<string, string>());
  const isTarget = useCallback((key: string, path: string) => [...targets.current].some(([k, p]) => k !== key && p === path), []);
  const start = useRef<(key: string, dest: string, file: File, opts?: StartOptions) => void>(() => undefined);

  /** The name is taken: let the user choose. `next` is the first number to try for "Add as well". */
  const offer = useCallback(
    (key: string, dest: string, file: File, error: string, { folder = false, name = file.name, next = 1 }: { folder?: boolean; name?: string; next?: number } = {}) => {
      const again = (message: string) => offer(key, dest, file, message, { folder, name, next });
      const replace = () => {
        if (isTarget(key, targetPath(dest, name))) return again("Another file with this name is still uploading. Wait for it to finish, or add this one as well.");
        start.current(key, dest, file, { name, next, overwrite: true });
      };
      const addAsWell = async () => {
        const ctl = new AbortController();
        patch(key, { ...cleared, state: "queued", progress: 0, cancel: () => ctl.abort() });
        try {
          for (let from = next; ; from += NUMBERS_PER_CHECK) {
            const names = Array.from({ length: NUMBERS_PER_CHECK }, (_, i) => numberedName(file.name, from + i));
            const { existing } = await withRetry(() => endpoints.uploadCheck({ dest, names }, ctl.signal), ctl.signal);
            const i = names.findIndex((n, k) => !existing[k] && !isTarget(key, targetPath(dest, n)));
            if (i >= 0) return start.current(key, dest, file, { name: names[i], next: from + i + 1 });
          }
        } catch (e) {
          if ((e as Error).name === "AbortError") return patch(key, { state: "cancelled", cancel: undefined });
          again((e as Error).message);
        }
      };
      patch(key, { ...cleared, state: "conflict", error, replace: folder ? undefined : replace, addAsWell: () => void addAsWell() });
    },
    [patch, isTarget],
  );

  const startUpload = useCallback(
    (key: string, dest: string, file: File, opts: StartOptions = {}) => {
      const { name = file.name, overwrite = false, next = 1 } = opts;
      const ctl = new AbortController();
      targets.current.set(key, targetPath(dest, name));
      patch(key, { ...cleared, title: name, state: "queued", progress: 0, cancel: () => ctl.abort() });
      queue.current.push({ size: file.size, run: async (sent) => {
        if (ctl.signal.aborted) {
          targets.current.delete(key);
          return patch(key, { state: "cancelled", cancel: undefined });
        }
        let id: string | null = null;
        try {
          patch(key, { state: "running" });
          // Picks up where an earlier attempt stopped (same file, folder and account), even after a reload.
          const created = await withRetry(() => endpoints.uploadCreate({ dest, name, size: file.size, mtime: file.lastModified || undefined, overwrite }), ctl.signal);
          id = created.id;
          const uploadId = id;
          const { chunkSize } = created;
          const todo = chunksToSend(file.size, chunkSize, created.doneChunks);
          let acked = created.received;
          const inFlight = new Map<number, number>();
          // Chunks waiting to be sent again after a temporary failure.
          let retrying = 0;
          const meter = new RateMeter();
          let lastPaint = 0;
          const paint = (force = false) => {
            const now = performance.now();
            if (!force && now - lastPaint < 250) return;
            lastPaint = now;
            let sent = acked;
            for (const n of inFlight.values()) sent += n;
            sent = Math.min(sent, file.size);
            const rate = meter.sample(sent);
            const parts = [`${formatBytes(sent)} of ${formatBytes(file.size)}`];
            if (rate) parts.push(`${formatBytes(rate)}/s`);
            const eta = formatEta(file.size - sent, rate);
            if (eta) parts.push(eta);
            if (retrying) parts.push(retryNote);
            patch(key, { progress: file.size ? sent / file.size : 1, transfer: parts.join(", ") });
          };
          paint(true);

          // Compress only types that usually shrink, and stop if the first chunks don't.
          let gzip = canGzip() && isCompressible(name);
          let gzipMisses = 0;
          const sendChunk = async (index: number) => {
            const offset = index * chunkSize;
            const blob = file.slice(offset, Math.min(offset + chunkSize, file.size));
            for (let attempt = 1; ; attempt++) {
              await waitOnline(ctl.signal);
              try {
                // Read and hash the chunk only once it may go, so waiting chunks hold no memory.
                await chunkGate.run(async () => {
                  const body = await prepareChunk(blob, { tryGzip: gzip && attempt === 1 });
                  if (gzip && !body.gzip && ++gzipMisses >= 2) gzip = false;
                  await putChunk(
                    uploadId,
                    offset,
                    body,
                    (loaded, total) => {
                      inFlight.set(index, total ? (loaded / total) * blob.size : 0);
                      paint();
                    },
                    ctl.signal,
                  );
                }, ctl.signal);
                inFlight.delete(index);
                acked += blob.size;
                paint();
                return;
              } catch (e) {
                inFlight.delete(index);
                if (!isRetryable(e) || attempt >= CHUNK_ATTEMPTS) throw e;
                retrying++;
                paint(true);
                try {
                  await sleep(backoffMs(attempt), ctl.signal);
                } finally {
                  retrying--;
                }
              }
            }
          };
          // A small pool: CHUNKS_PER_FILE chunks travel at once.
          let next = 0;
          let failed: unknown = null;
          const worker = async () => {
            while (!failed && next < todo.length) {
              const index = todo[next++]!;
              try {
                await sendChunk(index);
              } catch (e) {
                failed ??= e;
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(CHUNKS_PER_FILE, todo.length) }, worker));
          if (failed) throw failed;
          paint(true);

          patch(key, { state: "saving", progress: 0, transfer: undefined, cancel: undefined });
          await withRetry(async () => {
            try {
              await endpoints.uploadComplete(uploadId);
            } catch (e) {
              // An earlier attempt may have got through even though its reply was lost.
              const st = await endpoints.uploadStatus(uploadId).catch(() => null);
              if (st && st.state !== "receiving") return;
              throw e;
            }
          }, ctl.signal);
          // Everything is on the server; let the next file start sending while this one is saved.
          sent();
          for (let misses = 0; ; ) {
            await sleep(1000);
            let st;
            try {
              st = await endpoints.uploadStatus(uploadId);
              misses = 0;
            } catch (e) {
              // Keep polling through brief network trouble; the server finishes regardless.
              if (!isRetryable(e) || ++misses > 30) throw e;
              continue;
            }
            if (st.state === "done") break;
            if (st.state === "error") throw new ApiError(st.error?.code ?? "INTERNAL", st.error?.message ?? "Upload failed.", 500);
            if (st.state === "verifying") patch(key, { state: "verifying", progress: null });
            else if (st.state === "pushing") patch(key, { progress: st.size ? st.pushed / st.size : null });
          }
          patch(key, { state: "done", progress: 1, transfer: undefined, cancel: undefined });
          void refreshSoon();
        } catch (e) {
          if ((e as Error).name === "AbortError") {
            if (id) void endpoints.uploadAbort(id).catch(() => undefined);
            return patch(key, { state: "cancelled", transfer: undefined, cancel: undefined });
          }
          const err = e as ApiError;
          // EXISTS: found before sending. CONFLICT: it appeared on the NAS while this file was uploading.
          const folder = err.code === "EXISTS_FOLDER";
          if (!overwrite && (folder || err.code === "EXISTS" || (err.code === "CONFLICT" && err.status !== 409))) {
            return offer(key, dest, file, err.code === "CONFLICT" ? "A file with this name appeared here during the upload." : takenNote(folder), { folder, name, next });
          }
          // Retry resumes: chunks the server already has aren't sent again.
          patch(key, { state: "error", transfer: undefined, cancel: undefined, error: err.message, retry: () => startUpload(key, dest, file, opts) });
        } finally {
          targets.current.delete(key);
        }
      } });
      pump();
    },
    [patch, pump, refreshSoon, chunkGate, offer],
  );
  start.current = startUpload;

  const upload = useCallback(
    (dest: string, files: File[]) => {
      const cancelled = new Set<string>();
      const batch = files.map((file) => ({ key: nextKey(), file }));
      for (const { key, file } of batch) {
        const cancel = () => {
          cancelled.add(key);
          patch(key, { state: "cancelled", cancel: undefined });
        };
        add({ key, kind: "upload", title: file.name, detail: `to ${dest}`, state: "queued", progress: 0, cancel });
      }
      // Look for duplicates before sending anything, so Replace is asked first.
      void (async () => {
        for (let i = 0; i < batch.length; i += CHECK_NAMES_MAX) {
          const part = batch.slice(i, i + CHECK_NAMES_MAX);
          const names = part.map((p) => p.file.name);
          // If this fails, carry on: the server checks each file again as it starts.
          const found = await withRetry(() => endpoints.uploadCheck({ dest, names }), new AbortController().signal).catch(() => null);
          part.forEach(({ key, file }, n) => {
            if (cancelled.has(key)) return;
            const kind = found?.existing[n];
            if (kind) offer(key, dest, file, takenNote(kind === "folder"), { folder: kind === "folder" });
            else if (isTarget(key, targetPath(dest, file.name))) offer(key, dest, file, "Another file with this name is already being uploaded here.");
            else startUpload(key, dest, file);
          });
        }
      })();
    },
    [add, patch, startUpload, offer, isTarget],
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

  const state = useMemo(() => ({ items, busy }), [items, busy]);
  const actions = useMemo(() => ({ upload, runTask, dismiss, clearFinished }), [upload, runTask, dismiss, clearFinished]);
  return (
    <ActionsContext.Provider value={actions}>
      <StateContext.Provider value={state}>{children}</StateContext.Provider>
    </ActionsContext.Provider>
  );
}

/** Least time between two refreshes of the list while uploads finish. */
const REFRESH_GAP_MS = 1500;
/** Names per duplicate check (the server's limit). */
const CHECK_NAMES_MAX = 200;
/** Numbered names tried per check for "Add as well". */
const NUMBERS_PER_CHECK = 50;
const takenNote = (folder: boolean) => `A ${folder ? "folder" : "file"} with this name already exists here. Nothing has been uploaded yet.`;
const targetPath = (dest: string, name: string) => `${dest}/${name}`.normalize("NFC");
/** Resets what an upload's last outcome left on its row. */
const cleared = { transfer: undefined, error: undefined, cancel: undefined, retry: undefined, replace: undefined, addAsWell: undefined };

interface StartOptions {
  /** Saved under this name instead of the file's own. */
  name?: string;
  overwrite?: boolean;
  next?: number;
}

/** Shown on an upload while a chunk waits to be resent: a connection problem, not a sign-in problem. */
export const retryNote = "connection problem, retrying…";

/** Run a small request again on transient failures (network blips, a busy server). */
async function withRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    await waitOnline(signal);
    try {
      return await fn();
    } catch (e) {
      // A 400 here is a real answer (e.g. file too large), not damage on the way.
      if (!isRetryable(e) || (e instanceof ApiError && e.status === 400) || attempt >= 5) throw e;
      await sleep(backoffMs(attempt), signal);
    }
  }
}

export const isFinished = (a: Activity) => a.state === "done" || a.state === "error" || a.state === "conflict" || a.state === "cancelled";

/** Start or clear work, without following its progress. */
export function useActivityActions(): Actions {
  const a = useContext(ActionsContext);
  if (!a) throw new Error("useActivity outside ActivityProvider");
  return a;
}

export function useActivity(): State & Actions {
  const actions = useActivityActions();
  return { ...useContext(StateContext)!, ...actions };
}
