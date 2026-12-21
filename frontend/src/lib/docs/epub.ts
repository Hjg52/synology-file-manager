import { attr, decodeXml, kid, kids, parseXml, readXml, resolvePath, safeHref } from "./xml";
import { DocError, type Zip } from "./zip";

/**
 * EPUB reader. Chapters are web pages, so they are the riskiest thing we open:
 * each is parsed into an inert document and copied, tag by tag, into plain
 * data using an allow-list. Scripts, styles, forms, frames, remote pictures
 * and every attribute not named here are left behind.
 */

export type BookNode = string | { tag: string; id?: string; href?: string; to?: { chapter: number; anchor?: string }; image?: string; alt?: string; colSpan?: number; rowSpan?: number; children: BookNode[] };
export interface TocItem {
  label: string;
  chapter: number;
  anchor?: string;
  depth: number;
}
export interface Book {
  title: string;
  author: string;
  chapters: number;
  toc: TocItem[];
  load(chapter: number): Promise<BookNode[]>;
}

const TAGS = new Set(
  "p div section article aside header footer main h1 h2 h3 h4 h5 h6 blockquote pre hr br ul ol li dl dt dd table thead tbody tfoot tr td th caption figure figcaption em strong i b u s small sub sup code kbd samp cite q abbr span mark ruby rt rp a".split(" "),
);
const DROP = new Set("script style head title link meta iframe frame object embed form input button select textarea audio video source template noscript math".split(" "));
const MAX_NODES = 60_000;

export async function readEpub(zip: Zip): Promise<Book> {
  const container = await readXml(zip, "META-INF/container.xml");
  const opf = attr(kid(container, "rootfiles", "rootfile"), "full-path");
  const root = opf ? await readXml(zip, opf) : null;
  if (!opf || !root) throw new DocError("This book is damaged or isn't an EPUB.");
  await refuseDrm(zip);

  const manifest = new Map([...kids(kid(root, "manifest"), "item")].map((i) => [attr(i, "id") ?? "", { path: resolvePath(opf, unescapePath(attr(i, "href") ?? "")), type: attr(i, "media-type") ?? "", props: (attr(i, "properties") ?? "").split(/\s+/) }]));
  const spine = kid(root, "spine");
  const chapters = [...kids(spine, "itemref")].map((i) => manifest.get(attr(i, "idref") ?? "")?.path).filter((p) => p !== undefined && zip.has(p)) as string[];
  if (!chapters.length) throw new DocError("This book has no readable pages.");
  const index = new Map(chapters.map((c, i) => [c, i]));
  const target = (from: string, href: string): { chapter: number; anchor?: string } | null => {
    const [path = "", anchor] = href.split("#");
    const chapter = index.get(path ? resolvePath(from, unescapePath(path)) : from);
    return chapter === undefined ? null : { chapter, anchor: anchor ? unescapePath(anchor) : undefined };
  };

  let toc: TocItem[] = [];
  try {
    const nav = [...manifest.values()].find((m) => m.props.includes("nav"));
    const ncx = manifest.get(attr(spine, "toc") ?? "") ?? [...manifest.values()].find((m) => m.type === "application/x-dtbncx+xml");
    if (nav) toc = readNav(await page(zip, nav.path), (h) => target(nav.path, h));
    if (!toc.length && ncx) toc = readNcx(await page(zip, ncx.path), (h) => target(ncx.path, h));
  } catch {
    // A broken contents page shouldn't stop the book from opening.
  }
  const meta = kid(root, "metadata");
  return {
    title: kid(meta, "title")?.textContent?.trim() ?? "",
    author: [...kids(meta, "creator")].map((c) => c.textContent?.trim()).filter(Boolean).join(", "),
    chapters: chapters.length,
    toc,
    load: async (i) => {
      const path = chapters[i]!;
      const doc = await page(zip, path);
      const body = [...kids(doc)].find((c) => c.localName.toLowerCase() === "body") ?? doc;
      return clean(body, path, target, (p) => zip.has(p));
    },
  };
}

