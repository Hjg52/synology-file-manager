import { z } from "zod";

/**
 * Validation for File Station paths supplied by the browser.
 *
 * This is defence in depth, NOT the permission check: DSM decides what the
 * user may access. We only reject paths that are malformed or that try to
 * escape their shared folder, so ambiguous input never reaches DSM.
 *
 * File Station paths are absolute, start with a shared folder name, and use
 * "/" separators, e.g. "/home/Photos/2024".
 */

const MAX_PATH = 4096;
const MAX_SEGMENT = 255;

export function validateDsmPath(input: string): { ok: true; path: string } | { ok: false; reason: string } {
  if (typeof input !== "string" || input.length === 0) return { ok: false, reason: "Path is required." };
  if (input.length > MAX_PATH) return { ok: false, reason: "Path is too long." };
  // Reject control characters (incl. NUL, CR, LF) outright.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: "Path contains control characters." };
  if (input.includes("\\")) return { ok: false, reason: "Use / as the path separator." };
  if (!input.startsWith("/")) return { ok: false, reason: "Path must be absolute and start with a shared folder." };

  const normalized = input.normalize("NFC");
  const segments = normalized.split("/").slice(1);
  // Allow a single trailing slash ("/home/") but not empty inner segments.
  if (segments.length > 1 && segments[segments.length - 1] === "") segments.pop();
  if (segments.length === 0 || segments[0] === "") return { ok: false, reason: "Path must name a shared folder." };
  for (const seg of segments) {
    if (seg === "") return { ok: false, reason: "Path contains an empty segment." };
    if (seg === "." || seg === "..") return { ok: false, reason: "Relative path segments are not allowed." };
    if (seg.length > MAX_SEGMENT) return { ok: false, reason: "A path segment is too long." };
  }
  return { ok: true, path: "/" + segments.join("/") };
}

export const DsmPath = z.string().transform((v, ctx) => {
  const r = validateDsmPath(v);
  if (!r.ok) {
    ctx.addIssue({ code: "custom", message: r.reason });
    return z.NEVER;
  }
  return r.path;
});

/**
 * Build a Content-Disposition header value that is safe for any file name:
 * an ASCII fallback plus RFC 5987 UTF-8 encoding. Quotes, backslashes and
 * control characters can never break out of the header.
 */
export function contentDisposition(fileName: string, type: "attachment" | "inline" = "attachment"): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = fileName.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[/\\]/g, "_") || "download";
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(cleaned).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i >= 0 ? path.slice(i + 1) : path;
}

/**
 * A single file or folder name for create/rename/upload. DSM has the final
 * say (it rejects names its file system can't hold); this only blocks names
 * that could be read as a path or that are invisible/ambiguous.
 */
export const FileName = z
  .string()
  .transform((v) => v.normalize("NFC"))
  .refine((v) => v.trim().length > 0, "Name is required.")
  .refine((v) => v.length <= 255, "Name is too long (max 255 characters).")
  .refine((v) => v !== "." && v !== "..", "That name isn't allowed.")
  .refine((v) => !/[/\\]/.test(v), "Names can't contain / or \\.")
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "Names can't contain control characters.")
  .refine((v) => v === v.trim(), "Names can't start or end with a space.");
