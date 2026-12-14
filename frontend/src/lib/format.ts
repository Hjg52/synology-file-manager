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

/** DSM times are Unix seconds. */
export function formatDate(sec: number | undefined, now = Date.now()): string {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  const isToday = new Date(now).toDateString() === d.toDateString();
  if (isToday) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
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

/** Browser route <-> DSM path. Each segment is URI-encoded so any file name round-trips. */
export function routeForPath(path: string): string {
  return "/browse" + path.split("/").map(encodeURIComponent).join("/");
}
export function pathFromRoute(splat: string | undefined): string | null {
  if (!splat) return null;
  try {
    const segs = splat.split("/").filter(Boolean).map(decodeURIComponent);
    return segs.length ? "/" + segs.join("/") : null;
  } catch {
    return null;
  }
}
