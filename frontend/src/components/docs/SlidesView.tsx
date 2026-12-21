import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { readPptx, type Deck, type SlidePara, type SlideShape } from "../../lib/docs/pptx";
import type { Zip } from "../../lib/docs/zip";
import { DocLink, Notice, usePart, useZip, ZipImage, type DocProps } from "./shared";

/** All slides under each other, each read when it scrolls near. */
export default function SlidesView(props: DocProps) {
  const open = useZip(props, readPptx);
  if (!open) return null;
  return (
    <div className="flex h-full w-full max-w-5xl flex-col">
      <div tabIndex={0} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden rounded-md" aria-label="Slides">
        {Array.from({ length: open.doc.count }, (_, i) => (
          <SlideFrame key={i} zip={open.zip} deck={open.doc} n={i} />
        ))}
      </div>
      <Notice>Simplified preview. Download the file for the exact look.</Notice>
    </div>
  );
}

function SlideFrame({ zip, deck, n }: { zip: Zip; deck: Deck; n: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(n === 0);
  useEffect(() => {
    if (near || !ref.current) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "800px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [near]);
  return (
    <section ref={ref} aria-label={`Slide ${n + 1} of ${deck.count}`} className="mx-auto mb-4" style={{ maxWidth: `calc((100dvh - 11rem) * ${deck.ratio})` }}>
      <div className="relative w-full overflow-hidden rounded bg-white text-black [container-type:inline-size]" style={{ aspectRatio: deck.ratio }}>
        {near && <SlideBody zip={zip} deck={deck} n={n} />}
      </div>
      <p className="tabular pt-1 text-center text-xs text-white/50">{n + 1}</p>
    </section>
  );
}

function SlideBody({ zip, deck, n }: { zip: Zip; deck: Deck; n: number }) {
  const { value: slide, error } = usePart(() => deck.load(n), n);
  if (!slide) return <div className="absolute inset-0 flex items-center justify-center text-sm text-neutral-500">{error ?? <Loader2 className="animate-spin" aria-label="Loading" />}</div>;
  // Text is sized in % of the slide's width, so a slide looks the same on a phone and a big screen.
  const pt = (v: number) => `${((v / deck.widthPt) * 100).toFixed(3)}cqw`;
  return (
    <div className="absolute inset-0" style={{ background: slide.background }}>
      {slide.shapes.map((s, i) => (
        <Shape key={i} zip={zip} s={s} pt={pt} />
      ))}
    </div>
  );
}

function Shape({ zip, s, pt }: { zip: Zip; s: SlideShape; pt: (v: number) => string }) {
  const box: CSSProperties = {
    left: `${s.x * 100}%`,
    top: `${s.y * 100}%`,
    width: `${s.w * 100}%`,
    height: `${s.h * 100}%`,
    rotate: s.rotate ? `${s.rotate}deg` : undefined,
    background: s.fill,
    border: s.line ? `max(1px, ${pt(1)}) solid ${s.line}` : undefined,
    borderRadius: s.round === "ellipse" ? "50%" : s.round ? pt(8) : undefined,
    justifyContent: { top: "flex-start", center: "center", bottom: "flex-end" }[s.anchor],
  };
  return (
    <div className="absolute flex flex-col" style={box}>
      {s.image && <ZipImage zip={zip} part={s.image} alt={s.alt} className="absolute inset-0 h-full w-full" style={{ borderRadius: "inherit" }} />}
      {s.note && <span className="m-auto text-center text-neutral-500" style={{ fontSize: pt(14) }}>{s.note}</span>}
      {s.paras.length > 0 && (
        <div className="relative" style={{ padding: `${pt(3.6)} ${pt(7.2)}` }}>
          <Paras paras={s.paras} pt={pt} />
        </div>
      )}
      {s.table && (
        <table className="w-full table-fixed border-collapse">
          <colgroup>
            {s.tableColumns?.map((w, i) => <col key={i} style={{ width: `${w * 100}%` }} />)}
          </colgroup>
          <tbody>
            {s.table.map((r, y) => (
              <tr key={y}>
                {r.map((c, x) => (
                  <td key={x} colSpan={c.colSpan} rowSpan={c.rowSpan} className="border border-black/20 align-top" style={{ background: c.fill, padding: pt(4) }}>
                    <Paras paras={c.paras} pt={pt} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Paras({ paras, pt }: { paras: SlidePara[]; pt: (v: number) => string }) {
  return paras.map((p, i) => (
    <p key={i} className="whitespace-pre-wrap break-words leading-[1.15]" style={{ textAlign: p.align, paddingLeft: p.level || p.bullet ? pt(18 * (p.level + (p.bullet ? 1 : 0))) : undefined, textIndent: p.bullet ? pt(-14) : undefined, marginBottom: pt(4), minHeight: pt((p.runs[0]?.size ?? 12) * 1.15) }}>
      {p.bullet && <span style={{ fontSize: pt(p.runs[0]?.size ?? 18), color: p.runs[0]?.color }}>{p.bullet} </span>}
      {p.runs.map((r, k) => {
        const span = (
          <span key={k} style={{ fontSize: pt(r.size), fontWeight: r.bold ? 700 : undefined, fontStyle: r.italic ? "italic" : undefined, textDecoration: r.underline ? "underline" : undefined, color: r.color }}>
            {r.text}
          </span>
        );
        return r.href ? <DocLink key={k} href={r.href}>{span}</DocLink> : span;
      })}
    </p>
  ));
}
