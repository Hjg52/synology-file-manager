import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "../../components/docs/MarkdownView";
import { nextTrack, timeLabel } from "../audio";
import { mediaKind } from "../media";
import { parseCsv } from "./csv";
import { formatNumber, readDocx, type Para } from "./docx";
import { readEpub } from "./epub";
import { readPptx } from "./pptx";
import { openZip } from "./testZip";
import { cellRef, columnName, formatValue, readXlsx } from "./xlsx";
import { parseXml, resolvePath, safeHref } from "./xml";

const W = 'xmlns:w="http://w" xmlns:r="http://r" xmlns:a="http://a"';
const rels = (...list: [id: string, type: string, target: string, external?: boolean][]) =>
  `<Relationships>${list.map(([i, t, g, x]) => `<Relationship Id="${i}" Type="http://x/${t}" Target="${g}"${x ? ' TargetMode="External"' : ""}/>`).join("")}</Relationships>`;

describe("file kinds", () => {
  it("opens the new types and leaves old Office formats as downloads", () => {
    const kinds = ["a.MD", "a.csv", "a.tsv", "a.docx", "a.xlsm", "a.pptx", "a.epub", "a.zip", "a.heic", "a.doc", "a.7z", "a.constructor"].map((n) => mediaKind(n, false));
    expect(kinds).toEqual(["markdown", "csv", "csv", "docx", "xlsx", "pptx", "epub", "zip", "image-thumb", null, null, null]);
  });
});

describe("csv", () => {
  it("handles quotes, line breaks in cells, other delimiters and a missing last newline", () => {
    expect(parseCsv('a,b\r\n"x, ""y""","1\n2"\n,')).toEqual([["a", "b"], ['x, "y"', "1\n2"], ["", ""]]);
    expect(parseCsv("\ufeffa;b\n1,5;2")).toEqual([["a", "b"], ["1,5", "2"]]);
    expect(parseCsv('"never closed\nx')).toEqual([["never closed\nx"]]);
    expect(parseCsv("")).toEqual([]);
  });
});

describe("xml helpers", () => {
  it("refuses document types, so entity bombs can't start", () => {
    expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>')).toThrow("damaged");
  });
  it("keeps only web and mail links", () => {
    expect(safeHref("https://a.b/c")).toBe("https://a.b/c");
    for (const u of ["javascript:alert(1)", " JaVaScRiPt:x", "data:text/html,x", "file:///etc", "//evil", "/api/auth/logout", ""]) expect(safeHref(u), u).toBeUndefined();
  });
  it("resolves paths inside the zip only", () => {
    expect(resolvePath("a/b/c.xml", "../d.png")).toBe("a/d.png");
    expect(resolvePath("a/b.xml", "../../../../etc/passwd")).toBe("etc/passwd");
  });
});

describe("markdown", () => {
  it("renders structure, shows HTML as text and never loads or links anything unsafe", () => {
    const { container } = render(<Markdown text={'# Title\n\n**bold** [ok](https://a.b) [bad](javascript:alert(1))\n\n<img src=x onerror=alert(1)>\n\n![cat](https://tracker/x.png)\n\n- [x] done\n\n| a | b |\n|--|--|\n| 1 | 2 |\n'} />);
    expect(container.querySelector("h1")?.textContent).toBe("Title");
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://a.b"]);
    expect(links[0]!.rel).toBe("noopener noreferrer");
    expect(container.querySelectorAll("td")).toHaveLength(2);
    expect(container.querySelector("input[type=checkbox]")).toBeChecked();
  });
});

