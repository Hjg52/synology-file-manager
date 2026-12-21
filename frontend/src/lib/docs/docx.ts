import { attr, kid, kids, mainPart, num, onOff, readRels, readXml, relAttr, safeHref, type Rel } from "./xml";
import { DocError, type Zip } from "./zip";

/**
 * Word (.docx) reader: turns the document into plain data that the preview
 * draws with React. Text, styles, lists, tables, pictures and notes; not page
 * layout, headers or macros.
 */

export interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  caps?: boolean;
  hidden?: boolean;
  color?: string;
  background?: string;
  /** Points. */
  size?: number;
  vertical?: "super" | "sub";
}
export type Inline =
  | { t: "text"; text: string; style: TextStyle; href?: string }
  | { t: "break" }
  | { t: "image"; part: string; width?: number; height?: number; alt: string };
export interface Para {
  t: "p";
  heading?: number;
  align?: "left" | "center" | "right" | "justify";
  /** Left indent in points. */
  indent: number;
  marker?: string;
  pageBreak?: boolean;
  runs: Inline[];
}
export interface Cell {
  colSpan: number;
  rowSpan: number;
  background?: string;
  blocks: Block[];
}
export interface Table {
  t: "table";
  rows: Cell[][];
}
export type Block = Para | Table;
export interface DocxDoc {
  blocks: Block[];
  notes: { n: number; blocks: Block[] }[];
  truncated: boolean;
}

const MAX_BLOCKS = 6000;
const HIGHLIGHT: Record<string, string> = {
  yellow: "#ffff00", green: "#00ff00", cyan: "#00ffff", magenta: "#ff00ff", blue: "#0000ff", red: "#ff0000", darkBlue: "#000080", darkCyan: "#008080",
  darkGreen: "#008000", darkMagenta: "#800080", darkRed: "#800000", darkYellow: "#808000", darkGray: "#808080", lightGray: "#c0c0c0", black: "#000000",
};
export const hex = (v: string | null): string | undefined => (v && /^[0-9a-f]{6}$/i.test(v) ? `#${v}` : undefined);

interface ParaProps {
  heading?: number;
  align?: Para["align"];
  indent?: number;
  numId?: string;
  level?: number;
}
interface Style {
  basedOn: string | null;
  run: TextStyle;
  para: ParaProps;
}
interface Level {
  format: string;
  text: string;
  start: number;
  indent: number;
}

function runProps(el: Element | null): TextStyle {
  if (!el) return {};
  const s: TextStyle = {
    bold: onOff(kid(el, "b")),
    italic: onOff(kid(el, "i")),
    underline: onOff(kid(el, "u")),
    strike: onOff(kid(el, "strike")) ?? onOff(kid(el, "dstrike")),
    caps: onOff(kid(el, "caps")),
    hidden: onOff(kid(el, "vanish")),
    color: hex(attr(kid(el, "color"), "val")),
    background: HIGHLIGHT[attr(kid(el, "highlight"), "val") ?? ""] ?? hex(attr(kid(el, "shd"), "fill")),
  };
  const half = num(attr(kid(el, "sz"), "val"));
  if (half) s.size = Math.min(half / 2, 96);
  const v = attr(kid(el, "vertAlign"), "val");
  if (v === "superscript") s.vertical = "super";
  if (v === "subscript") s.vertical = "sub";
  return defined(s);
}

function paraProps(el: Element | null): ParaProps {
  if (!el) return {};
  const jc = attr(kid(el, "jc"), "val");
  const ind = kid(el, "ind");
  const left = num(attr(ind, "left") ?? attr(ind, "start"));
  const outline = num(attr(kid(el, "outlineLvl"), "val"));
  const list = kid(el, "numPr");
  return defined({
    align: jc === "center" ? "center" : jc === "right" || jc === "end" ? "right" : jc === "both" ? "justify" : jc ? "left" : undefined,
    indent: left === null ? undefined : left / 20,
    heading: outline !== null && outline < 9 ? outline + 1 : undefined,
    numId: attr(kid(list, "numId"), "val") ?? undefined,
    level: num(attr(kid(list, "ilvl"), "val")) ?? undefined,
  } satisfies ParaProps);
}

/** Drops undefined keys, so spreading a child style keeps what the parent set. */
function defined<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

