import { hex } from "./docx";
import { attr, decodeXml, kid, kids, mainPart, num, onOff, parseXml, readRels, readXml, relAttr } from "./xml";
import { DocError, type Zip } from "./zip";

/**
 * Excel (.xlsx) reader: the values Excel last saved, with number formats and
 * basic cell styling. Formulas are never evaluated and macros never touched.
 */

export interface CellStyle {
  bold?: boolean;
  italic?: boolean;
  color?: string;
  background?: string;
  align?: "left" | "center" | "right";
}
export interface SheetCell {
  text: string;
  numeric?: boolean;
  style?: CellStyle;
  colSpan?: number;
  rowSpan?: number;
}
export interface Sheet {
  /** Rows by position; empty rows and cells are holes. `null` = covered by a merged cell. */
  rows: (SheetCell | null | undefined)[][];
  columns: number;
  truncated: boolean;
}
export interface Workbook {
  sheets: string[];
  load(index: number): Promise<Sheet>;
}

export const MAX_ROWS = 5000;
export const MAX_COLS = 256;
/** A bigger sheet is cut after this much XML, at a row boundary. */
const MAX_SHEET_XML = 24 * 1024 * 1024;

/** "BC12" → [row 11, column 54]. */
export function cellRef(ref: string): [number, number] | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const c of m[1]!) col = col * 26 + c.charCodeAt(0) - 64;
  return [Number(m[2]) - 1, col - 1];
}

export function columnName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const BUILTIN: Record<number, string> = {
  1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00", 14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
  18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm", 37: "#,##0", 38: "#,##0", 39: "#,##0.00", 40: "#,##0.00",
  45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss", 48: "0.0E+0", 49: "@",
};
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The common part of Excel's number formats: dates, times, decimals, thousands, percent, currency. */
export function formatValue(v: number, format: string, date1904 = false): string {
  const sections = format.split(";");
  const negative = v < 0 && sections.length > 1 && sections[1] !== "";
  const raw = (negative ? sections[1]! : v === 0 && sections[2] ? sections[2] : sections[0]!).replace(/_./g, "").replace(/\*./g, "");
  const literal = (s: string) => s.replace(/"([^"]*)"|\\(.)/g, (_, q: string | undefined, c: string | undefined) => q ?? c ?? "").replace(/\[\$([^\]-]*)[^\]]*\]/g, "$1").replace(/\[[^\]]*\]/g, "");
  const bare = raw.replace(/"[^"]*"|\\./g, "").replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "");
  if (/[ymdhs]/i.test(bare.replace(/general/i, ""))) return formatDate(v, raw, date1904);
  if (raw === "" || /general|@/i.test(bare)) return general(v);
  const m = /[#0?][#0?,]*(?:\.[#0?]*,*)?(?:E[+-]?0+)?/i.exec(raw.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, (s) => "\u0001".repeat(s.length)));
  if (!m) return literal(raw);
  const pattern = m[0];
  let n = negative ? -v : v;
  if (bare.includes("%")) n *= 100;
  const [whole = "", frac = ""] = pattern.split(/e/i)[0]!.split(".");
  // Commas at the end scale by thousands: 1,500,000 as "0.0,," is 1.5.
  n /= 1000 ** (/,*$/.exec(whole)![0].length + /,*$/.exec(frac)![0].length);
  const max = Math.min(frac.replace(/,+$/, "").length, 20);
  const min = Math.min((frac.match(/0/g) ?? []).length, max);
  const text = /e/i.test(pattern)
    ? n.toExponential(max).replace(/e([+-])(\d)$/, "E$10$2").replace("e", "E")
    : n.toLocaleString("en-US", { useGrouping: whole.replace(/,+$/, "").includes(","), minimumFractionDigits: min, maximumFractionDigits: max, minimumIntegerDigits: Math.min(Math.max((whole.match(/0/g) ?? []).length, 1), 21) });
  return literal(raw.slice(0, m.index)) + text + literal(raw.slice(m.index + pattern.length));
}

function general(v: number): string {
  return Math.abs(v) >= 1e15 || (v !== 0 && Math.abs(v) < 1e-9) ? v.toExponential(5).replace("e", "E") : String(Number(v.toPrecision(11)));
}