describe("word", () => {
  const doc = (body: string, extra: Record<string, string> = {}, list: Parameters<typeof rels> = []) =>
    openZip({ "_rels/.rels": rels(["r", "officeDocument", "word/document.xml"]), "word/document.xml": `<w:document ${W}><w:body>${body}</w:body></w:document>`, "word/_rels/document.xml.rels": rels(...list), ...extra }).then(readDocx);
  const texts = (d: { blocks: unknown[] }) => (d.blocks as Para[]).map((p) => (p.marker !== undefined ? `${p.marker} ` : "") + p.runs.map((r) => (r.t === "text" ? r.text : `<${r.t}>`)).join(""));

  it("reads text, inherited styles, tracked changes and links", async () => {
    const d = await doc(
      `<w:p><w:pPr><w:pStyle w:val="H"/></w:pPr><w:r><w:t>Head</w:t></w:r></w:p>
       <w:p><w:r><w:rPr><w:b/><w:color w:val="FF0000"/></w:rPr><w:t>red</w:t></w:r><w:ins><w:r><w:t> new</w:t></w:r></w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del>
       <w:hyperlink r:id="ok"><w:r><w:t> link</w:t></w:r></w:hyperlink><w:hyperlink r:id="bad"><w:r><w:t> bad</w:t></w:r></w:hyperlink></w:p>`,
      { "word/styles.xml": `<w:styles ${W}><w:style w:type="paragraph" w:styleId="B"><w:rPr><w:sz w:val="40"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="H"><w:name w:val="heading 2"/><w:basedOn w:val="B"/></w:style></w:styles>` },
      [["s", "styles", "styles.xml"], ["ok", "hyperlink", "https://a.b", true], ["bad", "hyperlink", "javascript:alert(1)", true]],
    );
    expect(texts(d)).toEqual(["Head", "red new link bad"]);
    const [head, body] = d.blocks as Para[];
    expect(head!.heading).toBe(2);
    expect(head!.runs[0]).toMatchObject({ style: { size: 20 } });
    expect(body!.runs[0]).toMatchObject({ style: { bold: true, color: "#FF0000" } });
    expect(body!.runs.map((r) => (r.t === "text" ? r.href : null))).toEqual([undefined, undefined, "https://a.b", undefined]);
  });

  it("numbers nested lists and restarts inner ones", async () => {
    const li = (l: number, t: string) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${l}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;
    const d = await doc(li(0, "a") + li(1, "b") + li(1, "c") + li(0, "d") + li(1, "e"), {
      "word/numbering.xml": `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2)"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    }, [["n", "numbering", "numbering.xml"]]);
    expect(texts(d)).toEqual(["1. a", "1.a) b", "1.b) c", "2. d", "2.a) e"]);
  });

  it("merges table cells and never fetches linked pictures", async () => {
    const pic = (id: string) => `<w:p><w:r><w:drawing><a:blip r:embed="${id}"/></w:drawing></w:r></w:p>`;
    const tc = (pr: string, t: string) => `<w:tc><w:tcPr>${pr}</w:tcPr><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:tc>`;
    const d = await doc(`<w:tbl><w:tr>${tc('<w:vMerge w:val="restart"/>', "tall")}${tc('<w:gridSpan w:val="2"/>', "wide")}</w:tr><w:tr>${tc("<w:vMerge/>", "")}${tc("", "x")}${tc("", "y")}</w:tr></w:tbl>${pic("in")}${pic("out")}`, {}, [["in", "image", "media/1.png"], ["out", "image", "https://tracker/x.png", true]]);
    const t = d.blocks[0]!;
    expect(t.t === "table" && t.rows.map((r) => r.map((c) => [c.rowSpan, c.colSpan]))).toEqual([[[2, 1], [1, 2]], [[1, 1], [1, 1]]]);
    expect((d.blocks[1] as Para).runs).toMatchObject([{ t: "image", part: "word/media/1.png" }]);
    expect((d.blocks[2] as Para).runs).toEqual([]);
  });

  it("formats list numbers", () => {
    expect([formatNumber(28, "lowerLetter"), formatNumber(1994, "upperRoman"), formatNumber(3, "decimal")]).toEqual(["bb", "MCMXCIV", "3"]);
  });
});

describe("excel", () => {
  it("formats values like Excel does", () => {
    const f = (v: number, c: string) => formatValue(v, c);
    expect(f(1234.5, "#,##0.00")).toBe("1,234.50");
    expect(f(0.256, "0.0%")).toBe("25.6%");
    expect(f(-5, '#,##0;(#,##0)')).toBe("(5)");
    expect(f(-5, "0.00")).toBe("-5.00");
    expect(f(12, '"£"#,##0.00')).toBe("£12.00");
    expect(f(12, "[$€-407]#,##0")).toBe("€12");
    expect(f(1500000, '0.0,,"M"')).toBe("1.5M");
    expect(f(46112, "yyyy-mm-dd")).toBe("2026-03-31");
    expect(f(46112.75, "dd/mm/yyyy hh:mm")).toBe("31/03/2026 18:00");
    expect(f(46112.75, "h:mm AM/PM")).toBe("6:00 PM");
    expect(f(1, "d mmm yyyy")).toBe("1 Jan 1900");
    expect(f(1.5, "[h]:mm")).toBe("36:00");
    expect(f(0.1 + 0.2, "General")).toBe("0.3");
    expect(f(7, "000")).toBe("007");
  });

  it("reads sheets: shared text, dates, merges, and values instead of formulas; hidden sheets stay out", async () => {
    const book = await readXlsx(await openZip({
      "_rels/.rels": rels(["r", "officeDocument", "xl/workbook.xml"]),
      "xl/workbook.xml": `<workbook ${W}><sheets><sheet name="One" r:id="a"/><sheet name="Secret" state="hidden" r:id="b"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": rels(["a", "worksheet", "worksheets/1.xml"], ["b", "worksheet", "worksheets/2.xml"], ["s", "sharedStrings", "sharedStrings.xml"], ["t", "styles", "styles.xml"]),
      "xl/sharedStrings.xml": "<sst><si><t>Hi</t></si><si><r><t>A</t></r><r><t>B</t></r><rPh><t>no</t></rPh></si></sst>",
      "xl/styles.xml": '<styleSheet><fonts><font/><font><b/></font></fonts><fills><fill/></fills><cellXfs><xf/><xf numFmtId="14" fontId="1"/></cellXfs></styleSheet>',
      "xl/worksheets/1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="3"><c r="B3" s="1"><v>46112</v></c><c r="C3"><f>1+1</f><v>2</v></c></row></sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>',
    }));
    expect(book.sheets).toEqual(["One"]);
    const s = await book.load(0);
    expect(s.columns).toBe(3);
    expect(s.rows[0]).toEqual([{ text: "Hi", style: undefined, colSpan: 2, rowSpan: 1 }, null, { text: "AB", style: undefined }]);
    expect(s.rows[2]![1]).toMatchObject({ text: "2026-03-31", style: { bold: true } });
    expect(s.rows[2]![2]!.text).toBe("2");
  });

  it("converts cell names", () => {
    expect(cellRef("BC12")).toEqual([11, 54]);
    expect([0, 25, 26, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "ZZ", "AAA"]);
  });
});

