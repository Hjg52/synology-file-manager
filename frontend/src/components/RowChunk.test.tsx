import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RowChunk, revealItem } from "./RowChunk";

let report: (entries: { target: Element; isIntersecting: boolean }[]) => void;
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: typeof report) {
      report = cb;
    }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(2400);
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => (vi.unstubAllGlobals(), vi.restoreAllMocks()));

const setup = () => {
  const { container } = render(<table><RowChunk><tr id="x"><td>photo</td></tr></RowChunk></table>);
  const [rows, gap] = container.querySelectorAll("tbody") as unknown as [HTMLElement, HTMLElement];
  return { rows, gap };
};

it("swaps far-off rows for a gap of the same height, keeps them in the page, and brings them back", () => {
  const { rows, gap } = setup();
  expect([rows.hidden, gap.hidden]).toEqual([false, true]);
  act(() => report([{ target: rows, isIntersecting: false }]));
  expect([rows.hidden, gap.hidden]).toEqual([true, false]);
  expect((gap.firstElementChild as HTMLElement).style.height).toBe("2400px");
  expect(rows.textContent).toBe("photo");
  act(() => report([{ target: gap, isIntersecting: true }]));
  expect([rows.hidden, gap.hidden]).toEqual([false, true]);
});

it("shows a hidden block when keyboard navigation reaches one of its rows", () => {
  const { rows, gap } = setup();
  act(() => report([{ target: rows, isIntersecting: false }]));
  revealItem(document.getElementById("x"));
  expect([rows.hidden, gap.hidden]).toEqual([false, true]);
});
