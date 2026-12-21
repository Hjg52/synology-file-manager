import { formatNumber, hex } from "./docx";
import { attr, kid, kids, mainPart, num, readRels, readXml, relAttr, safeHref, type Rel } from "./xml";
import { DocError, type Zip } from "./zip";

/**
 * PowerPoint (.pptx) reader: each slide as positioned boxes of text, pictures,
 * tables and simple shapes, with placeholders and colours inherited from the
 * layout, master and theme. No animations, media or macros.
 */

export interface SlideRun {
  text: string;
  /** Points. */
  size: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
  href?: string;
}
export interface SlidePara {
  align?: "left" | "center" | "right" | "justify";
  bullet?: string;
  level: number;
  runs: SlideRun[];
}
export interface SlideShape {
  /** Position and size as fractions of the slide. */
  x: number;
  y: number;
  w: number;
  h: number;
  rotate: number;
  fill?: string;
  line?: string;
  round?: "ellipse" | "rounded";
  anchor: "top" | "center" | "bottom";
  paras: SlidePara[];
  image?: string;
  alt?: string;
  table?: { paras: SlidePara[]; fill?: string; colSpan: number; rowSpan: number }[][];
  tableColumns?: number[];
  /** Something the preview can't draw, named instead of silently missing. */
  note?: string;
}
export interface Slide {
  background: string;
  shapes: SlideShape[];
}
export interface Deck {
  count: number;
  /** Width / height. */
  ratio: number;
  /** Slide width in points, to scale text. */
  widthPt: number;
  load(index: number): Promise<Slide>;
}