describe("powerpoint", () => {
  it("places shapes, inheriting position, size and theme colour from the layout and master", async () => {
    const P = 'xmlns:p="http://p" xmlns:a="http://a" xmlns:r="http://r"';
    const ph = (xfrm: string, text: string) => `<p:sp><p:nvSpPr><p:cNvPr id="1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm}</p:spPr>${text}</p:sp>`;
    const deck = await readPptx(await openZip({
      "_rels/.rels": rels(["r", "officeDocument", "ppt/presentation.xml"]),
      "ppt/presentation.xml": `<p:presentation ${P}><p:sldIdLst><p:sldId id="256" r:id="s"/></p:sldIdLst><p:sldSz cx="1000" cy="500"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": rels(["s", "slide", "slides/1.xml"]),
      "ppt/slides/1.xml": `<p:sld ${P}><p:cSld><p:spTree>${ph("", "<p:txBody><a:bodyPr/><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:txBody>")}
        <p:grpSp><p:grpSpPr><a:xfrm><a:off x="500" y="0"/><a:ext cx="500" cy="500"/><a:chOff x="0" y="0"/><a:chExt cx="100" cy="100"/></a:xfrm></p:grpSpPr>
        <p:sp><p:spPr><a:xfrm><a:off x="50" y="50"/><a:ext cx="50" cy="50"/></a:xfrm><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></p:spPr></p:sp></p:grpSp></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/_rels/1.xml.rels": rels(["l", "slideLayout", "../slideLayouts/1.xml"]),
      "ppt/slideLayouts/1.xml": `<p:sldLayout ${P}><p:cSld><p:spTree>${ph('<a:xfrm><a:off x="100" y="50"/><a:ext cx="800" cy="100"/></a:xfrm>', "")}</p:spTree></p:cSld></p:sldLayout>`,
      "ppt/slideLayouts/_rels/1.xml.rels": rels(["m", "slideMaster", "../slideMasters/1.xml"]),
      "ppt/slideMasters/1.xml": `<p:sldMaster ${P}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg><p:spTree/></p:cSld><p:clrMap bg1="dk1" tx1="lt1"/><p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"><a:defRPr sz="4400"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle></p:txStyles></p:sldMaster>`,
      "ppt/slideMasters/_rels/1.xml.rels": rels(["t", "theme", "../theme/1.xml"]),
      "ppt/theme/1.xml": `<a:theme ${P}><a:themeElements><a:clrScheme><a:dk1><a:srgbClr val="102030"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1></a:clrScheme></a:themeElements></a:theme>`,
    }));
    expect(deck.count).toBe(1);
    const s = await deck.load(0);
    expect(s.background).toBe("#102030");
    expect(s.shapes[0]).toMatchObject({ x: 0.1, y: 0.1, w: 0.8, h: 0.2, paras: [{ align: "center", runs: [{ text: "Hello", size: 44, color: "#ffffff" }] }] });
    expect(s.shapes[1]).toMatchObject({ x: 0.75, y: 0.5, w: 0.25, h: 0.5, fill: "#00ff00" });
  });
});

