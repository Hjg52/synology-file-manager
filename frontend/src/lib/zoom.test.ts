import { afterEach, describe, expect, it, vi } from "vitest";
import { attachZoom, clampView, FIT, MAX_ZOOM, zoomAt, type Box } from "./zoom";

const box: Box = { w: 300, h: 200, areaW: 300, areaH: 600, offX: 0, offY: 0 };

describe("zoom maths", () => {
  it("keeps the point under the fingers in place", () => {
    const v = zoomAt(FIT, 2, 50, -30);
    // The spot at (50, -30) unzoomed is now at centre + offset + 2 × the spot.
    expect([v.x + 2 * 50, v.y + 2 * -30]).toEqual([50, -30]);
  });
  it("never goes below normal size or above the maximum", () => {
    expect(clampView({ scale: 0.4, x: 80, y: 9 }, box)).toBe(FIT);
    expect(clampView({ scale: 99, x: 0, y: 0 }, box).scale).toBe(MAX_ZOOM);
  });
  it("stops at the picture's edges, and centres it where there is nothing to move to", () => {
    // 600 wide in 300: may move 150 each way. 400 high in 600: fits, so stays centred.
    expect(clampView({ scale: 2, x: 999, y: 999 }, box)).toEqual({ scale: 2, x: 150, y: 0 });
    expect(clampView({ scale: 2, x: -999, y: 0 }, { ...box, offX: 10 }).x).toBe(-160);
  });
});

describe("attachZoom", () => {
  afterEach(() => (document.body.innerHTML = ""));

  function setup(tag: "img" | "video" = "img") {
    const outer = document.createElement("div");
    const area = document.createElement("div");
    const el = document.createElement(tag);
    area.append(el);
    outer.append(area);
    document.body.append(outer);
    const rect = (w: number, h: number) => () => ({ left: 0, top: 0, width: w, height: h }) as DOMRect;
    area.getBoundingClientRect = rect(300, 600);
    el.getBoundingClientRect = rect(300, 600);
    Object.defineProperties(el, { offsetWidth: { value: 300 }, offsetHeight: { value: 600 } });
    const swiped = vi.fn();
    for (const t of ["touchstart", "touchmove", "touchend"]) outer.addEventListener(t, swiped);
    const onChange = vi.fn();
    const onTake = vi.fn();
    const zoom = attachZoom(area, () => el, { onChange, onTake });
    const touch = (type: string, points: [number, number][], changed: [number, number][] = points) => {
      const list = (ps: [number, number][]) => ps.map(([clientX, clientY]) => ({ clientX, clientY }));
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(e, { touches: { value: list(points) }, changedTouches: { value: list(changed) } });
      el.dispatchEvent(e);
      return e;
    };
    return { el, touch, swiped, onChange, onTake, zoom };
  }
  const pinch = (touch: ReturnType<typeof setup>["touch"]) => {
    touch("touchstart", [[100, 300]]);
    touch("touchstart", [[100, 300], [200, 300]]);
    const move = touch("touchmove", [[50, 300], [250, 300]]);
    touch("touchend", [[50, 300]], [[250, 300]]);
    touch("touchend", [], [[50, 300]]);
    return move;
  };

  it("zooms the element on a pinch without the page or the swipe seeing it", () => {
    const { el, touch, swiped, onChange, onTake } = setup();
    const move = pinch(touch);
    expect(el.style.transform).toContain("scale(2)");
    expect(move.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(2);
    expect(onTake).toHaveBeenCalledTimes(1);
    expect(swiped).toHaveBeenCalledTimes(1); // only the first finger landing
  });
  it("moves the picture with one finger while zoomed, and swipes again after a reset", () => {
    const { el, touch, swiped, zoom } = setup();
    pinch(touch);
    swiped.mockClear();
    touch("touchstart", [[150, 300]]);
    touch("touchmove", [[190, 300]]);
    touch("touchend", [], [[190, 300]]);
    expect(el.style.transform).toContain("translate(40px");
    expect(swiped).not.toHaveBeenCalled();
    zoom.reset();
    expect(el.style.transform).toBe("");
    touch("touchstart", [[150, 300]]);
    expect(touch("touchmove", [[190, 300]]).defaultPrevented).toBe(false);
    expect(swiped).toHaveBeenCalledTimes(2);
  });
  it("double tap zooms a picture but leaves a video's taps to the player", () => {
    for (const [tag, zoomed] of [["img", true], ["video", false]] as const) {
      const { el, touch } = setup(tag);
      for (let i = 0; i < 2; i++) {
        touch("touchstart", [[150, 300]]);
        touch("touchend", [], [[150, 300]]);
      }
      expect(el.style.transform !== "").toBe(zoomed);
    }
  });
  it("two quick swipes are not a double tap", () => {
    const { el, touch } = setup();
    for (let i = 0; i < 2; i++) {
      touch("touchstart", [[250, 300]]);
      touch("touchmove", [[100, 300]]);
      touch("touchend", [], [[100, 300]]);
    }
    expect(el.style.transform).toBe("");
  });
});
