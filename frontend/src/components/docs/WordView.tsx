import { Fragment, type CSSProperties, type ReactNode } from "react";
import { readDocx, type Block, type Inline, type Para, type TextStyle } from "../../lib/docs/docx";
import type { Zip } from "../../lib/docs/zip";
import { DocLink, Notice, useZip, ZipImage, type DocProps } from "./shared";

/** Word document as one flowing page: easier to read on a phone than exact paper pages. */
export default function WordView(props: DocProps) {
  const open = useZip(props, readDocx);
  if (!open) return null;
  const { zip, doc } = open;
  return (
    <div className="flex h-full w-full max-w-4xl flex-col">
      <div tabIndex={0} data-own-swipe className="doc-page min-h-0 flex-1 overflow-auto rounded-md px-5 py-6 text-[11pt] leading-[1.45] md:px-16 md:py-12" aria-label="Document">
        <Blocks zip={zip} blocks={doc.blocks} />
        {doc.notes.length > 0 && (
          <div className="mt-10 border-t border-black/20 pt-3 text-[9pt]">
            {doc.notes.map((n) => (
              <div key={n.n} className="flex gap-2">
                <sup className="mt-2">{n.n}</sup>
                <div className="min-w-0 flex-1">
                  <Blocks zip={zip} blocks={n.blocks} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <Notice>{doc.truncated ? "This document is long, so only its first part is shown." : "Simplified preview."} Download the file for the exact layout.</Notice>
    </div>
  );
}

function Blocks({ zip, blocks }: { zip: Zip; blocks: Block[] }) {
  return blocks.map((b, i) =>
    b.t === "p" ? (
      <Paragraph key={i} zip={zip} p={b} />
    ) : (
      <div key={i} className="my-3 overflow-x-auto">
        <table className="border-collapse">
          <tbody>
            {b.rows.map((r, y) => (
              <tr key={y}>
                {r.map((c, x) => (
                  <td key={x} colSpan={c.colSpan} rowSpan={c.rowSpan} className="min-w-12 border border-black/25 px-2 py-0.5 align-top" style={{ background: c.background }}>
                    <Blocks zip={zip} blocks={c.blocks} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ),
  );
}

const SPACING = ["", "mt-5 mb-2 text-[18pt] font-semibold", "mt-4 mb-1.5 text-[14pt] font-semibold", "mt-3 mb-1 text-[12pt] font-semibold"];

function Paragraph({ zip, p }: { zip: Zip; p: Para }) {
  const Tag = p.heading && p.heading <= 6 ? (`h${p.heading}` as "h1") : "p";
  return (
    <>
      {p.pageBreak && <hr className="my-6 border-dashed border-black/20" />}
      <Tag
        // Off-screen paragraphs aren't laid out, which keeps long documents smooth.
        className={`min-h-[1.2em] whitespace-pre-wrap break-words [contain-intrinsic-size:auto_1.5em] [content-visibility:auto] ${p.heading ? (SPACING[p.heading] ?? "mt-3 mb-1 font-semibold") : "mb-1.5"}`}
        style={{ textAlign: p.align, paddingLeft: p.indent ? `min(${p.indent}pt, 40%)` : undefined }}
      >
        {p.marker !== undefined && <span className="mr-2 inline-block min-w-4 tabular">{p.marker}</span>}
        {p.runs.map((r, i) => (
          <Fragment key={i}>{inline(zip, r)}</Fragment>
        ))}
      </Tag>
    </>
  );
}

function inline(zip: Zip, r: Inline): ReactNode {
  if (r.t === "break") return <br />;
  if (r.t === "image") return <ZipImage zip={zip} part={r.part} alt={r.alt} className="h-auto max-w-full align-bottom" style={{ width: r.width, aspectRatio: r.width && r.height ? `${r.width} / ${r.height}` : undefined }} />;
  const span = <span style={css(r.style)}>{r.text}</span>;
  return r.href ? <DocLink href={r.href}>{span}</DocLink> : span;
}

function css(s: TextStyle): CSSProperties {
  return {
    fontWeight: s.bold === undefined ? undefined : s.bold ? 600 : 400,
    fontStyle: s.italic ? "italic" : undefined,
    textDecoration: [s.underline && "underline", s.strike && "line-through"].filter(Boolean).join(" ") || undefined,
    textTransform: s.caps ? "uppercase" : undefined,
    color: s.color,
    background: s.background,
    fontSize: s.vertical ? "0.75em" : s.size ? `${s.size}pt` : undefined,
    verticalAlign: s.vertical,
  };
}