export function formatNumber(n: number, format: string): string {
  if (format === "lowerLetter" || format === "upperLetter") {
    const s = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.min(Math.floor((n - 1) / 26) + 1, 8));
    return format === "upperLetter" ? s.toUpperCase() : s;
  }
  if (format === "lowerRoman" || format === "upperRoman") {
    let left = Math.min(n, 3999);
    let s = "";
    for (const [v, r] of [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]] as const)
      while (left >= v) (s += r), (left -= v);
    return format === "upperRoman" ? s.toUpperCase() : s;
  }
  return format === "decimalZero" && n < 10 ? `0${n}` : String(n);
}

export async function readDocx(zip: Zip): Promise<DocxDoc> {
  const main = await mainPart(zip, "word/document.xml");
  const rels = await readRels(zip, main);
  const partOf = (type: string) => [...rels.values()].find((r) => r.type === type && !r.external)?.target;
  const load = async (type: string) => {
    const p = partOf(type);
    return p ? await readXml(zip, p) : null;
  };
  const root = await readXml(zip, main);
  const body = kid(root, "body");
  if (!body) throw new DocError("This file is damaged.");
  const reader = new Reader(await load("styles"), await load("numbering"));
  const blocks = reader.blocks(body, rels);

  const notes: DocxDoc["notes"] = [];
  for (const kind of ["footnote", "endnote"] as const) {
    const part = partOf(`${kind}s`);
    const wanted = reader.noteRefs.filter((r) => r.kind === kind);
    if (!part || !wanted.length) continue;
    const byId = new Map([...kids(await readXml(zip, part), kind)].map((e) => [attr(e, "id"), e]));
    const noteRels = await readRels(zip, part);
    for (const w of wanted) {
      const el = byId.get(w.id);
      if (el) notes.push({ n: w.n, blocks: reader.blocks(el, noteRels) });
    }
  }
  notes.sort((a, b) => a.n - b.n);
  return { blocks, notes, truncated: reader.count >= MAX_BLOCKS };
}

class Reader {
  count = 0;
  readonly noteRefs: { kind: string; id: string; n: number }[] = [];
  private readonly styles = new Map<string, Style>();
  private readonly lists = new Map<string, { key: string; levels: Map<number, Level> }>();
  private readonly counters = new Map<string, number[]>();
  private baseRun: TextStyle = {};
  private defaultPara: string | null = null;

  constructor(styles: Element | null, numbering: Element | null) {
    this.baseRun = runProps(kid(styles, "docDefaults", "rPrDefault", "rPr"));
    for (const s of kids(styles, "style")) {
      const id = attr(s, "styleId") ?? "";
      const para = paraProps(kid(s, "pPr"));
      const m = /^heading (\d)$/i.exec(attr(kid(s, "name"), "val") ?? "");
      if (m) para.heading = Number(m[1]);
      if (/^title$/i.test(attr(kid(s, "name"), "val") ?? "")) para.heading = 1;
      this.styles.set(id, { basedOn: attr(kid(s, "basedOn"), "val"), run: runProps(kid(s, "rPr")), para });
      if (attr(s, "type") === "paragraph" && attr(s, "default") === "1") this.defaultPara = id;
    }
    const abstract = new Map<string, Map<number, Level>>();
    const readLevel = (l: Element): Level => ({
      format: attr(kid(l, "numFmt"), "val") ?? "decimal",
      text: attr(kid(l, "lvlText"), "val") ?? "",
      start: num(attr(kid(l, "start"), "val")) ?? 1,
      indent: (num(attr(kid(l, "pPr", "ind"), "left") ?? attr(kid(l, "pPr", "ind"), "start")) ?? 0) / 20,
    });
    for (const a of kids(numbering, "abstractNum"))
      abstract.set(attr(a, "abstractNumId") ?? "", new Map([...kids(a, "lvl")].map((l) => [num(attr(l, "ilvl")) ?? 0, readLevel(l)])));
    for (const n of kids(numbering, "num")) {
      const abs = attr(kid(n, "abstractNumId"), "val") ?? "";
      const id = attr(n, "numId") ?? "";
      const levels = new Map(abstract.get(abs));
      let own = false;
      for (const o of kids(n, "lvlOverride")) {
        const at = num(attr(o, "ilvl")) ?? 0;
        const base = kid(o, "lvl") ? readLevel(kid(o, "lvl")!) : levels.get(at);
        const start = num(attr(kid(o, "startOverride"), "val"));
        if (base) levels.set(at, start === null ? base : { ...base, start });
        own = true;
      }
      // Lists built on the same definition continue each other's numbers unless overridden.
      this.lists.set(id, { key: own ? `n${id}` : `a${abs}`, levels });
    }
  }

