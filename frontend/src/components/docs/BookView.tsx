import { AArrowDown, AArrowUp, ChevronLeft, ChevronRight, Loader2, Moon, Sun } from "lucide-react";
import { createElement, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { readEpub, type Book, type BookNode } from "../../lib/docs/epub";
import type { Zip } from "../../lib/docs/zip";
import { DocLink, TOOL, usePart, useZip, ZipImage, type DocProps } from "./shared";

/**
 * EPUB reader: one chapter at a time, with contents, text size and a dark page.
 * The reading position is deliberately not remembered: it would leave a trace
 * of what was read in the browser or on the server.
 */
export default function BookView(props: DocProps) {
  const open = useZip(props, readEpub);
  return open ? <Reader zip={open.zip} book={open.doc} /> : null;
}

const VOID = new Set(["hr", "br"]);
const TABLE = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

function Reader({ zip, book }: { zip: Zip; book: Book }) {
  const [at, setAt] = useState<{ chapter: number; anchor?: string }>({ chapter: 0 });
  const [size, setSize] = useState(17);
  const [dark, setDark] = useState(true);
  const box = useRef<HTMLDivElement>(null);
  const { value: nodes, error } = usePart(() => book.load(at.chapter), at.chapter);
  const step = (d: number) => setAt((a) => ({ chapter: Math.min(Math.max(a.chapter + d, 0), book.chapters - 1) }));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as Element | null)?.closest?.("select, input")) return;
      if (e.key === "ArrowRight") step(1);
      else if (e.key === "ArrowLeft") step(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!nodes || !box.current) return;
    const goal = at.anchor && [...box.current.querySelectorAll("[data-anchor]")].find((e) => e.getAttribute("data-anchor") === at.anchor);
    if (goal) goal.scrollIntoView();
    else box.current.scrollTop = 0;
  }, [nodes, at]);

  const page = useMemo(() => {
    const draw = (n: BookNode, key: number, parent: string): ReactNode => {
      if (typeof n === "string") return TABLE.has(parent) && !n.trim() ? null : n;
      if (n.tag === "img") return <ZipImage key={key} zip={zip} part={n.image!} alt={n.alt} className="h-auto max-h-[80vh] max-w-full" />;
      const children = VOID.has(n.tag) ? undefined : n.children.map((c, i) => draw(c, i, n.tag));
      if (n.href) return <DocLink key={key} href={n.href}>{children}</DocLink>;
      if (n.to) {
        const to = n.to;
        return (
          <button key={key} data-anchor={n.id} className="inline text-left text-[var(--book-link)] underline" onClick={() => setAt(to)}>
            {children}
          </button>
        );
      }
      // `tag` comes from the reader's allow-list, never straight from the book.
      return createElement(n.tag === "a" ? "span" : n.tag, { key, "data-anchor": n.id, colSpan: n.colSpan, rowSpan: n.rowSpan }, children);
    };
    return nodes?.map((n, i) => draw(n, i, "")) ?? null;
  }, [nodes, zip]);

  // The contents entry this chapter belongs to: the last one that starts at or before it.
  let current = -1;
  book.toc.forEach((t, i) => {
    if (t.chapter <= at.chapter && (current < 0 || t.chapter > book.toc[current]!.chapter)) current = i;
  });
  const chosen = book.toc.findIndex((t) => t.chapter === at.chapter && t.anchor === at.anchor);
  return (
    <div className="flex h-full w-full max-w-3xl flex-col">
      <div className="flex shrink-0 items-center gap-1 pb-1">
        {book.toc.length > 0 && (
          <select
            aria-label="Contents"
            value={chosen >= 0 ? chosen : current}
            onChange={(e) => {
              const t = book.toc[Number(e.target.value)];
              if (t) setAt({ chapter: t.chapter, anchor: t.anchor });
            }}
            className="h-8 min-w-0 flex-1 truncate rounded-lg bg-white/10 px-2 text-base text-white md:text-xs pointer-coarse:h-10 [&>option]:text-black"
          >
            {current < 0 && <option value={-1}>Contents</option>}
            {book.toc.map((t, i) => (
              <option key={i} value={i}>
                {"\u2003".repeat(t.depth) + t.label}
              </option>
            ))}
          </select>
        )}
        <span className="flex-1" />
        <button className={TOOL} onClick={() => setSize((s) => Math.max(12, s - 2))} disabled={size <= 12} aria-label="Smaller text"><AArrowDown size={17} /></button>
        <button className={TOOL} onClick={() => setSize((s) => Math.min(31, s + 2))} disabled={size >= 31} aria-label="Bigger text"><AArrowUp size={17} /></button>
        <button className={TOOL} onClick={() => setDark((d) => !d)} aria-label={dark ? "Light page" : "Dark page"}>{dark ? <Sun size={16} /> : <Moon size={16} />}</button>
      </div>
      <div
        ref={box}
        tabIndex={0}
        aria-label={book.title || "Book"}
        data-own-swipe
        className={`doc-prose doc-book min-h-0 flex-1 overflow-y-auto overflow-x-hidden rounded-md px-5 py-8 md:px-14 ${dark ? "doc-book-dark" : "doc-page"}`}
        style={{ fontSize: size }}
      >
        {page ?? <div className="flex h-full items-center justify-center text-sm opacity-60">{error ?? <Loader2 className="animate-spin" aria-label="Loading" />}</div>}
      </div>
      <div className="flex shrink-0 items-center justify-between pt-1">
        <button className={TOOL} onClick={() => step(-1)} disabled={at.chapter === 0}><ChevronLeft size={16} /> Back</button>
        <span className="tabular text-xs text-white/50">Part {at.chapter + 1} of {book.chapters}</span>
        <button className={TOOL} onClick={() => step(1)} disabled={at.chapter >= book.chapters - 1}>Next <ChevronRight size={16} /></button>
      </div>
    </div>
  );
}
