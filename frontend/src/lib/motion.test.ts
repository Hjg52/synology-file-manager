import { describe, expect, it } from "vitest";
import { pulse, rubberBand } from "./motion";

describe("rubberBand", () => {
  it("resists more the further you pull, and never passes the size", () => {
    const at = (d: number) => rubberBand(d, 200);
    expect(at(0)).toBe(0);
    expect(at(50)).toBeGreaterThan(20);
    expect(at(100) - at(50)).toBeLessThan(at(50));
    expect(at(100_000)).toBeLessThan(200);
    expect(at(-80)).toBeCloseTo(-at(80));
    expect(rubberBand(50, 0)).toBe(0);
  });
});

describe("pulse", () => {
  it("cleans up after its own animation, not a child's", () => {
    const el = document.createElement("div");
    const child = el.appendChild(document.createElement("i"));
    pulse(el);
    child.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(el.classList.contains("pulse-once")).toBe(true);
    el.dispatchEvent(new Event("animationend"));
    expect(el.classList.contains("pulse-once")).toBe(false);
    expect(() => pulse(null)).not.toThrow();
  });
});
