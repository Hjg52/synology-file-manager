/**
 * Browser API client. The browser never sees DSM credentials or session ids:
 * it holds only an HttpOnly cookie (invisible to JS) and a CSRF token that is
 * kept in memory, never in storage.
 */

export type ErrorCode =
  | "NOT_CONFIGURED" | "DSM_UNREACHABLE" | "DSM_ERROR" | "DSM_API_UNAVAILABLE"
  | "INVALID_CREDENTIALS" | "OTP_REQUIRED" | "OTP_INVALID" | "OTP_ENFORCED"
  | "ACCOUNT_DISABLED" | "PASSWORD_EXPIRED" | "IP_BLOCKED" | "TOO_MANY_ATTEMPTS"
  | "UNAUTHENTICATED" | "SESSION_EXPIRED" | "FORBIDDEN" | "CSRF_FAILED" | "ACCESS_DENIED_EDGE" | "EDGE_UNAVAILABLE"
  | "NOT_FOUND" | "INVALID_REQUEST" | "INVALID_PATH" | "CONFLICT" | "CHANGED" | "EXISTS" | "EXISTS_FOLDER" | "LOCKED" | "BUSY" | "INTERNAL" | "NETWORK";

export class ApiError extends Error {
  constructor(public code: ErrorCode, message: string, public status: number) {
    super(message);
  }
  get isAuth() {
    return this.code === "UNAUTHENTICATED" || this.code === "SESSION_EXPIRED";
  }
}

let csrfToken: string | null = null;
export const setCsrfToken = (t: string | null) => {
  csrfToken = t;
};
export const getCsrfToken = () => csrfToken ?? "anonymous";

type Listener = (code: ErrorCode) => void;
const authListeners = new Set<Listener>();
/** Notified when any request finds the session gone, so the app can route to sign-in. */
export const onAuthLost = (fn: Listener) => {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
};

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json" };
  if (method !== "GET") headers["x-csrf-token"] = csrfToken ?? "anonymous";
  // Only declare JSON when there is a body: Fastify rejects an empty JSON body.
  if (init.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    throw new ApiError("NETWORK", "Can't reach the server. Check your connection.", 0);
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    const err = (data as { error?: { code?: ErrorCode; message?: string } } | null)?.error;
    const e = new ApiError(err?.code ?? "INTERNAL", err?.message ?? `Request failed (${res.status}).`, res.status);
    if (e.isAuth && !path.startsWith("/api/auth/login") && !path.startsWith("/api/auth/passkey/")) authListeners.forEach((l) => l(e.code));
    throw e;
  }
  return data as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---- Typed endpoints -------------------------------------------------------

export interface SessionInfo {
  authenticated: boolean;
  expired?: boolean;
  username?: string;
  csrfToken?: string;
  expiresAt?: number;
  idleTimeoutMs?: number;
  /** Passkey sign-in is available on this server. */
  passkeys?: boolean;
  /** Server version; the page reloads itself if it is older. */
  version?: string;
}

export interface PasskeyInfo {
  id: string;
  name: string;
  keySource: "prf" | "device";
  createdAt: number;
  lastUsedAt: number | null;
}
type Assertion = { response: unknown; prf?: string; diag?: string; keySource?: "prf" | "device"; pin?: string };

export interface SystemStatus {
  /** True when the server withheld details because nobody is signed in. */
  limited?: boolean;
  version?: string;
  configured: boolean;
  issues: string[];
  cloudflareAccess?: boolean;
  cookieSecure?: boolean;
  dsm: {
    reachable: boolean;
    error?: string;
    missingRequired?: string[];
    apis?: { name: string; available: boolean; maxVersion: number | null; usedVersion: number | null; requiredNow: boolean }[];
  };
}

