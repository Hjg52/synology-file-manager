/**
 * Small motion helpers. The look lives in index.css; these only start it.
 * They change classes directly instead of React state, so confirming one row
 * never re-renders a list of hundreds.
 */
function play(el: Element | null | undefined, cls: string): void {
  if (!(el instanceof HTMLElement)) return;
  el.classList.remove(cls);
  void el.offsetWidth; // restart the animation if it is already running
  el.classList.add(cls);
  const done = (e: AnimationEvent) => {
    if (e.target !== el) return; // a child's animation bubbled up
    el.classList.remove(cls);
    el.removeEventListener("animationend", done);
  };
  el.addEventListener("animationend", done);
}

/** Confirm that the thing you pressed took effect. */
export const pulse = (el: Element | null | undefined) => play(el, "pulse-once");

/** Point out the item a finished action was about. */
export const spotlight = (el: Element | null | undefined) => play(el, "spotlight");

/**
 * Distance to move for a finger that has dragged `delta` past an edge: close
 * to the finger at first, then ever more resistance, never past `size`. Same
 * curve as iOS scroll views, so it feels native.
 */
export function rubberBand(delta: number, size: number, stiffness = 0.55): number {
  if (!size) return 0;
  const d = Math.abs(delta);
  return Math.sign(delta) * (1 - 1 / ((d * stiffness) / size + 1)) * size;
}
