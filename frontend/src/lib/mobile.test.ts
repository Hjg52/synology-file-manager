import { describe, expect, it } from "vitest";
import { blockPageZoom } from "./mobile";

describe("blockPageZoom", () => {
  it("cancels Safari pinch gestures and multi-finger moves but not single-finger scrolling", () => {
    const doc = document.implementation.createHTMLDocument("t");
    blockPageZoom(doc);
    const gesture = new Event("gesturestart", { cancelable: true });
    doc.dispatchEvent(gesture);
    expect(gesture.defaultPrevented).toBe(true);

    const move = (fingers: number) => {
      const e = new Event("touchmove", { cancelable: true });
      Object.defineProperty(e, "touches", { value: { length: fingers } });
      doc.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(move(2)).toBe(true);
    expect(move(1)).toBe(false);
  });
});