export interface FileItem {
  name: string;
  path: string;
  /**
   * Opaque, session-bound reference the server gives for each item. URLs use
   * this instead of the path so file names never appear in browser history,
   * the downloads list or any log. It stops working when the session ends.
   */
  ref: string;
  isDir: boolean;
  size?: number;
  modifiedAt?: number;
  createdAt?: number;
  /** Last change; for items in Recently deleted, when they were deleted. */
  changedAt?: number;
  ext?: string;
  access?: { read: boolean; write: boolean; delete: boolean };
  /**
   * Password lock. A "locked" item is a placeholder: its name is the disguise
   * (or the real name), and `path`/`ref` are not real. The real name and path
   * only arrive after it is unlocked.
   */
  lock?: { id: string; state: "locked" | "unlocked"; disguise?: string | null };
}
export interface Listing {
  items: FileItem[];
  total: number;
  offset: number;
  /** This folder is inside an unlocked locked folder. */
  inLock?: boolean;
  /** This folder is inside an encrypted folder. */
  encrypted?: boolean;
}
export const isLocked = (i: Pick<FileItem, "lock">) => i.lock?.state === "locked";
export type SortBy = "name" | "size" | "mtime" | "type";
export type SortDir = "asc" | "desc";

export const endpoints = {
  status: () => api<SystemStatus>("/api/system/status"),
  session: () => api<SessionInfo>("/api/auth/session"),
  login: (body: { username: string; password: string; otp?: string }) => api<SessionInfo>("/api/auth/login", { method: "POST", body }),
  logout: () => api<{ authenticated: false }>("/api/auth/logout", { method: "POST", body: {} }),
  passkeyOptions: () => api<{ options: unknown; prfSalt: string }>("/api/auth/passkey/options", { method: "POST", body: {} }),
  passkeyLogin: (body: Assertion) => api<SessionInfo>("/api/auth/passkey/login", { method: "POST", body }),
  sessions: () => api<{ items: { ref: string; device: string | null; createdAt: number; lastSeenAt: number; current: boolean }[] }>("/api/auth/sessions"),
  endSession: (ref: string) => api<{ ended: true }>(`/api/auth/sessions/${ref}/end`, { method: "POST", body: {} }),
  passkeys: () => api<{ available: boolean; items: PasskeyInfo[] }>("/api/auth/passkeys"),
  passkeyStart: (body: { password: string; otp?: string; name: string }) => api<{ options: unknown; prfSalt: string }>("/api/auth/passkeys/start", { method: "POST", body }),
  passkeyFinish: (body: Assertion) => api<{ done: boolean; options?: unknown; prfSalt?: string }>("/api/auth/passkeys/finish", { method: "POST", body }),
  passkeyPrf: (body: Assertion) => api<{ done: true }>("/api/auth/passkeys/prf", { method: "POST", body }),
  passkeyRemove: (id: string) => api<{ removed: true }>(`/api/auth/passkeys/${encodeURIComponent(id)}/remove`, { method: "POST", body: {} }),
  /** Ends every session of this account, on all browsers and devices. */
  logoutAll: () => api<{ authenticated: false; ended: number }>("/api/auth/logout-all", { method: "POST", body: {} }),
  /** Panic button. keepalive: the request completes even if the page is gone. Never throws. */
  panic: async (): Promise<void> => {
    const token = csrfToken ?? "anonymous";
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      await fetch("/api/auth/panic", {
        method: "POST",
        headers: { "x-csrf-token": token, "content-type": "application/json" },
        credentials: "same-origin",
        body: "{}",
        keepalive: true,
        signal: ctl.signal,
      });
    } catch {
      /* offline or timed out: the page is still wiped */
    } finally {
      clearTimeout(timer);
    }
  },
  info: () => api<{ username: string; hostname?: string; supportSharing: boolean }>("/api/files/info"),
  shares: () => api<Listing>("/api/files/shares?limit=500"),
  /** POSTed so the folder path stays out of the URL. */
  list: (p: { path: string; offset?: number; limit?: number; sortBy: SortBy; sortDir: SortDir }) =>
    api<Listing>("/api/files/list", { method: "POST", body: { path: p.path, offset: p.offset ?? 0, limit: p.limit ?? 200, sortBy: p.sortBy, sortDir: p.sortDir } }),
  storageVolumes: () => api<{ volumes: { shares: string[]; free: number; total: number; readonly: boolean }[] }>("/api/files/storage/volumes"),
  measureStart: (path: string) => api<{ id: string }>("/api/files/storage/measure", { method: "POST", body: { path } }),
  measureStatus: (id: string) => api<{ finished: boolean; size: number; files: number; dirs: number }>(`/api/files/storage/measure/${encodeURIComponent(id)}`),
  measureCancel: (id: string) => api<{ ok: true }>(`/api/files/storage/measure/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} }),
  bigStart: (path: string, minMb: number) => api<{ id: string | null }>("/api/files/storage/big", { method: "POST", body: { path, minMb } }),
  bigStatus: (id: string) => api<{ finished: boolean; items: FileItem[] }>(`/api/files/storage/big/${encodeURIComponent(id)}`),
  // Duplicate finder. Read-only; deleting goes through `remove` after `duplicatesCheck`.
  duplicatesStart: (path: string) => api<{ id: string }>("/api/files/duplicates", { method: "POST", body: { path } }),
  duplicatesStatus: (id: string) => api<DuplicateStatus>(`/api/files/duplicates/${encodeURIComponent(id)}`),
  duplicatesGroups: (id: string, offset: number) => api<{ groups: DuplicateGroup[]; next: number }>(`/api/files/duplicates/${encodeURIComponent(id)}/groups?offset=${offset}&limit=30`),
  /** Refuses unless every file is unchanged and a copy of each stays behind. */
  duplicatesCheck: (id: string, paths: string[]) => api<{ ok: true }>(`/api/files/duplicates/${encodeURIComponent(id)}/check`, { method: "POST", body: { paths } }),
  duplicatesStop: (id: string) => api<{ ok: true }>(`/api/files/duplicates/${encodeURIComponent(id)}/stop`, { method: "POST", body: {} }),
  downloadUrl: (ref: string) => `/api/files/download?${new URLSearchParams({ r: ref })}`,
  streamUrl: (ref: string) => `/api/files/stream?${new URLSearchParams({ r: ref })}`,
  /** First `max` bytes of a text file, decoded as UTF-8, for the text preview. */
  readText: async (ref: string, max: number, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> => {
    const res = await fetch(`/api/files/stream?${new URLSearchParams({ r: ref })}`, {
      credentials: "same-origin",
      headers: { range: `bytes=0-${max - 1}` },
      // Never an older copy: the file may just have been edited.
      cache: "no-store",
      signal,
    });
    if (res.status === 401) throw new ApiError("UNAUTHENTICATED", "Please sign in.", 401);
    if (!res.ok) throw new ApiError("INTERNAL", "This file can't be shown.", res.status);
    const total = Number(res.headers.get("content-range")?.split("/")[1] ?? NaN);
    const buf = new Uint8Array(await res.arrayBuffer()).subarray(0, max);
    return { text: new TextDecoder("utf-8").decode(buf), truncated: res.status === 206 && total > max };
  },
  /**
   * Random access to a file's bytes for the in-browser readers (Office, EPUB,
   * zip). Small files are fetched once; from big ones only the needed ranges
   * are read, so a 5 GB zip can be listed without downloading it.
   */
  openBytes: async (ref: string, signal?: AbortSignal): Promise<ByteSource> => {
    const range = async (start: number, end: number) => {
      const res = await fetch(`/api/files/stream?${new URLSearchParams({ r: ref })}`, {
        credentials: "same-origin",
        headers: { range: `bytes=${start}-${end - 1}` },
        signal,
      });
      if (res.status === 401) throw new ApiError("UNAUTHENTICATED", "Please sign in.", 401);
      // Never read a body we didn't bound: 200 would be the whole file (only sent for empty ones).
      const total = Number(res.headers.get("content-range")?.split("/")[1] ?? NaN);
      if (res.status !== 206 || !Number.isSafeInteger(total)) {
        void res.body?.cancel();
        throw new ApiError("INTERNAL", "This file can't be shown.", res.status);
      }
      return { data: new Uint8Array(await res.arrayBuffer()), total };
    };
    const head = await range(0, 64 * 1024);
    const size = head.total;
    let known = head.data;
    if (size > known.length && size <= 8 * 1024 * 1024) {
      const rest = await range(known.length, size);
      const whole = new Uint8Array(size);
      whole.set(known);
      whole.set(rest.data, known.length);
      known = whole;
    }
    return {
      size,
      read: async (start, end) => {
        const to = Math.min(end, size);
        if (start < 0 || start >= to) return new Uint8Array(0);
        if (to <= known.length) return known.subarray(start, to);
        const { data } = await range(start, to);
        if (data.length !== to - start) throw new ApiError("NETWORK", "The file didn't arrive completely.", 0);
        return data;
      },
    };
  },
  /** A whole small file, for the text editor. Refuses files longer than `max` without downloading them. */
  readFile: async (ref: string, max: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> => {
    let res: Response;
    try {
      res = await fetch(`/api/files/stream?${new URLSearchParams({ r: ref })}`, { credentials: "same-origin", cache: "no-store", signal });
    } catch (e) {
      if ((e as Error).name === "AbortError") throw e;
      throw new ApiError("NETWORK", "Can't reach the server. Check your connection.", 0);
    }
    if (!res.ok) {
      const err = (safeJson(await res.text()) as { error?: { code?: ErrorCode; message?: string } } | null)?.error;
      throw new ApiError(err?.code ?? "INTERNAL", err?.message ?? "This file can't be opened.", res.status);
    }
    const tooBig = () => new ApiError("INVALID_REQUEST", "This file is too large to edit here (over 1 MB). Download it to edit it in another app.", 413);
    if (Number(res.headers.get("content-length") ?? 0) > max) {
      void res.body?.cancel();
      throw tooBig();
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > max) throw tooBig();
    return bytes;
  },
  /** Folders or several items as one zip, built by DSM. */
  archiveUrl: (refs: string[]) => {
    const q = new URLSearchParams();
    for (const r of refs) q.append("r", r);
    return `/api/files/archive?${q}`;
  },
  createFolder: (parent: string, name: string) => api<{ item: FileItem }>("/api/files/folder", { method: "POST", body: { parent, name } }),
  rename: (path: string, name: string) => api<{ item: FileItem }>("/api/files/rename", { method: "POST", body: { path, name } }),
  /** `dryRun` only checks the names; nothing is renamed. */
  renameBatch: (items: { path: string; name: string }[], dryRun: boolean) => api<{ results: RenameResult[] }>("/api/files/rename-batch", { method: "POST", body: { items, dryRun } }),
  trashRestore: (paths: string[]) => api<{ results: RestoreResult[] }>("/api/files/trash/restore", { method: "POST", body: { paths } }),
  trashSettings: () => api<{ days: number | null }>("/api/files/trash/settings"),
  trashSetTimer: (days: number | null) => api<{ days: number | null }>("/api/files/trash/settings", { method: "POST", body: { days } }),
  /** What a timer of `days` would remove now. Changes nothing. */
  trashExpired: (days: number) => api<{ files: number; bytes: number; more: boolean }>("/api/files/trash/expired", { method: "POST", body: { days } }),
  /** Lets a timer that is on, and due, do its daily run. */
  trashAuto: () => api<{ started: boolean }>("/api/files/trash/auto", { method: "POST", body: {} }),
  transfer: (body: { paths: string[]; dest: string; mode: "copy" | "move"; overwrite?: boolean }) => api<{ taskId: string }>("/api/files/transfer", { method: "POST", body }),
  remove: (paths: string[]) => api<{ taskId: string }>("/api/files/delete", { method: "POST", body: { paths } }),
  task: (id: string) => api<TaskStatus>(`/api/files/tasks/${encodeURIComponent(id)}`),
  cancelTask: (id: string) => api<{ cancelled: boolean }>(`/api/files/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST", body: {} }),
  searchStart: (path: string, query: string) => api<{ searchId: string }>("/api/files/search", { method: "POST", body: { path, query } }),
  searchList: (id: string) => api<Listing & { finished: boolean }>(`/api/files/search/${encodeURIComponent(id)}?limit=500`),
  searchClear: (id: string) => api<{ cleared: boolean }>(`/api/files/search/${encodeURIComponent(id)}`, { method: "DELETE" }),
  favourites: () => api<{ items: Favourite[] }>("/api/files/favourites"),
  addFavourite: (path: string, isDir: boolean) => api<{ ok: true }>("/api/files/favourites", { method: "POST", body: { path, isDir } }),
  removeFavourite: (path: string) => api<{ ok: true }>("/api/files/favourites/remove", { method: "POST", body: { path } }),
  recents: () => api<{ items: FileItem[] }>("/api/files/recents"),
  addRecent: (path: string, modifiedAt?: number) => api<{ ok: true }>("/api/files/recents", { method: "POST", body: { path, ...(modifiedAt ? { modifiedAt } : {}) } }),
  /** What already has each name in `dest`, in the order given. */
  uploadCheck: (body: { dest: string; names: string[] }, signal?: AbortSignal) =>
    api<{ existing: ("file" | "folder" | null)[] }>("/api/files/uploads/check", { method: "POST", body, signal }),
  uploadCreate: (body: { dest: string; name: string; size: number; mtime?: number; overwrite: boolean; expectSha256?: string; resume?: boolean }) =>
    api<UploadStatus>("/api/files/uploads", { method: "POST", body }),
  uploadComplete: (id: string) => api<UploadStatus>(`/api/files/uploads/${encodeURIComponent(id)}/complete`, { method: "POST", body: {} }),
  uploadStatus: (id: string) => api<UploadStatus>(`/api/files/uploads/${encodeURIComponent(id)}`),
  uploadAbort: (id: string) => api<{ aborted: boolean }>(`/api/files/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }),
  // Folder locks. Unlocking lasts until the page is reloaded.
  lockCreate: (path: string, password: string, disguise: string | null) => api<{ id: string }>("/api/files/locks", { method: "POST", body: { path, password, disguise } }),
  unlock: (id: string, password: string) => api<{ path: string; ref: string }>(`/api/files/locks/${encodeURIComponent(id)}/unlock`, { method: "POST", body: { password } }),
  lockOne: (id: string) => api<{ locked: true }>(`/api/files/locks/${encodeURIComponent(id)}/lock`, { method: "POST", body: {} }),
  lockAll: () => api<{ locked: true }>("/api/files/locks/lock-all", { method: "POST", body: {} }),
  lockUpdate: (id: string, body: { password: string; newPassword?: string; disguise: string | null }) =>
    api<{ ok: true }>(`/api/files/locks/${encodeURIComponent(id)}/update`, { method: "POST", body }),
  lockStatus: (id: string) => api<LockStatus>(`/api/files/locks/${encodeURIComponent(id)}/status`),
  /** Step 1 (or resume): encrypted copies; originals untouched. */
  lockEncrypt: (id: string, password: string) => api<{ job: VaultJob }>(`/api/files/locks/${encodeURIComponent(id)}/encrypt`, { method: "POST", body: { password } }),
  /** Step 2: verify every copy, then delete the originals. */
  lockFinish: (id: string, password: string) => api<{ job: VaultJob }>(`/api/files/locks/${encodeURIComponent(id)}/finish`, { method: "POST", body: { password } }),
  lockDiscard: (id: string, password: string) => api<{ ok: true }>(`/api/files/locks/${encodeURIComponent(id)}/discard`, { method: "POST", body: { password } }),
  lockDecrypt: (id: string, password: string) => api<{ job: VaultJob }>(`/api/files/locks/${encodeURIComponent(id)}/decrypt`, { method: "POST", body: { password } }),
  lockRemove: (id: string, password: string) => api<{ ok: true }>(`/api/files/locks/${encodeURIComponent(id)}/remove`, { method: "POST", body: { password } }),
  /** `v` (file mtime) busts the browser cache when a file changes. */
  thumbUrl: (ref: string, size: "small" | "medium" | "large", v?: number) =>
    `/api/files/thumb?${new URLSearchParams({ r: ref, size, ...(v ? { v: String(v) } : {}) })}`,
};

/** Bytes of a file by position (`end` exclusive). */
export interface ByteSource {
  size: number;
  read(start: number, end: number): Promise<Uint8Array<ArrayBuffer>>;
}
export interface RenameResult {
  path: string;
  status: "ok" | "renamed" | "same" | "taken" | "invalid" | "folder" | "missing" | "failed";
  message?: string;
}
export type RestoreResult = { path: string; status: "restored" | "renamed"; to: string } | { path: string; status: "failed"; message: string };

export interface DuplicateStatus {
  state: "listing" | "comparing" | "done" | "error";
  files: number;
  comparedBytes: number;
  compareBytes: number;
  found: number;
  groups: number;
  copies: number;
  wasted: number;
  skipped: number;
  partial: boolean;
  error?: { code: ErrorCode; message: string };
}
export interface DuplicateGroup {
  id: number;
  files: FileItem[];
}

export interface VaultJob {
  kind: "encrypt" | "finish" | "decrypt";
  running: boolean;
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  error?: string;
}
export interface LockStatus {
  encrypted: boolean;
  /** encrypting: step 1 under way or stopped; copies: step 1 done, originals still there; encrypted: done. */
  state: "encrypting" | "copies" | "encrypted" | "decrypting" | null;
  job: VaultJob | null;
}

export interface TaskStatus {
  kind: "copy" | "move" | "delete";
  finished: boolean;
  progress: number;
  current?: string;
}
export interface Favourite {
  path: string;
  ref: string;
  name: string;
  isDir: boolean;
  lock?: FileItem["lock"];
}
export interface UploadStatus {
  id: string;
  name: string;
  dest: string;
  size: number;
  received: number;
  /** Bytes streamed on to the NAS so far (while pushing). */
  pushed: number;
  state: "receiving" | "pushing" | "verifying" | "done" | "error";
  /** Every chunk is this size except the last. */
  chunkSize: number;
  /** Chunks the server already has (when resuming). */
  doneChunks?: number[];
  verified?: "md5" | "size" | "none";
  error?: { code: ErrorCode; message: string };
}

export interface ChunkBody {
  data: Blob | ArrayBuffer | Uint8Array<ArrayBuffer>;
  /** Decoded length (differs from the body's when gzip-compressed). */
  length: number;
  /** Base64 SHA-256 of the decoded bytes, checked by the server. */
  sha256?: string;
  gzip?: boolean;
}

/**
 * Send one upload chunk with progress events (fetch has no upload progress).
 * Resolves with the server's view of the upload; rejects with ApiError.
 */
export function putChunk(id: string, offset: number, chunk: ChunkBody, onProgress: (loaded: number, total: number) => void, signal: AbortSignal): Promise<UploadStatus> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/files/uploads/${encodeURIComponent(id)}?offset=${offset}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-csrf-token", getCsrfToken());
    xhr.setRequestHeader("x-chunk-length", String(chunk.length));
    if (chunk.sha256) xhr.setRequestHeader("x-chunk-sha256", chunk.sha256);
    if (chunk.gzip) xhr.setRequestHeader("content-encoding", "gzip");
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total);
    const abort = () => xhr.abort();
    signal.addEventListener("abort", abort, { once: true });
    xhr.onload = () => {
      signal.removeEventListener("abort", abort);
      const data = safeJson(xhr.responseText) as { error?: { code?: ErrorCode; message?: string } } | UploadStatus | null;
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data as UploadStatus);
      const err = (data as { error?: { code?: ErrorCode; message?: string } } | null)?.error;
      const e = new ApiError(err?.code ?? "INTERNAL", err?.message ?? `Upload failed (${xhr.status}).`, xhr.status);
      if (e.isAuth) authListeners.forEach((l) => l(e.code));
      reject(e);
    };
    xhr.onerror = () => {
      signal.removeEventListener("abort", abort);
      reject(new ApiError("NETWORK", "The connection dropped during the upload.", 0));
    };
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    xhr.send(chunk.data);
  });
}
