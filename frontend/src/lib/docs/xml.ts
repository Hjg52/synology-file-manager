import { DocError, type Zip } from "./zip";

/** XML helpers for the Office and EPUB readers. Elements are matched by local name, so any prefix works. */

export function decodeXml(b: Uint8Array): string {
  const enc = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-8";
  return new TextDecoder(enc).decode(b);
}

/** Parses into an inert document (no scripts, no loading). Document types are refused: Office never uses them and they allow entity bombs. */
export function parseXml(text: string): Element {
  if (/<!DOCTYPE/i.test(text)) throw new DocError("This file is damaged.");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new DocError("This file is damaged.");
  return doc.documentElement;
}

export async function readXml(zip: Zip, name: string): Promise<Element | null> {
  const b = await zip.read(name);
  return b ? parseXml(decodeXml(b)) : null;
}

export function* kids(el: Element | null | undefined, name?: string): Generator<Element> {
  for (let c = el?.firstElementChild ?? null; c; c = c.nextElementSibling) if (!name || c.localName === name) yield c;
}

/** First child by local name, following a path: kid(el, "spPr", "xfrm"). */
export function kid(el: Element | null | undefined, ...path: string[]): Element | null {
  let at: Element | null = el ?? null;
  for (const name of path) at = at ? (kids(at, name).next().value ?? null) : null;
  return at;
}

export function attr(el: Element | null | undefined, name: string): string | null {
  if (!el) return null;
  const plain = el.getAttribute(name);
  if (plain !== null) return plain;
  for (const a of el.attributes) if (a.localName === name) return a.value;
  return null;
}

/** A namespaced attribute only (`r:id` next to a plain `id`). */
export function relAttr(el: Element | null | undefined, name: string): string | null {
  for (const a of el?.attributes ?? []) if (a.localName === name && a.prefix) return a.value;
  return null;
}

export const num = (v: string | null | undefined): number | null => {
  const n = v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** `val` of an on/off element: present without a value means on. */
export function onOff(el: Element | null): boolean | undefined {
  if (!el) return undefined;
  const v = attr(el, "val");
  return !(v === "0" || v === "false" || v === "off" || v === "none");
}

/** Only links that leave for a normal website or mail program; everything else (javascript:, file:, …) is dropped. */
export function safeHref(url: string | null | undefined): string | undefined {
  return url && /^(https?:\/\/|mailto:)/i.test(url.trim()) ? url.trim() : undefined;
}

/** Resolve a path inside the zip. Lookup key only. */
export function resolvePath(base: string, target: string): string {
  const parts = target.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const s of target.split("/")) {
    if (s === "..") parts.pop();
    else if (s && s !== ".") parts.push(s);
  }
  return parts.join("/");
}

export interface Rel {
  type: string;
  /** Path in the zip, or the outside URL when `external`. */
  target: string;
  external: boolean;
}

export async function readRels(zip: Zip, part: string): Promise<Map<string, Rel>> {
  const slash = part.lastIndexOf("/") + 1;
  const root = await readXml(zip, `${part.slice(0, slash)}_rels/${part.slice(slash)}.rels`);
  const out = new Map<string, Rel>();
  for (const r of kids(root, "Relationship")) {
    const external = attr(r, "TargetMode") === "External";
    const target = attr(r, "Target") ?? "";
    out.set(attr(r, "Id") ?? "", { type: (attr(r, "Type") ?? "").split("/").pop()!, target: external ? target : resolvePath(part, target), external });
  }
  return out;
}

/** The main part of an Office file, whatever it is called. */
export async function mainPart(zip: Zip, fallback: string): Promise<string> {
  for (const r of (await readRels(zip, "")).values()) if (r.type === "officeDocument" && zip.has(r.target)) return r.target;
  if (zip.has(fallback)) return fallback;
  throw new DocError("This file is damaged or isn't what its name says.");
}