function unescapePath(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Bought books are often encrypted. Font scrambling alone is fine: fonts aren't used. */
async function refuseDrm(zip: Zip) {
  const enc = await readXml(zip, "META-INF/encryption.xml");
  for (const d of kids(enc, "EncryptedData")) {
    const method = attr(kid(d, "EncryptionMethod"), "Algorithm") ?? "";
    if (!/idpf\.org\/2008\/embedding|ns\.adobe\.com\/pdf\/enc#RC/.test(method)) throw new DocError("This book is copy-protected and only opens in the shop's own app.");
  }
}

async function page(zip: Zip, path: string): Promise<Element> {
  const bytes = await zip.read(path, { max: 8 * 1024 * 1024 });
  if (!bytes) throw new DocError("This book is damaged.");
  // Drop the document type (so no entity definitions) and turn HTML's named entities into characters.
  const text = decodeXml(bytes).replace(/<!DOCTYPE[^>[]*(\[[^\]]*\])?[^>]*>/i, "");
  const known = new Map<string, string>();
  const xml = text.replace(/&([a-z][a-z0-9]{1,30});/gi, (all, name: string) => {
    if (/^(amp|lt|gt|quot|apos)$/.test(name)) return all;
    let v = known.get(name);
    if (v === undefined) {
      const c = new DOMParser().parseFromString(all, "text/html").body.textContent ?? "";
      known.set(name, (v = c === all ? `&amp;${name};` : c.replace(/[<&]/g, "")));
    }
    return v;
  });
  try {
    return parseXml(xml);
  } catch {
    // Not well-formed: read it as forgiving HTML. Also inert, nothing runs or loads.
    return new DOMParser().parseFromString(text, "text/html").documentElement;
  }
}

type Target = (href: string) => { chapter: number; anchor?: string } | null;

function readNav(doc: Element, target: Target): TocItem[] {
  const navs = [...doc.getElementsByTagName("*")].filter((e) => e.localName === "nav");
  const nav = navs.find((n) => attr(n, "type") === "toc") ?? navs[0];
  const out: TocItem[] = [];
  const walk = (ol: Element | null, depth: number) => {
    if (depth > 8) return;
    for (const li of kids(ol, "li")) {
      const a = kid(li, "a");
      const t = a && target(attr(a, "href") ?? "");
      if (t) out.push({ ...t, label: (a.textContent ?? "").replace(/\s+/g, " ").trim(), depth });
      walk(kid(li, "ol"), depth + 1);
    }
  };
  walk(kid(nav, "ol"), 0);
  return out;
}

function readNcx(doc: Element, target: Target): TocItem[] {
  const out: TocItem[] = [];
  const walk = (parent: Element | null, depth: number) => {
    if (depth > 8) return;
    for (const p of kids(parent, "navPoint")) {
      const t = target(attr(kid(p, "content"), "src") ?? "");
      if (t) out.push({ ...t, label: (kid(p, "navLabel", "text")?.textContent ?? "").replace(/\s+/g, " ").trim(), depth });
      walk(p, depth + 1);
    }
  };
  walk(kid(doc, "navMap"), 0);
  return out;
}

function clean(body: Element, path: string, target: (from: string, href: string) => { chapter: number; anchor?: string } | null, has: (part: string) => boolean): BookNode[] {
  let count = 0;
  const walk = (parent: Node, depth: number): BookNode[] => {
    const out: BookNode[] = [];
    for (const n of parent.childNodes) {
      if (++count > MAX_NODES) break;
      if (n.nodeType === Node.TEXT_NODE || n.nodeType === Node.CDATA_SECTION_NODE) {
        out.push(n.nodeValue ?? "");
        continue;
      }
      if (n.nodeType !== Node.ELEMENT_NODE) continue;
      const el = n as Element;
      const tag = el.localName.toLowerCase();
      if (DROP.has(tag)) continue;
      if (tag === "img" || tag === "image") {
        // `image` is how many covers are drawn (inside an svg element).
        const src = attr(el, tag === "img" ? "src" : "href") ?? "";
        const part = /^[a-z][a-z0-9+.-]*:/i.test(src) ? "" : resolvePath(path, unescapePath(src.split("#")[0]!));
        if (part && has(part)) out.push({ tag: "img", image: part, alt: attr(el, "alt") ?? "", children: [] });
        continue;
      }
      // Too deep to be a real page; React would run out of stack.
      const children = depth < 200 ? walk(el, depth + 1) : [];
      if (!TAGS.has(tag)) {
        out.push(...children);
        continue;
      }
      const node: Exclude<BookNode, string> = { tag, children };
      const id = attr(el, "id");
      if (id) node.id = id;
      if (tag === "a") {
        const href = attr(el, "href") ?? "";
        node.href = safeHref(href);
        if (href && !node.href) node.to = target(path, href) ?? undefined;
      }
      if (tag === "td" || tag === "th") {
        const span = (name: string) => Math.min(Math.max(Number(attr(el, name)) || 1, 1), 100);
        node.colSpan = span("colspan");
        node.rowSpan = span("rowspan");
      }
      out.push(node);
    }
    return out;
  };
  return walk(body, 0);
}