describe("epub", () => {
  const book = (page: string, extra: Record<string, string> = {}) =>
    openZip({
      "META-INF/container.xml": '<container><rootfiles><rootfile full-path="OEBPS/b.opf"/></rootfiles></container>',
      "OEBPS/b.opf": '<package><metadata><title>T</title></metadata><manifest><item id="n" href="nav.xhtml" properties="nav"/><item id="a" href="a%201.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      "OEBPS/nav.xhtml": '<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body><nav><ol><li><a href="a%201.xhtml">One</a></li><li><a href="b.xhtml#x">Two</a></li></ol></nav></body></html>',
      "OEBPS/a 1.xhtml": page,
      "OEBPS/b.xhtml": "<html><body><p id='x'>b</p></body></html>",
      "OEBPS/pic.png": "x",
      ...extra,
    }).then(readEpub);

  it("keeps allowed tags only: no scripts, styles, handlers, frames or outside pictures", async () => {
    const b = await book(`<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "x.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><title/><script>1</script></head>
      <body onload="x()"><p style="position:fixed" onclick="x()">Hi&nbsp;<b>you</b></p><script>alert(1)</script><style>p{}</style><iframe src="https://x"/><form><input/></form>
      <img src="https://tracker/x.png"/><img src="pic.png" onerror="x()"/><a href="javascript:x()">j</a><a href="b.xhtml#x">to b</a><a href="https://a.b">web</a></body></html>`);
    expect(b.toc).toEqual([{ chapter: 0, anchor: undefined, label: "One", depth: 0 }, { chapter: 1, anchor: "x", label: "Two", depth: 0 }]);
    const nodes = (await b.load(0)).filter((n) => typeof n !== "string");
    expect(nodes).toEqual([
      { tag: "p", children: ["Hi\u00a0", { tag: "b", children: ["you"] }] },
      { tag: "img", image: "OEBPS/pic.png", alt: "", children: [] },
      { tag: "a", href: undefined, to: undefined, children: ["j"] },
      { tag: "a", href: undefined, to: { chapter: 1, anchor: "x" }, children: ["to b"] },
      { tag: "a", href: "https://a.b", children: ["web"] },
    ]);
  });

  it("reads pages that aren't well-formed", async () => {
    const b = await book("<html><body><p>one<p>two<br></body></html>");
    expect(JSON.stringify(await b.load(0))).toContain("two");
  });

  it("says when a book is copy-protected", async () => {
    await expect(book("<html/>", { "META-INF/encryption.xml": '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>' })).rejects.toThrow("copy-protected");
  });
});

describe("audio", () => {
  it("picks the next song in order, on repeat, and shuffled without repeats", () => {
    const paths = ["a", "b", "c"];
    const o = { shuffle: false, wrap: false, played: new Set<string>() };
    expect([nextTrack(paths, 0, o), nextTrack(paths, 2, o), nextTrack(paths, 2, { ...o, wrap: true })]).toEqual([1, null, 0]);
    expect(nextTrack(paths, 0, { ...o, shuffle: true, played: new Set(["a", "b"]) })).toBe(2);
    expect(nextTrack(paths, 2, { ...o, shuffle: true, played: new Set(paths) })).toBeNull();
    expect(nextTrack(["a"], 0, { ...o, shuffle: true, wrap: true, played: new Set(["a"]) })).toBe(0);
  });
  it("labels time", () => expect([timeLabel(5), timeLabel(65), timeLabel(3661), timeLabel(NaN)]).toEqual(["0:05", "1:05", "1:01:01", "0:00"]));
});
