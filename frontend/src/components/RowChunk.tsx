import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/** Rows per block. Small enough that a block coming into view is cheap, large enough that there are few to watch. */
export const CHUNK_ROWS = 50;
/** Blocks are shown this far before they scroll into view, so a fast flick doesn't meet a gap. */
const MARGIN = "1600px 0px";

/**
 * A block of table rows that takes itself out of layout while it is far off
 * screen, with a spacer of the same height in its place. The rows stay in the
 * page (only hidden), so their loaded thumbnails aren't fetched from the NAS
 * again on the way back. Done on the elements directly: scrolling must not
 * re-render the list.
 */
export function RowChunk({ children }: { children: ReactNode }) {
  const rows = useRef<HTMLTableSectionElement>(null);
  const spacer = useRef<HTMLTableSectionElement>(null);
  // Set here and not as a prop, so React never puts it back.
  useLayoutEffect(() => void (spacer.current!.hidden = true), []);
  useEffect(() => {
    const el = rows.current!;
    const gap = spacer.current!;
    if (typeof IntersectionObserver === "undefined") return;
    // Whichever of the two is hidden has no box and never counts as in view.
    const io = new IntersectionObserver(
      (entries) => {
        const last = (t: Element) => entries.filter((e) => e.target === t).at(-1);
        if (el.hidden) {
          if (last(gap)?.isIntersecting) showChunk(el);
        } else if (last(el)?.isIntersecting === false) {
          const height = el.offsetHeight;
          if (!height) return;
          (gap.firstElementChild as HTMLElement).style.height = `${height}px`;
          gap.hidden = false;
          el.hidden = true;
        }
      },
      { root: el.closest("main"), rootMargin: MARGIN },
    );
    io.observe(el);
    io.observe(gap);
    return () => io.disconnect();
  }, []);
  return (
    <>
      <tbody ref={rows}>{children}</tbody>
      <tbody ref={spacer} aria-hidden>
        <tr>
          <td className="p-0" />
        </tr>
      </tbody>
    </>
  );
}

function showChunk(el: HTMLElement) {
  el.hidden = false;
  (el.nextElementSibling as HTMLElement).hidden = true;
}

/** Bring a row or tile into view, also when its block is out of layout. */
export function revealItem(el: HTMLElement | null) {
  const block = el?.closest<HTMLElement>("tbody[hidden]");
  if (block) showChunk(block);
  el?.scrollIntoView({ block: "nearest" });
}