function formatDate(v: number, format: string, date1904: boolean): string {
  // Excel's day 60 is 29 February 1900, which never existed.
  const days = date1904 ? v + 1462 : v < 60 ? v + 1 : v;
  const d = new Date(Math.round((days - 25569) * 86_400) * 1000);
  if (Number.isNaN(d.getTime())) return general(v);
  const half = /am\/pm|a\/p/i.test(format);
  const pad = (n: number, len: number) => String(n).padStart(len, "0");
  const tokens = format.match(/"[^"]*"|\\.|\[[^\]]*\]|am\/pm|a\/p|y+|m+|d+|h+|s+(?:\.0+)?|[^ymdhsa"\\[]+|./gi) ?? [];
  const isTime = (t: string | undefined, c: string) => t !== undefined && new RegExp(`^\\[?${c}`, "i").test(t);
  return tokens
    .map((t, i) => {
      const c = t[0]!.toLowerCase();
      if (c === '"') return t.slice(1, -1);
      if (c === "\\") return t[1] ?? "";
      if (/^\[h+\]$/i.test(t)) return String(Math.floor(v * 24 + 1e-9));
      if (/^\[m+\]$/i.test(t)) return String(Math.floor(v * 1440 + 1e-9));
      if (/^\[s+\]$/i.test(t)) return String(Math.round(v * 86_400));
      if (c === "[") return "";
      if (/^(am\/pm|a\/p)$/i.test(t)) return d.getUTCHours() < 12 ? "AM" : "PM";
      if (c === "y") return t.length > 2 ? String(d.getUTCFullYear()) : pad(d.getUTCFullYear() % 100, 2);
      if (c === "d") return t.length > 3 ? DAYS[d.getUTCDay()]! : t.length === 3 ? DAYS[d.getUTCDay()]!.slice(0, 3) : pad(d.getUTCDate(), t.length);
      if (c === "h") return pad(half ? d.getUTCHours() % 12 || 12 : d.getUTCHours(), t.length);
      if (c === "s") return pad(d.getUTCSeconds(), Math.min(t.length, 2));
      if (c === "m") {
        // "m" means minutes right after hours or right before seconds.
        const before = tokens.slice(0, i).filter((x) => /^\[?[ymdhs]/i.test(x)).at(-1);
        const after = tokens.slice(i + 1).find((x) => /^\[?[ymdhs]/i.test(x));
        if (t.length <= 2 && (isTime(before, "h") || isTime(after, "s"))) return pad(d.getUTCMinutes(), t.length);
        const name = MONTHS[d.getUTCMonth()]!;
        return t.length > 4 ? name[0]! : t.length === 4 ? name : t.length === 3 ? name.slice(0, 3) : pad(d.getUTCMonth() + 1, t.length);
      }
      return t;
    })
    .join("")
    .trim();
}

interface Format {
  code: string;
  style?: CellStyle;
}

/** Text of a shared or inline string, without the phonetic guide. */
function stringOf(el: Element): string {
  let s = "";
  for (const c of kids(el)) {
    if (c.localName === "t") s += c.textContent ?? "";
    else if (c.localName === "r") s += kid(c, "t")?.textContent ?? "";
  }
  return s;
}

export async function readXlsx(zip: Zip): Promise<Workbook> {
  const main = await mainPart(zip, "xl/workbook.xml");
  const root = await readXml(zip, main);
  const rels = await readRels(zip, main);
  const date1904 = onOff1(attr(kid(root, "workbookPr"), "date1904"));
  const sheets = [...kids(kid(root, "sheets"), "sheet")]
    .filter((s) => (attr(s, "state") ?? "visible") === "visible")
    .map((s) => ({ name: attr(s, "name") ?? "Sheet", rel: rels.get(relAttr(s, "id") ?? "") }))
    .filter((s) => s.rel?.type === "worksheet");
  if (!sheets.length) throw new DocError("This workbook has no sheets that can be shown.");
  const partOf = (type: string) => [...rels.values()].find((r) => r.type === type && !r.external)?.target;
  let shared: Promise<string[]> | null = null;
  let formats: Promise<Format[]> | null = null;
  const loadShared = async () => {
    const p = partOf("sharedStrings");
    const el = p ? await readXml(zip, p) : null;
    return [...kids(el, "si")].map(stringOf);
  };
  const loadFormats = async () => {
    const p = partOf("styles");
    return p ? readFormats(await readXml(zip, p)) : [];
  };
  return {
    sheets: sheets.map((s) => s.name),
    load: async (i) => {
      const part = sheets[i]!.rel!.target;
      const bytes = await zip.read(part, { max: MAX_SHEET_XML, partial: true });
      if (!bytes) throw new DocError("This file is damaged.");
      let xml = decodeXml(bytes);
      const cut = bytes.length >= MAX_SHEET_XML;
      if (cut) {
        const close = /<\/((?:\w+:)?)row>/.exec(xml);
        if (!close) throw new DocError("This sheet is too big to preview.");
        xml = `${xml.slice(0, xml.lastIndexOf(close[0]) + close[0].length)}</${close[1]!}sheetData></${close[1]!}worksheet>`;
      }
      return readSheet(parseXml(xml), await (shared ??= loadShared()), await (formats ??= loadFormats()), date1904, cut);
    },
  };
}

const onOff1 = (v: string | null) => v === "1" || v === "true";

function readFormats(root: Element | null): Format[] {
  const custom = new Map([...kids(kid(root, "numFmts"), "numFmt")].map((f) => [num(attr(f, "numFmtId")) ?? -1, attr(f, "formatCode") ?? ""]));
  const argb = (el: Element | null) => hex((attr(el, "rgb") ?? "").slice(-6));
  const fonts = [...kids(kid(root, "fonts"), "font")].map((f): CellStyle => ({ bold: onOff(kid(f, "b")), italic: onOff(kid(f, "i")), color: argb(kid(f, "color")) }));
  const fills = [...kids(kid(root, "fills"), "fill")].map((f) => (attr(kid(f, "patternFill"), "patternType") === "solid" ? argb(kid(f, "patternFill", "fgColor")) : undefined));
  return [...kids(kid(root, "cellXfs"), "xf")].map((x) => {
    const id = num(attr(x, "numFmtId")) ?? 0;
    const h = attr(kid(x, "alignment"), "horizontal");
    const style: CellStyle = {
      ...fonts[num(attr(x, "fontId")) ?? 0],
      background: fills[num(attr(x, "fillId")) ?? 0],
      align: h === "left" || h === "center" || h === "right" ? h : undefined,
    };
    return { code: custom.get(id) ?? BUILTIN[id] ?? "General", style: Object.values(style).some(Boolean) ? style : undefined };
  });
}

function readSheet(root: Element, shared: string[], formats: Format[], date1904: boolean, cut: boolean): Sheet {
  const rows: Sheet["rows"] = [];
  let truncated = cut;
  let columns = 0;
  let r = -1;
  for (const rowEl of kids(kid(root, "sheetData"), "row")) {
    r = (num(rowEl.getAttribute("r")) ?? r + 2) - 1;
    if (r >= MAX_ROWS) {
      truncated = true;
      break;
    }
    if (r < 0) continue;
    const row: Sheet["rows"][number] = (rows[r] ??= []);
    let c = -1;
    for (const cellEl of kids(rowEl, "c")) {
      c = cellRef(cellEl.getAttribute("r") ?? "")?.[1] ?? c + 1;
      if (c >= MAX_COLS) {
        truncated = true;
        break;
      }
      const f = formats[num(cellEl.getAttribute("s")) ?? 0];
      const type = cellEl.getAttribute("t") ?? "n";
      const v = kid(cellEl, "v")?.textContent ?? "";
      const cell: SheetCell = { text: v, style: f?.style };
      if (type === "s") cell.text = shared[Number(v)] ?? "";
      else if (type === "inlineStr") cell.text = kid(cellEl, "is") ? stringOf(kid(cellEl, "is")!) : "";
      else if (type === "b") cell.text = v === "1" ? "TRUE" : "FALSE";
      else if (type === "n" && v !== "") {
        const n = Number(v);
        if (Number.isFinite(n)) {
          cell.text = formatValue(n, f?.code ?? "General", date1904);
          cell.numeric = true;
        }
      }
      if (cell.text === "" && !cell.style?.background) continue;
      row[c] = cell;
      columns = Math.max(columns, c + 1);
    }
  }
  /** Cells covered so far; bounds the work a made-up list of huge merges can cause. */
  let covered = 0;
  for (const m of kids(kid(root, "mergeCells"), "mergeCell")) {
    const [a, b] = (attr(m, "ref") ?? "").split(":").map((x) => cellRef(x));
    if (!a || !b || a[0] >= rows.length || a[1] >= columns) continue;
    const bottom = Math.min(b[0], rows.length - 1);
    const right = Math.min(b[1], columns - 1);
    covered += (bottom - a[0] + 1) * (right - a[1] + 1);
    if (covered > 2_000_000) break;
    const top = ((rows[a[0]] ??= [])[a[1]] ??= { text: "" });
    if (!top) continue; // overlapping merges: keep the first
    top.colSpan = right - a[1] + 1;
    top.rowSpan = bottom - a[0] + 1;
    for (let y = a[0]; y <= bottom; y++) for (let x = a[1]; x <= right; x++) if (y !== a[0] || x !== a[1]) (rows[y] ??= [])[x] = null;
  }
  return { rows, columns, truncated };
}
