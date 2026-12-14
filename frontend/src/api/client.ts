/**
 * Browser API client. The browser never sees DSM credentials or session ids:
 * it holds only an HttpOnly cookie (invisible to JS) and a CSRF token that is
 * kept in memory, never in storage.
 */

export type ErrorCode =
  | "NOT_CONFIGURED" | "DSM_UNREACHABLE" | "DSM_ERROR" | "DSM_API_UNAVAILABLE"
  | "INVALID_CREDENTIALS" | "OTP_REQUIRED" | "OTP_INVALID" | "OTP_ENFORCED"
  | "ACCOUNT_DISABLED" | "PASSWORD_EXPIRED" | "IP_BLOCKED" | "TOO_MANY_ATTEMPTS"
  | "UNAUTHENTICATED" | "SESSION_EXPIRED" | "FORBIDDEN" | "CSRF_FAILED" | "ACCESS_DENIED_EDGE"
  | "NOT_FOUND" | "INVALID_REQUEST" | "INVALID_PATH" | "CONFLICT" | "BUSY" | "INTERNAL" | "NETWORK";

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
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    headers["x-csrf-token"] = csrfToken ?? "anonymous";
  }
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
    if (e.isAuth && !path.startsWith("/api/auth/login")) authListeners.forEach((l) => l(e.code));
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
}

export interface SystemStatus {
  version: string;
  configured: boolean;
  issues: string[];
  cloudflareAccess: boolean;
  cookieSecure: boolean;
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
  isDir: boolean;
  size?: number;
  modifiedAt?: number;
  createdAt?: number;
  ext?: string;
  access?: { read: boolean; write: boolean; delete: boolean };
}
export interface Listing {
  items: FileItem[];
  total: number;
  offset: number;
}
export type SortBy = "name" | "size" | "mtime" | "type";
export type SortDir = "asc" | "desc";

export const endpoints = {
  status: () => api<SystemStatus>("/api/system/status"),
  session: () => api<SessionInfo>("/api/auth/session"),
  login: (body: { username: string; password: string; otp?: string }) => api<SessionInfo>("/api/auth/login", { method: "POST", body }),
  logout: () => api<{ authenticated: false }>("/api/auth/logout", { method: "POST", body: {} }),
  info: () => api<{ username: string; hostname?: string; supportSharing: boolean }>("/api/files/info"),
  shares: () => api<Listing>("/api/files/shares?limit=500"),
  list: (p: { path: string; offset?: number; limit?: number; sortBy: SortBy; sortDir: SortDir }) =>
    api<Listing>(
      `/api/files/list?${new URLSearchParams({ path: p.path, offset: String(p.offset ?? 0), limit: String(p.limit ?? 200), sortBy: p.sortBy, sortDir: p.sortDir })}`,
    ),
  downloadUrl: (path: string) => `/api/files/download?${new URLSearchParams({ path })}`,
  streamUrl: (path: string) => `/api/files/stream?${new URLSearchParams({ path })}`,
  /** `v` (file mtime) busts the browser cache when a file changes. */
  thumbUrl: (path: string, size: "small" | "medium" | "large", v?: number) =>
    `/api/files/thumb?${new URLSearchParams({ path, size, ...(v ? { v: String(v) } : {}) })}`,
};
