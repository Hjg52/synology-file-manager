/**
 * Pinch zoom for one picture or video inside the viewer.
 *
 * The page itself never zooms (lib/mobile.ts, TD-027), so this scales only the
 * element, with a CSS transform. Gestures are caught on the way down (capture)
 * and stopped once they belong to the zoom:
 * - a two-finger touch never reaches the page or the video's own controls
 *   (Safari turns a pinch on a video into full screen);
 * - while zoomed in, one finger moves the picture instead of swiping to the next.
 */
export const MAX_ZOOM = 6;
const DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 300;

export interface View {
  scale: number;
  /** Offset of the element's centre from where it sits unzoomed, in px. */
  x: number;
  y: number;
}
export interface Box {
  /** Unzoomed size of the element, and the size of the area it is shown in. */
  w: number;
  h: number;
  areaW: number;
  areaH: number;
  /** Unzoomed centre of the element relative to the centre of the area. */
  offX: number;
  offY: number;
}
export const FIT: View = { scale: 1, x: 0, y: 0 };

/** Keep the zoom in range and the picture's edges from coming inside the area. */
export function clampView(v: View, b: Box): View {
  const scale = Math.min(MAX_ZOOM, Math.max(1, v.scale));
  if (scale === 1) return FIT;
  const axis = (pos: number, size: number, area: number, off: number) => {
    const spare = (size * scale - area) / 2;
    return spare <= 0 ? 0 : Math.min(spare - off, Math.max(-spare - off, pos));
  };
  return { scale, x: axis(v.x, b.w, b.areaW, b.offX), y: axis(v.y, b.h, b.areaH, b.offY) };
}

/** Zoom so that the point under the fingers stays under them. `px`/`py` are relative to the unzoomed centre. */
export function zoomAt(v: View, scale: number, px: number, py: number): View {
  const s = Math.min(MAX_ZOOM, Math.max(1, scale));
  const k = s / v.scale;
  return { scale: s, x: px - (px - v.x) * k, y: py - (py - v.y) * k };
}

export interface Zoom {
  zoomBy: (factor: number) => void;
  reset: () => void;
  detach: () => void;
}

/**
 * Listen for zoom gestures on `area`. `target` returns the element to scale, or
 * null when what is showing can't be zoomed. `onChange` runs when a gesture
 * ends, not on every move: styles are set directly so phones keep up. `onTake`
 * runs when a touch that began as a possible swipe turns into a pinch.
 */
