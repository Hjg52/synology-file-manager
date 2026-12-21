import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/**
 * Crossfade between icons with a little blur. Every state is stacked in the
 * same cell, so size and position never shift. Decorative: the button around
 * it carries the label.
 */
export function IconSwap<K extends string>({ show, icons, className = "" }: { show: NoInfer<K>; icons: Record<K, ReactNode>; className?: string }) {
  return (
    <span className={`icon-swap ${className}`} aria-hidden>
      {(Object.keys(icons) as K[]).map((k) => (
        <span key={k} data-on={k === show}>
          {icons[k]}
        </span>
      ))}
    </span>
  );
}

/** A little longer than --dur-move, so the closing transition always finishes. */
const COLLAPSE_MS = 280;

/**
 * Expands in place (height and opacity) and folds away again. Closed content
 * is inert at once and then removed, so it can't be tabbed to and nothing
 * hidden stays in the page. `appear`: also animate when it is created open.
 */
export function Collapse({ open, id, children, className = "", appear = false }: { open: boolean; id?: string; children: ReactNode; className?: string; appear?: boolean }) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open && !appear);
  const box = useRef<HTMLDivElement>(null);
  // While closing, keep showing what was there: callers often drop the data at once.
  const last = useRef(children);
  if (open) last.current = children;

  if (open && !mounted) setMounted(true);
  useLayoutEffect(() => {
    if (!mounted) return;
    void box.current?.offsetHeight; // lay out the closed state first, or there is nothing to animate from
    setShown(open);
  }, [open, mounted]);
  useEffect(() => {
    if (open) return;
    const t = setTimeout(() => setMounted(false), COLLAPSE_MS);
    return () => clearTimeout(t);
  }, [open]);

  if (!mounted) return null;
  return (
    <div ref={box} id={id} className={`collapse-box ${className}`} data-open={shown} inert={!open}>
      <div>{last.current}</div>
    </div>
  );
}