type Colors = (el: Element | null) => string | undefined;
interface Part {
  root: Element;
  rels: Map<string, Rel>;
}
interface Context {
  slide: Part;
  layout: Part | null;
  master: Part | null;
  colors: Colors;
  defaults: Element | null;
  w: number;
  h: number;
}
interface Frame {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface Transform {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
}

const MAX_SHAPES = 1500;

export async function readPptx(zip: Zip): Promise<Deck> {
  const main = await mainPart(zip, "ppt/presentation.xml");
  const root = await readXml(zip, main);
  const rels = await readRels(zip, main);
  const w = num(attr(kid(root, "sldSz"), "cx")) || 12_192_000;
  const h = num(attr(kid(root, "sldSz"), "cy")) || 6_858_000;
  const slides = [...kids(kid(root, "sldIdLst"), "sldId")].map((s) => rels.get(relAttr(s, "id") ?? "")?.target).filter((t) => t !== undefined);
  if (!slides.length) throw new DocError("This presentation has no slides.");
  const cache = new Map<string, Promise<Part | null>>();
  const part = (name: string | undefined): Promise<Part | null> => {
    if (!name) return Promise.resolve(null);
    let p = cache.get(name);
    if (!p) {
      p = (async () => {
        const el = await readXml(zip, name);
        return el && { root: el, rels: await readRels(zip, name) };
      })();
      cache.set(name, p);
    }
    return p;
  };
  const next = (p: Part | null, type: string) => part([...(p?.rels.values() ?? [])].find((r) => r.type === type && !r.external)?.target);
  return {
    count: slides.length,
    ratio: w / h,
    widthPt: w / 12_700,
    load: async (i) => {
      const slide = await part(slides[i]);
      if (!slide) throw new DocError("This file is damaged.");
      const layout = await next(slide, "slideLayout");
      const master = await next(layout, "slideMaster");
      const theme = await next(master, "theme");
      const colors = themeColors(theme?.root ?? null, kid(slide.root, "clrMapOvr", "overrideClrMapping") ?? kid(master?.root, "clrMap"));
      return buildSlide({ slide, layout, master, colors, defaults: kid(root, "defaultTextStyle"), w, h }, theme?.root ?? null);
    },
  };
}

// ---- Colours ----------------------------------------------------------------

function themeColors(theme: Element | null, map: Element | null): Colors {
  const scheme = new Map<string, string>();
  for (const c of kids(kid(theme, "themeElements", "clrScheme"))) {
    const v = c.firstElementChild;
    const color = hex(attr(v, "val")) ?? hex(attr(v, "lastClr"));
    if (color) scheme.set(c.localName, color);
  }
  const fallback: Record<string, string> = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };
  return (el) => {
    for (const c of kids(el)) {
      let color: string | undefined;
      if (c.localName === "srgbClr") color = hex(attr(c, "val"));
      else if (c.localName === "sysClr") color = hex(attr(c, "lastClr"));
      else if (c.localName === "schemeClr") {
        const name = attr(c, "val") ?? "";
        color = scheme.get(attr(map, name) ?? fallback[name] ?? name);
      } else if (c.localName === "prstClr") color = { white: "#ffffff", black: "#000000", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", gray: "#808080" }[attr(c, "val") ?? ""];
      if (color) return adjust(color, c);
    }
    return undefined;
  };
}

function adjust(color: string, mods: Element): string {
  let rgb = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
  let alpha = 1;
  for (const m of kids(mods)) {
    const v = (num(attr(m, "val")) ?? 100_000) / 100_000;
    if (m.localName === "lumMod" || m.localName === "lumOff") {
      const [h, s, l] = toHsl(rgb);
      rgb = fromHsl(h!, s!, Math.min(1, Math.max(0, m.localName === "lumMod" ? l! * v : l! + v)));
    } else if (m.localName === "shade") rgb = rgb.map((c) => c * v);
    else if (m.localName === "tint") rgb = rgb.map((c) => 1 - (1 - c) * v);
    else if (m.localName === "alpha") alpha = Math.min(1, Math.max(0, v));
  }
  const out = rgb.map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255));
  return alpha < 1 ? `rgb(${out.join(" ")} / ${alpha})` : `#${out.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

function toHsl([r, g, b]: number[]): number[] {
  const max = Math.max(r!, g!, b!);
  const min = Math.min(r!, g!, b!);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const h = max === r ? ((g! - b!) / d + 6) % 6 : max === g ? (b! - r!) / d + 2 : (r! - g!) / d + 4;
  return [h / 6, d / (1 - Math.abs(2 * l - 1)), l];
}

function fromHsl(h: number, s: number, l: number): number[] {
  const f = (n: number) => {
    const k = (n + h * 12) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** Solid colour of a fill; a gradient is shown as its first stop. */
function fillOf(el: Element | null, colors: Colors): string | undefined {
  return colors(kid(el, "solidFill")) ?? colors(kid(el, "gradFill", "gsLst", "gs"));
}

// ---- Slides -----------------------------------------------------------------

function buildSlide(cx: Context, theme: Element | null): Slide {
  const shapes: SlideShape[] = [];
  const tree = (p: Part | null) => kid(p?.root, "cSld", "spTree");
  const showsMaster = attr(cx.layout?.root, "showMasterSp") !== "0";
  const slideShowsMaster = attr(cx.slide.root, "showMasterSp") !== "0";
  const none: Transform = { dx: 0, dy: 0, sx: 1, sy: 1 };
  // Logos and decoration sit on the master and layout; their placeholders are only templates.
  if (slideShowsMaster && showsMaster) collect(tree(cx.master), cx.master!, cx, none, shapes, true, 0);
  if (slideShowsMaster) collect(tree(cx.layout), cx.layout!, cx, none, shapes, true, 0);
  collect(tree(cx.slide), cx.slide, cx, none, shapes, false, 0);

  let background: string | undefined;
  for (const p of [cx.slide, cx.layout, cx.master]) {
    const bg = kid(p?.root, "cSld", "bg");
    if (!bg) continue;
    const picture = p!.rels.get(relAttr(kid(bg, "bgPr", "blipFill", "blip"), "embed") ?? "");
    if (picture && !picture.external) shapes.unshift({ x: 0, y: 0, w: 1, h: 1, rotate: 0, anchor: "top", paras: [], image: picture.target });
    background = fillOf(kid(bg, "bgPr"), cx.colors) ?? cx.colors(kid(bg, "bgRef"));
    break;
  }
  const light = kid(theme, "themeElements", "clrScheme", "lt1")?.firstElementChild;
  return { background: background ?? hex(attr(light, "val")) ?? hex(attr(light, "lastClr")) ?? "#ffffff", shapes };
}

function collect(tree: Element | null, part: Part, cx: Context, t: Transform, out: SlideShape[], template: boolean, depth: number) {
  if (!tree || depth > 12) return;
  for (let el of kids(tree)) {
    if (out.length >= MAX_SHAPES) return;
    if (el.localName === "AlternateContent") {
      const inner = (kid(el, "Fallback") ?? kid(el, "Choice"))?.firstElementChild;
      if (!inner) continue;
      el = inner;
    }
    const nv = [...kids(el)].find((k) => /^nv.*Pr$/.test(k.localName));
    const c = kid(nv, "cNvPr");
    if (attr(c, "hidden") === "1") continue;
    const ph = kid(nv, "nvPr", "ph");
    if (template && ph) continue;
    const alt = attr(c, "descr") ?? undefined;
    if (el.localName === "grpSp") {
      const x = kid(el, "grpSpPr", "xfrm");
      const f = frameOf(x);
      const inner = frameOf(x, "chOff", "chExt");
      const sx = f && inner?.w ? f.w / inner.w : 1;
      const sy = f && inner?.h ? f.h / inner.h : 1;
      const g = f && inner ? { dx: t.dx + t.sx * (f.x - inner.x * sx), dy: t.dy + t.sy * (f.y - inner.y * sy), sx: t.sx * sx, sy: t.sy * sy } : t;
      collect(el, part, cx, g, out, template, depth + 1);
    } else if (el.localName === "sp" || el.localName === "cxnSp") {
      const s = shape(el, ph, part, cx, t);
      if (s) out.push({ ...s, alt });
    } else if (el.localName === "pic") {
      const parents = ph ? inherited(ph, cx) : [];
      const f = frameOf(kid(el, "spPr", "xfrm")) ?? parents.map((p) => frameOf(kid(p, "spPr", "xfrm"))).find(Boolean);
      if (!f) continue;
      const rel = part.rels.get(relAttr(kid(el, "blipFill", "blip"), "embed") ?? "");
      const picture = rel && !rel.external ? { image: rel.target } : { note: "Picture not included in the file" };
      out.push({ ...place(f, t, cx), rotate: rotation(kid(el, "spPr", "xfrm")), anchor: "top", paras: [], alt, ...picture });
    } else if (el.localName === "graphicFrame") {
      const f = frameOf(kid(el, "xfrm"));
      if (!f) continue;
      const base = { ...place(f, t, cx), rotate: 0, anchor: "top" as const, paras: [], alt };
      const tbl = kid(el, "graphic", "graphicData", "tbl");
      if (tbl) out.push({ ...base, ...table(tbl, part, cx) });
      else out.push({ ...base, note: /chart/.test(attr(kid(el, "graphic", "graphicData"), "uri") ?? "") ? "Chart: download the file to see it" : "Diagram: download the file to see it" });
    }
  }
}

function frameOf(x: Element | null, off = "off", ext = "ext"): Frame | null {
  const o = kid(x, off);
  const e = kid(x, ext);
  if (!o || !e) return null;
  return { x: num(attr(o, "x")) ?? 0, y: num(attr(o, "y")) ?? 0, w: num(attr(e, "cx")) ?? 0, h: num(attr(e, "cy")) ?? 0 };
}
const rotation = (x: Element | null) => (num(attr(x, "rot")) ?? 0) / 60_000;
const place = (f: Frame, t: Transform, cx: Context): Frame => ({ x: (t.dx + f.x * t.sx) / cx.w, y: (t.dy + f.y * t.sy) / cx.h, w: (f.w * t.sx) / cx.w, h: (f.h * t.sy) / cx.h });

/** The layout's and master's version of a placeholder, nearest first. */
function inherited(ph: Element, cx: Context): Element[] {
  const type = attr(ph, "type") ?? "body";
  const idx = attr(ph, "idx");
  const same = (a: string, b: string) => a === b || (/^(ctrT|t)itle$/.test(a) && /^(ctrT|t)itle$/.test(b)) || (["body", "subTitle", "obj"].includes(a) && ["body", "subTitle", "obj"].includes(b));
  const find = (p: Part | null, byIdx: boolean) => {
    const all = [...kids(kid(p?.root, "cSld", "spTree"), "sp")].map((sp) => ({ sp, ph: kid(sp, "nvSpPr", "nvPr", "ph") })).filter((x) => x.ph);
    return ((byIdx && idx !== null ? all.find((x) => attr(x.ph, "idx") === idx) : undefined) ?? all.find((x) => same(attr(x.ph, "type") ?? "body", type)))?.sp;
  };
  return [find(cx.layout, true), find(cx.master, false)].filter((x) => x !== undefined);
}

function shape(el: Element, ph: Element | null, part: Part, cx: Context, t: Transform): Omit<SlideShape, "alt"> | null {
  const parents = ph ? inherited(ph, cx) : [];
  const spPr = kid(el, "spPr");
  const f = frameOf(kid(spPr, "xfrm")) ?? parents.map((p) => frameOf(kid(p, "spPr", "xfrm"))).find(Boolean);
  if (!f) return null;
  const chain = [el, ...parents];
  const geometry = attr(kid(spPr, "prstGeom"), "prst");
  const noFill = kid(spPr, "noFill");
  const fill = noFill ? undefined : (chain.map((s) => fillOf(kid(s, "spPr"), cx.colors)).find(Boolean) ?? cx.colors(kid(el, "style", "fillRef")));
  const ln = kid(spPr, "ln");
  const line = kid(ln, "noFill") ? undefined : (fillOf(ln, cx.colors) ?? (attr(kid(el, "style", "lnRef"), "idx") !== "0" ? cx.colors(kid(el, "style", "lnRef")) : undefined));
  const body = kid(el, "txBody");
  const anchor = chain.map((s) => attr(kid(s, "txBody", "bodyPr"), "anchor")).find(Boolean);
  const type = attr(ph, "type") ?? "body";
  const masterStyle = kid(cx.master?.root, "txStyles", !ph ? "otherStyle" : /title/i.test(type) ? "titleStyle" : ["dt", "ftr", "sldNum"].includes(type) ? "otherStyle" : "bodyStyle");
  const styles = [...chain.map((s) => kid(s, "txBody", "lstStyle")), masterStyle, cx.defaults].filter((x) => x !== null);
  const picture = part.rels.get(relAttr(kid(spPr, "blipFill", "blip"), "embed") ?? "");
  const paras = body ? paragraphs(body, styles, part, cx, cx.colors(kid(el, "style", "fontRef"))) : [];
  const text = paras.some((p) => p.runs.some((r) => r.text.trim()));
  if (!text && !fill && !line && !picture) return null; // an empty placeholder
  return {
    ...place(f, t, cx),
    rotate: rotation(kid(spPr, "xfrm")),
    fill,
    line,
    round: geometry === "ellipse" ? "ellipse" : geometry === "roundRect" ? "rounded" : undefined,
    anchor: anchor === "ctr" ? "center" : anchor === "b" ? "bottom" : "top",
    paras: text ? paras : [],
    image: picture && !picture.external ? picture.target : undefined,
  };
}

function paragraphs(body: Element, styles: Element[], part: Part, cx: Context, fallbackColor?: string): SlidePara[] {
  const scale = (num(attr(kid(body, "bodyPr", "normAutofit"), "fontScale")) ?? 100_000) / 100_000;
  const counters: number[] = [];
  const out: SlidePara[] = [];
  for (const p of kids(body, "p")) {
    const pPr = kid(p, "pPr");
    const level = Math.min(Math.max(num(attr(pPr, "lvl")) ?? 0, 0), 8);
    const levels = [pPr, ...styles.map((s) => kid(s, `lvl${level + 1}pPr`))].filter((x) => x !== null);
    const algn = levels.map((l) => attr(l, "algn")).find(Boolean);
    const runDefaults = levels.map((l) => kid(l, "defRPr")).filter((x) => x !== null);
    const runs: SlideRun[] = [];
    for (const r of kids(p)) {
      if (r.localName === "br") {
        if (runs.length) runs.at(-1)!.text += "\n";
        else runs.push({ text: "\n", size: 18 * scale });
        continue;
      }
      if (r.localName !== "r" && r.localName !== "fld") continue;
      const props = [kid(r, "rPr"), ...runDefaults].filter((x) => x !== null);
      const first = (name: string) => props.map((x) => attr(x, name)).find((v) => v !== null);
      const underline = first("u");
      const link = part.rels.get(relAttr(kid(props[0], "hlinkClick"), "id") ?? "");
      runs.push({
        text: kid(r, "t")?.textContent ?? "",
        size: Math.min(((num(first("sz")) ?? 1800) / 100) * scale, 400),
        bold: first("b") === "1" || first("b") === "true",
        italic: first("i") === "1" || first("i") === "true",
        underline: underline !== undefined && underline !== "none",
        color: fillOf(kid(r, "rPr"), cx.colors) ?? fallbackColor ?? runDefaults.map((x) => fillOf(x, cx.colors)).find(Boolean),
        href: link?.external ? safeHref(link.target) : undefined,
      });
    }
    let bullet: string | undefined;
    for (const l of levels) {
      const b = [...kids(l)].find((k) => ["buNone", "buChar", "buAutoNum", "buBlip"].includes(k.localName));
      if (!b) continue;
      if (b.localName === "buAutoNum") {
        counters[level] = (counters[level] ?? (num(attr(b, "startAt")) ?? 1) - 1) + 1;
        const kind = attr(b, "type") ?? "";
        bullet = `${formatNumber(counters[level]!, /^alphaLc/.test(kind) ? "lowerLetter" : /^alphaUc/.test(kind) ? "upperLetter" : /^romanLc/.test(kind) ? "lowerRoman" : /^romanUc/.test(kind) ? "upperRoman" : "decimal")}${/ParenR$|ParenBoth$/.test(kind) ? ")" : "."}`;
      } else if (b.localName !== "buNone") {
        const c = attr(b, "char") ?? "•";
        // Symbol-font bullets (Wingdings) would show as unrelated letters.
        bullet = /^[•◦▪–—\-»›○●■□➢✓*]$/u.test(c) ? c : "•";
      }
      break;
    }
    if (!bullet || !/[.)]$/.test(bullet)) counters.length = Math.min(counters.length, level);
    else counters.length = level + 1;
    out.push({ align: algn === "ctr" ? "center" : algn === "r" ? "right" : algn === "just" ? "justify" : undefined, level, bullet: runs.some((r) => r.text.trim()) ? bullet : undefined, runs });
  }
  return out;
}

function table(tbl: Element, part: Part, cx: Context): Pick<SlideShape, "table" | "tableColumns"> {
  const columns = [...kids(kid(tbl, "tblGrid"), "gridCol")].map((c) => num(attr(c, "w")) ?? 1);
  const total = columns.reduce((a, b) => a + b, 0) || 1;
  const rows = [...kids(tbl, "tr")].map((tr) =>
    [...kids(tr, "tc")]
      .filter((tc) => attr(tc, "hMerge") !== "1" && attr(tc, "vMerge") !== "1")
      .map((tc) => ({
        paras: kid(tc, "txBody") ? paragraphs(kid(tc, "txBody")!, cx.defaults ? [cx.defaults] : [], part, cx) : [],
        fill: fillOf(kid(tc, "tcPr"), cx.colors),
        colSpan: Math.max(1, Math.min(num(attr(tc, "gridSpan")) ?? 1, 100)),
        rowSpan: Math.max(1, Math.min(num(attr(tc, "rowSpan")) ?? 1, 1000)),
      })),
  );
  return { table: rows, tableColumns: columns.map((c) => c / total) };
}