export function attachZoom(area: HTMLElement, target: () => HTMLElement | null, on: { onChange: (scale: number) => void; onTake: () => void }): Zoom {
  let view = FIT;
  /** This touch belongs to the zoom until every finger is lifted. */
  let owned = false;
  let moved = false;
  let last: { x: number; y: number; dist: number; fingers: number } | null = null;
  let tap: { t: number; x: number; y: number } | null = null;
  let mouse: { id: number; x: number; y: number } | null = null;

  const measure = (el: HTMLElement) => {
    const a = area.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    // The rect's centre moves with the pan but not with the zoom (it scales around its centre).
    const cx = r.left + r.width / 2 - view.x;
    const cy = r.top + r.height / 2 - view.y;
    const box: Box = { w: el.offsetWidth, h: el.offsetHeight, areaW: a.width, areaH: a.height, offX: cx - (a.left + a.width / 2), offY: cy - (a.top + a.height / 2) };
    return { cx, cy, box };
  };
  const apply = (el: HTMLElement, v: View, box: Box, smooth = false) => {
    view = clampView(v, box);
    el.style.transition = smooth ? "transform 180ms ease-out" : "none";
    el.style.transform = view === FIT ? "" : `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  };
  const report = () => on.onChange(view.scale);
  const own = (e: Event) => {
    e.stopPropagation();
    if (e.cancelable) e.preventDefault();
  };

  const fingers = (e: TouchEvent) => {
    const [a, b] = [e.touches[0]!, e.touches[1]];
    if (!b) return { x: a.clientX, y: a.clientY, dist: 0, fingers: 1 };
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), fingers: 2 };
  };

  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length === 1) {
      owned = false;
      moved = false;
    }
    if (!target()) return;
    last = fingers(e);
    if (e.touches.length > 1) {
      if (!owned) on.onTake();
      owned = true;
      moved = true;
      tap = null;
      own(e);
    } else if (view.scale > 1) {
      // Not prevented: a tap must still work as a click (play and pause).
      owned = true;
      e.stopPropagation();
    }
  };
  const onTouchMove = (e: TouchEvent) => {
    if (!owned) return;
    own(e);
    const el = target();
    if (!el || !last) return;
    const now = fingers(e);
    // A finger was added or lifted: carry on from here instead of jumping.
    if (now.fingers !== last.fingers) return void (last = now);
    if (Math.hypot(now.x - last.x, now.y - last.y) > 6) moved = true;
    if (!moved) return;
    const { cx, cy, box } = measure(el);
    let v = view;
    if (now.fingers === 2 && last.dist > 0) v = zoomAt(v, v.scale * (now.dist / last.dist), last.x - cx, last.y - cy);
    apply(el, { ...v, x: v.x + now.x - last.x, y: v.y + now.y - last.y }, box);
    last = now;
  };
  const onTouchEnd = (e: TouchEvent) => {
    const el = target();
    if (owned) {
      e.stopPropagation();
      // Lifting the fingers after a pinch or a drag isn't a tap.
      if (moved && e.cancelable) e.preventDefault();
      if (e.touches.length) return void (last = fingers(e));
      last = null;
      // Nearly back to normal size counts as back, so swiping works again.
      if (el && view.scale < 1.05) apply(el, FIT, measure(el).box, true);
      report();
    }
    if (moved || e.type === "touchcancel" || e.touches.length || !(el instanceof HTMLImageElement)) return;
    // Double tap on a picture. Videos keep their taps for the player.
    const t = e.changedTouches[0]!;
    if (tap && e.timeStamp - tap.t < DOUBLE_TAP_MS && Math.hypot(t.clientX - tap.x, t.clientY - tap.y) < 30) {
      tap = null;
      own(e); // also stops the browser's own double click from following
      toggle(el, t.clientX, t.clientY);
    } else tap = { t: e.timeStamp, x: t.clientX, y: t.clientY };
  };
  const toggle = (el: HTMLElement, x: number, y: number) => {
    const { cx, cy, box } = measure(el);
    apply(el, view.scale > 1 ? FIT : zoomAt(view, DOUBLE_TAP_ZOOM, x - cx, y - cy), box, true);
    report();
  };
  /** A swipe is not a tap, so the next tap can't complete a double tap. */
  const onSwipeMove = (e: TouchEvent) => {
    if (owned || !last || !e.touches[0]) return;
    if (Math.hypot(e.touches[0].clientX - last.x, e.touches[0].clientY - last.y) > 6) moved = true;
  };

  // Safari's own pinch events: never let them reach the page or the player.
  const onGesture = (e: Event) => own(e);

  // Computers: trackpad pinch and Ctrl+wheel zoom, double click, drag to move.
  const onWheel = (e: WheelEvent) => {
    const el = target();
    if (!el || (!e.ctrlKey && view.scale === 1)) return;
    own(e);
    const { cx, cy, box } = measure(el);
    if (e.ctrlKey) apply(el, zoomAt(view, view.scale * Math.exp(-Math.max(-50, Math.min(50, e.deltaY)) / 100), e.clientX - cx, e.clientY - cy), box);
    else apply(el, { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY }, box);
    report();
  };
  const onDblClick = (e: MouseEvent) => {
    const el = target();
    if (el instanceof HTMLImageElement && e.target === el) toggle(el, e.clientX, e.clientY);
  };
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 0 || view.scale === 1 || e.target !== target()) return;
    mouse = { id: e.pointerId, x: e.clientX, y: e.clientY };
    moved = false;
  };
  const onPointerMove = (e: PointerEvent) => {
    const el = target();
    if (!mouse || e.pointerId !== mouse.id || !el) return;
    if (!moved && Math.hypot(e.clientX - mouse.x, e.clientY - mouse.y) <= 4) return;
    if (!moved) area.setPointerCapture?.(e.pointerId);
    moved = true;
    apply(el, { ...view, x: view.x + e.clientX - mouse.x, y: view.y + e.clientY - mouse.y }, measure(el).box);
    mouse = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPointerUp = () => (mouse = null);
  /** The click that ends a drag must not pause the video. */
  const onClick = (e: MouseEvent) => {
    if (moved && view.scale > 1 && !(e.target as Element).closest("button, a")) own(e);
    moved = false;
  };
  const onResize = () => {
    const el = target();
    if (el && view.scale > 1) apply(el, view, measure(el).box);
  };

  const ctl = new AbortController();
  const opts = { capture: true, passive: false, signal: ctl.signal };
  area.addEventListener("touchstart", onTouchStart, opts);
  area.addEventListener("touchmove", onSwipeMove, opts);
  area.addEventListener("touchmove", onTouchMove, opts);
  area.addEventListener("touchend", onTouchEnd, opts);
  area.addEventListener("touchcancel", onTouchEnd, opts);
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) area.addEventListener(type, onGesture, opts);
  area.addEventListener("wheel", onWheel, opts);
  area.addEventListener("dblclick", onDblClick, opts);
  area.addEventListener("pointerdown", onPointerDown, opts);
  area.addEventListener("pointermove", onPointerMove, opts);
  area.addEventListener("pointerup", onPointerUp, opts);
  area.addEventListener("pointercancel", onPointerUp, opts);
  area.addEventListener("click", onClick, opts);
  window.addEventListener("resize", onResize, { signal: ctl.signal });

  return {
    zoomBy: (factor) => {
      const el = target();
      if (!el) return;
      apply(el, zoomAt(view, view.scale * factor, 0, 0), measure(el).box, true);
      report();
    },
    reset: () => {
      view = FIT;
      owned = false;
      const el = target();
      if (el) {
        el.style.transition = "none";
        el.style.transform = "";
      }
      report();
    },
    detach: () => ctl.abort(),
  };
}
