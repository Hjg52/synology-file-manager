/**
 * New names for batch rename. Pure, so the preview and what is applied can't
 * differ: the dialog shows these exact names and sends the same ones.
 */

export interface RenameSource {
  name: string;
  /** Unix seconds. */
  modifiedAt?: number;
}

export const TOKENS = [
  { token: "{name}", label: "Current name" },
  { token: "{date}", label: "Date modified" },
  { token: "{n}", label: "Counter" },
] as const;

/** "holiday.photo.JPG" -> ["holiday.photo", ".JPG"]; ".env" has no extension. */
export function splitExt(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** 2026-12-21, in this device's time zone. */
export function isoDate(sec: number): string {
  const d = new Date(sec * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The counter's start as typed: "001" starts at 1 and always shows three digits. */
export function parseStart(start: string): { from: number; digits: number } | null {
  return /^\d{1,9}$/.test(start.trim()) ? { from: Number(start), digits: start.trim().length } : null;
}

/** New names in the given order. The extension is always kept. null = this file has no date to use. */
export function buildNames(files: RenameSource[], pattern: string, start: string): (string | null)[] {
  const { from, digits } = parseStart(start) ?? { from: 1, digits: 1 };
  return files.map((f, i) => {
    const [stem, ext] = splitExt(f.name);
    if (pattern.includes("{date}") && !f.modifiedAt) return null;
    // One pass, so a file whose own name contains "{n}" isn't expanded again.
    const out = pattern.replace(/\{(name|date|n)\}/g, (_, t: string) =>
      t === "name" ? stem : t === "date" ? isoDate(f.modifiedAt!) : String(from + i).padStart(digits, "0"),
    );
    // Without a stem the extension alone would become a hidden file.
    return out.trim() ? out.trim() + ext : "";
  });
}
