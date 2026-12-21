/**
 * Which NAS files may be rendered inline in the browser, and with what type.
 *
 * Everything else is download-only. Types that can carry script (SVG, HTML,
 * XML, PDF for now) are deliberately absent: inline responses are served from
 * our own origin, so a scriptable type would be stored XSS. The Content-Type
 * always comes from this table, never from DSM or the file's bytes.
 */
const INLINE: Record<string, string> = {
  // images
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  // video
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
  // audio
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  opus: "audio/ogg",
};

/** Files DSM can make thumbnails for (images incl. HEIC/RAW, and videos). */
const THUMBABLE = new Set([
  ...["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic", "heif"],
  ...["cr2", "cr3", "nef", "arw", "dng", "raf", "orf", "rw2"],
  ...["mp4", "m4v", "mov", "webm", "mkv", "avi", "wmv", "mpg", "mpeg", "m2ts", "mts", "3gp"],
]);

export function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

export function inlineType(path: string): string | null {
  return INLINE[extOf(path)] ?? null;
}

/**
 * Documents the viewer renders itself (PDF via pdf.js on a canvas, text as
 * plain text). They are sent as opaque bytes for the app's own fetch:
 * application/octet-stream + attachment, so opening the URL directly can
 * only download it, never render it on our origin.
 */
export const TEXT_EXT = new Set([
  ...["txt", "text", "md", "markdown", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "properties"],
  ...["xml", "html", "htm", "svg", "css", "scss", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cc", "cs"],
  ...["php", "pl", "lua", "r", "swift", "sql", "sh", "bash", "zsh", "ps1", "bat", "srt", "vtt", "gitignore", "dockerfile", "makefile", "nfo", "rtf", "tex"],
]);

/**
 * Containers the browser opens itself (TD-042): Office and EPUB files are zips
 * read by the app's own zip reader, HEIC is decoded in a worker when DSM has no
 * thumbnail. Sent as opaque bytes only, like the documents above.
 */
export const CONTAINER_EXT = new Set(["docx", "docm", "xlsx", "xlsm", "pptx", "pptm", "epub", "zip", "cbz", "heic", "heif"]);

export function docKind(path: string): "pdf" | "text" | "container" | null {
  const e = extOf(path);
  if (e === "pdf") return "pdf";
  if (CONTAINER_EXT.has(e)) return "container";
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (TEXT_EXT.has(e) || TEXT_EXT.has(name.replace(/^\./, ""))) return "text";
  return null;
}

/** Content-Type and disposition for /stream, or null when the file can't be previewed. */
export function previewType(path: string): { type: string; inline: boolean } | null {
  const media = inlineType(path);
  if (media) return { type: media, inline: true };
  return docKind(path) ? { type: "application/octet-stream", inline: false } : null;
}

export function canThumb(path: string): boolean {
  return THUMBABLE.has(extOf(path));
}

/** Parse a single `bytes=` range. Returns null for absent/unsupported forms (incl. suffix and multi-ranges). */
export function parseRange(header: string | undefined): { start: number; end?: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d+)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : undefined;
  if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) return null;
  return { start, end };
}

/** Small async semaphore to cap concurrent DSM work (thumbnails) on a DS223. */
export class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}
