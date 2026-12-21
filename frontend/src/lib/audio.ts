export const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

export function timeLabel(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(mm).padStart(2, "0")}` : mm}:${String(s % 60).padStart(2, "0")}`;
}

/** Which song plays next, or null to stop. Shuffle plays every song once before starting over. */
export function nextTrack(paths: string[], at: number, o: { shuffle: boolean; wrap: boolean; played: Set<string> }, random = Math.random): number | null {
  if (!paths.length) return null;
  if (!o.shuffle) return at + 1 < paths.length ? at + 1 : o.wrap ? 0 : null;
  let left = paths.map((_, i) => i).filter((i) => i !== at && !o.played.has(paths[i]!));
  if (!left.length) {
    if (!o.wrap) return null;
    o.played.clear();
    left = paths.map((_, i) => i).filter((i) => i !== at);
  }
  return left[Math.floor(random() * left.length)] ?? at;
}
