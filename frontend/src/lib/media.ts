/** What the viewer can do with a file, decided by extension (mirrors backend/src/security/media.ts). */
export type MediaKind = "image" | "image-thumb" | "video" | "audio";

const NATIVE_IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp"]);
// Not displayable by browsers; DSM renders a large JPEG thumbnail instead.
const THUMB_IMAGE = new Set(["heic", "heif", "tif", "tiff", "cr2", "cr3", "nef", "arw", "dng", "raf", "orf", "rw2"]);
const VIDEO = new Set(["mp4", "m4v", "mov", "webm", "mkv", "ogv"]);
const AUDIO = new Set(["mp3", "m4a", "aac", "wav", "flac", "ogg", "opus"]);
const THUMBABLE_VIDEO = new Set([...VIDEO, "avi", "wmv", "mpg", "mpeg", "m2ts", "mts", "3gp"]);

export const ext = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

export function mediaKind(name: string, isDir: boolean): MediaKind | null {
  if (isDir) return null;
  const e = ext(name);
  if (NATIVE_IMAGE.has(e)) return "image";
  if (THUMB_IMAGE.has(e)) return "image-thumb";
  if (VIDEO.has(e)) return "video";
  if (AUDIO.has(e)) return "audio";
  return null;
}

export function hasThumb(name: string, isDir: boolean): boolean {
  if (isDir) return false;
  const e = ext(name);
  return NATIVE_IMAGE.has(e) || THUMB_IMAGE.has(e) || THUMBABLE_VIDEO.has(e);
}
