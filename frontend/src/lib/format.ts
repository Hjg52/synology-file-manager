const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"];

export function formatBytes(n: number | undefined): string {
  if (n === undefined || n === null || Number.isNaN(n)) return "";
  if (n < 1024) return `${n} B`;
  let i = 0;
  let v = n;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${UNITS[i]}`;
}

// Made once: building a formatter costs far more than using it, and a long list formats hundreds of dates.
const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const DAY_YEAR = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });

/** DSM times are Unix seconds. */
export function formatDate(sec: number | undefined, now = Date.now()): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const today = new Date(now);
  if (d.getFullYear() !== today.getFullYear()) return DAY_YEAR.format(d);
  const isToday = d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return (isToday ? TIME : DAY).format(d);
}

export function formatDateFull(sec: number | undefined): string {
  if (!sec) return "Unknown";
  return new Date(sec * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "/home/Photos/2024" -> ["/home", "/home/Photos", "/home/Photos/2024"] */
export function pathCrumbs(path: string): { name: string; path: string }[] {
  const parts = path.split("/").filter(Boolean);
  return parts.map((name, i) => ({ name, path: "/" + parts.slice(0, i + 1).join("/") }));
}

/**
 * The current folder is kept in the history entry's state rather than the URL
 * (privacy: folder names never appear in the address bar or browser history).
 * Anything malformed is treated as "no folder" (the share list).
 */
const sealedPaths = new Map<string, string>();

/** History state for a folder. `secret` folders are only resolvable until the page reloads. */
export function stateFor(path: string | null, secret = false): { path: string } | { k: string } | null {
  if (!path) return null;
  if (!secret) return { path };
  // getRandomValues works on plain-http LAN addresses too (randomUUID doesn't).
  const k = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
  sealedPaths.set(k, path);
  return { k };
}

/** Forget every in-memory folder (used by "Lock all"). */
export function forgetSealedPaths() {
  sealedPaths.clear();
}

export function pathFromState(state: unknown): string | null {
  // Folders inside unlocked locked folders are kept as a key into memory, so
  // a reload (which locks them again) can't reopen them or show their names.
  const k = (state as { k?: unknown } | null)?.k;
  if (typeof k === "string") return sealedPaths.get(k) ?? null;
  const p = (state as { path?: unknown } | null)?.path;
  return typeof p === "string" && p.startsWith("/") && p.length > 1 && p.length <= 4096 ? p : null;
}