  private style(id: string | null): { run: TextStyle; para: ParaProps } {
    const chain: Style[] = [];
    for (let at = id; at && chain.length < 20; ) {
      const s = this.styles.get(at);
      if (!s) break;
      chain.unshift(s);
      at = s.basedOn;
    }
    return { run: Object.assign({}, ...chain.map((s) => s.run)) as TextStyle, para: Object.assign({}, ...chain.map((s) => s.para)) as ParaProps };
  }

  blocks(parent: Element, rels: Map<string, Rel>, depth = 0): Block[] {
    const out: Block[] = [];
    if (depth > 12) return out;
    for (const el of kids(parent)) {
      if (this.count >= MAX_BLOCKS) break;
      if (el.localName === "p") out.push(...this.paragraph(el, rels, depth));
      else if (el.localName === "tbl") out.push(this.table(el, rels, depth));
      else if (el.localName === "sdt") out.push(...this.blocks(kid(el, "sdtContent") ?? el, rels, depth + 1));
      else if (["ins", "moveTo", "customXml", "smartTag"].includes(el.localName)) out.push(...this.blocks(el, rels, depth + 1));
    }
    return out;
  }

  private paragraph(el: Element, rels: Map<string, Rel>, depth: number): Block[] {
    this.count++;
    const pPr = kid(el, "pPr");
    const style = this.style(attr(kid(pPr, "pStyle"), "val") ?? this.defaultPara);
    const props = { ...style.para, ...paraProps(pPr) };
    const p: Para = { t: "p", heading: props.heading, align: props.align, indent: props.indent ?? 0, runs: [] };
    if (onOff(kid(pPr, "pageBreakBefore"))) p.pageBreak = true;
    if (props.numId && props.numId !== "0") this.number(p, props);
    /** Text boxes hold whole paragraphs; they follow the paragraph they are anchored to. */
    const boxes: Block[] = [];
    this.inlines(el, { ...this.baseRun, ...style.run }, rels, p, boxes, depth, undefined);
    return [p, ...boxes];
  }

  private number(p: Para, props: ParaProps) {
    const list = this.lists.get(props.numId!);
    const at = Math.min(props.level ?? 0, 8);
    const level = list?.levels.get(at);
    if (!list || !level) return;
    const c = this.counters.get(list.key) ?? [];
    this.counters.set(list.key, c);
    c[at] = c[at] === undefined ? level.start : c[at]! + 1;
    c.length = at + 1; // deeper levels start over
    if (props.indent === undefined || props.indent === 0) p.indent = level.indent || 18 * (at + 1);
    p.marker =
      level.format === "none" ? "" : level.format === "bullet"
        ? ["•", "◦", "▪"][at % 3]!
        : level.text.replace(/%(\d)/g, (_, d: string) => {
            const i = Number(d) - 1;
            const l = list.levels.get(i);
            return formatNumber(c[i] ?? l?.start ?? 1, l?.format ?? "decimal");
          });
  }

  private inlines(parent: Element, base: TextStyle, rels: Map<string, Rel>, p: Para, boxes: Block[], depth: number, href: string | undefined) {
    if (depth > 24) return;
    for (const el of kids(parent)) {
      switch (el.localName) {
        case "r": {
          const rPr = kid(el, "rPr");
          const style = { ...base, ...this.style(attr(kid(rPr, "rStyle"), "val")).run, ...runProps(rPr) };
          if (!style.hidden) this.run(el, style, rels, p, boxes, depth, href);
          break;
        }
        case "hyperlink": {
          const rel = rels.get(relAttr(el, "id") ?? "");
          this.inlines(el, base, rels, p, boxes, depth + 1, rel?.external ? safeHref(rel.target) : undefined);
          break;
        }
        case "sdt":
          this.inlines(kid(el, "sdtContent") ?? el, base, rels, p, boxes, depth + 1, href);
          break;
        // Tracked changes are shown as if accepted: insertions in, deletions out.
        case "ins": case "moveTo": case "smartTag": case "customXml": case "fldSimple": case "dir": case "bdo":
          this.inlines(el, base, rels, p, boxes, depth + 1, href);
          break;
        case "oMath": case "oMathPara":
          p.runs.push({ t: "text", text: [...el.getElementsByTagName("*")].filter((x) => x.localName === "t").map((x) => x.textContent).join(""), style: { ...base, italic: true } });
          break;
      }
    }
  }

