import { ApiError, endpoints, putChunk, type FileItem } from "../api/client";
import { ext, mediaKind } from "./media";
import { canHash, isRetryable, prepareChunk, sleep } from "./transfer";

/**
 * Opening and saving plain text files for the editor (TD-039). A file is only
 * opened if saving it unedited would give back exactly the same bytes, so
 * editing one line never damages the rest.
 */

/** Largest file the editor opens. Text boxes get sluggish on phones beyond this. */
export const EDIT_MAX_BYTES = 1024 * 1024;

export interface TextFormat {
  /** The file starts with a UTF-8 byte order mark. */
  bom: boolean;
  eol: "\n" | "\r\n" | "\r";
}
export interface TextFile extends TextFormat {
  /** Always with "\n" line endings, as a text box has them. */
  text: string;
  /** The file mixes line endings; saving makes them all `eol`. */
  mixedEol: boolean;
}
export interface OpenedText extends TextFile {
  /** SHA-256 of the bytes on the NAS: the version an edit is based on. */
  sha256: string;
}

/** Display hint only: DSM decides whether the save is allowed. RTF is markup that isn't meant to be edited by hand. */
export function canEdit(item: FileItem): boolean {
  const kind = mediaKind(item.name, item.isDir);
  return (kind === "text" || kind === "markdown" || kind === "csv") && ext(item.name) !== "rtf" && (item.size ?? 0) <= EDIT_MAX_BYTES && item.access?.write !== false;
}

export function decodeText(bytes: Uint8Array): TextFile {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("This file isn't saved as UTF-8 text, so editing it here could damage it. Download it to edit it in another app.");
  }
  if (raw.includes("\0")) throw new Error("This file isn't plain text. Download it to open it in another app.");
  const bom = raw.startsWith("\ufeff");
  if (bom) raw = raw.slice(1);
  const count = { "\r\n": 0, "\n": 0, "\r": 0 };
  for (const m of raw.matchAll(/\r\n|\n|\r/g)) count[m[0] as TextFormat["eol"]]++;
  const used = (["\n", "\r\n", "\r"] as const).filter((e) => count[e] > 0).sort((a, b) => count[b] - count[a]);
  return { text: raw.replace(/\r\n?/g, "\n"), bom, eol: used[0] ?? "\n", mixedEol: used.length > 1 };
}

export function encodeText(text: string, f: TextFormat): Uint8Array<ArrayBuffer> {
  const body = f.eol === "\n" ? text : text.replace(/\n/g, f.eol);
  return new TextEncoder().encode((f.bom ? "\ufeff" : "") + body);
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function openText(ref: string, signal?: AbortSignal): Promise<OpenedText> {
  // Without hashing there is no safe way to notice that the file changed meanwhile.
  if (!canHash()) throw new Error("Editing needs a secure (https) connection.");
  const bytes = await endpoints.readFile(ref, EDIT_MAX_BYTES, signal);
  return { ...decodeText(bytes), sha256: await sha256Hex(bytes) };
}

/**
 * Saves through the normal upload path: encrypted staging, the user's own DSM
 * session, a check of the stored copy, and encryption inside encrypted folders.
 * With `expectSha256` the server refuses (CHANGED) if the NAS copy is no longer
 * that version; without it the file is replaced whatever it holds.
 * Returns the SHA-256 of what was saved.
 */
export async function saveText(path: string, bytes: Uint8Array<ArrayBuffer>, expectSha256?: string): Promise<string> {
  const at = path.lastIndexOf("/");
  const sha256 = await sha256Hex(bytes);
  const { id } = await endpoints.uploadCreate({ dest: path.slice(0, at), name: path.slice(at + 1), size: bytes.length, overwrite: true, resume: false, expectSha256 });
  try {
    // The size limit is below the chunk size, so there is at most one chunk.
    if (bytes.length) await putChunk(id, 0, await prepareChunk(new Blob([bytes]), { tryGzip: false }), () => undefined, new AbortController().signal);
    await endpoints.uploadComplete(id);
  } catch (e) {
    void endpoints.uploadAbort(id).catch(() => undefined);
    throw e;
  }
  for (let misses = 0; ; ) {
    await sleep(300);
    let st;
    try {
      st = await endpoints.uploadStatus(id);
      misses = 0;
    } catch (e) {
      // The server finishes regardless; ride out brief network trouble.
      if (!isRetryable(e) || ++misses > 30) throw e;
      continue;
    }
    if (st.state === "done") return sha256;
    if (st.state === "error") throw new ApiError(st.error?.code ?? "INTERNAL", st.error?.message ?? "Saving failed.", 500);
  }
}
