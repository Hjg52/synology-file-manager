/**
 * Stop the page from being pinch-zoomed on phones.
 *
 * The viewport tag and `touch-action` in index.css cover Android and current
 * iOS; Safari's proprietary gesture events and two-finger touchmoves are
 * cancelled here as well, because some iOS versions still let a pinch
 * through. Single-finger touches are never touched, so scrolling and the
 * viewer's swipe-to-next keep working.
 */
export function blockPageZoom(doc: Document = document): void {
  const cancel = (e: Event) => e.preventDefault();
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) doc.addEventListener(type, cancel, { passive: false });
  doc.addEventListener(
    "touchmove",
    (e: TouchEvent) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false },
  );
}