  private run(r: Element, style: TextStyle, rels: Map<string, Rel>, p: Para, boxes: Block[], depth: number, href: string | undefined) {
    const text = (s: string) => {
      const last = p.runs.at(-1);
      if (last?.t === "text" && last.style === style && last.href === href) last.text += s;
      else p.runs.push({ t: "text", text: s, style, href });
    };
    for (const el of kids(r)) {
      switch (el.localName) {
        case "t": text(el.textContent ?? ""); break;
        case "tab": text("\t"); break;
        case "noBreakHyphen": text("\u2011"); break;
        case "cr": p.runs.push({ t: "break" }); break;
        case "br":
          if (attr(el, "type") === "page") p.pageBreak ||= p.runs.length === 0;
          else p.runs.push({ t: "break" });
          break;
        case "sym": {
          const code = parseInt(attr(el, "char") ?? "", 16);
          // Symbol fonts live in the private-use area and have no Unicode text.
          if (code) text(code >= 0xf000 && code <= 0xf0ff ? "•" : String.fromCharCode(code));
          break;
        }
        case "footnoteReference": case "endnoteReference": {
          const n = this.noteRefs.length + 1;
          this.noteRefs.push({ kind: el.localName.slice(0, -9), id: attr(el, "id") ?? "", n });
          p.runs.push({ t: "text", text: String(n), style: { ...style, vertical: "super" } });
          break;
        }
        case "drawing": case "pict": case "object": this.drawing(el, rels, p, boxes, depth); break;
        case "AlternateContent": {
          const pick = kid(el, "Choice") ?? kid(el, "Fallback");
          for (const d of kids(pick)) this.drawing(d, rels, p, boxes, depth);
          break;
        }
      }
    }
  }

  private drawing(el: Element, rels: Map<string, Rel>, p: Para, boxes: Block[], depth: number) {
    const all = [...el.getElementsByTagName("*")];
    const box = all.find((x) => x.localName === "txbxContent");
    if (box) boxes.push(...this.blocks(box, rels, depth + 4));
    const extent = all.find((x) => x.localName === "extent");
    const alt = attr(all.find((x) => x.localName === "docPr"), "descr") ?? "";
    for (const x of all) {
      if (x.localName !== "blip" && x.localName !== "imagedata") continue;
      if (box?.contains(x)) continue;
      const rel = rels.get(relAttr(x, x.localName === "blip" ? "embed" : "id") ?? "");
      // Linked pictures live on some website or disk: never fetched.
      if (!rel || rel.external) continue;
      const px = (n: string) => {
        const v = num(attr(extent, n));
        return v ? Math.round(v / 9525) : undefined;
      };
      p.runs.push({ t: "image", part: rel.target, width: px("cx"), height: px("cy"), alt });
    }
  }

  private table(el: Element, rels: Map<string, Rel>, depth: number): Table {
    this.count++;
    const rows: Cell[][] = [];
    /** Cell currently spanning down in each grid column. */
    const open: (Cell | undefined)[] = [];
    const rowEls = [...kids(el)].flatMap((r) => (r.localName === "sdt" ? [...kids(kid(r, "sdtContent"), "tr")] : r.localName === "tr" ? [r] : []));
    for (const tr of rowEls) {
      if (this.count >= MAX_BLOCKS) break;
      const row: Cell[] = [];
      let col = num(attr(kid(tr, "trPr", "gridBefore"), "val")) ?? 0;
      for (const tc of kids(tr)) {
        const cellEl = tc.localName === "sdt" ? kid(tc, "sdtContent", "tc") : tc.localName === "tc" ? tc : null;
        if (!cellEl) continue;
        const pr = kid(cellEl, "tcPr");
        const colSpan = Math.max(1, Math.min(num(attr(kid(pr, "gridSpan"), "val")) ?? 1, 64));
        const merge = kid(pr, "vMerge");
        const above = open[col];
        if (merge && attr(merge, "val") !== "restart" && above) above.rowSpan++;
        else {
          const cell: Cell = { colSpan, rowSpan: 1, background: hex(attr(kid(pr, "shd"), "fill")), blocks: this.blocks(cellEl, rels, depth + 1) };
          row.push(cell);
          open[col] = merge ? cell : undefined;
        }
        col += colSpan;
      }
      rows.push(row);
    }
    return { t: "table", rows };
  }
}
