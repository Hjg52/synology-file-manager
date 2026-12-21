/** What the viewer can do with a file, decided by extension (mirrors backend/src/security/media.ts). */
export type MediaKind = "image" | "image-thumb" | "video" | "audio" | "pdf" | "text" | "markdown" | "csv" | "docx" | "xlsx" | "pptx" | "epub" | "zip";

const NATIVE_IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"]);
// Not displayable by browsers; DSM renders a large JPEG thumbnail instead.
const THUMB_IMAGE = new Set(["heic", "heif", "tif", "tiff", "cr2", "cr3", "nef", "arw", "dng", "raf", "orf", "rw2"]);
const VIDEO = new Set(["mp4", "m4v", "mov", "webm", "mkv", "ogv"]);
const AUDIO = new Set(["mp3", "m4a", "aac", "wav", "flac", "ogg", "opus"]);
// Rendered by the app itself (pdf.js on a canvas; text as plain text). Mirrors TEXT_EXT in the backend.
const TEXT = new Set([
  ...["txt", "text", "md", "markdown", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "properties"],
  ...["xml", "html", "htm", "svg", "css", "scss", "js", "mjs", "cjs", "ts", "tsx", "jsx", "vue", "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "cc", "cs"],
  ...["php", "pl", "lua", "r", "swift", "sql", "sh", "bash", "zsh", "ps1", "bat", "srt", "vtt", "gitignore", "dockerfile", "makefile", "nfo", "rtf", "tex"],
]);
// Opened by the app's own readers (TD-042). Mirrors CONTAINER_EXT in the backend.
const DOCS: Record<string, MediaKind> = {
  md: "markdown", markdown: "markdown", csv: "csv", tsv: "csv",
  docx: "docx", docm: "docx", xlsx: "xlsx", xlsm: "xlsx", pptx: "pptx", pptm: "pptx",
  epub: "epub", zip: "zip", cbz: "zip",
};
const THUMBABLE_VIDEO = new Set([...VIDEO, "avi", "wmv", "mpg", "mpeg", "m2ts", "mts", "3gp"]);

export const ext = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

export function mediaKind(name: string, isDir: boolean): MediaKind | null {
  if (isDir) return null;
  const e = ext(name);
  if (NATIVE_IMAGE.has(e)) return "image";
  if (THUMB_IMAGE.has(e)) return "image-thumb";
  if (VIDEO.has(e)) return "video";
  if (AUDIO.has(e)) return "audio";
  if (e === "pdf") return "pdf";
  if (Object.hasOwn(DOCS, e)) return DOCS[e]!;
  if (TEXT.has(e) || TEXT.has(name.toLowerCase().replace(/^\./, ""))) return "text";
  return null;
}

export function hasThumb(name: string, isDir: boolean): boolean {
  if (isDir) return false;
  const e = ext(name);
  return NATIVE_IMAGE.has(e) || THUMB_IMAGE.has(e) || THUMBABLE_VIDEO.has(e);
}

/** Pictures and videos: what a slideshow can be made of. */
export function canSlideshow(i: { name: string; isDir: boolean }): boolean {
  const k = mediaKind(i.name, i.isDir);
  return k === "image" || k === "image-thumb" || k === "video";
}
