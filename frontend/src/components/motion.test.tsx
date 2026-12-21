import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Collapse, IconSwap } from "./motion";

describe("Collapse", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("makes closed content inert at once and then removes it from the page", () => {
    const { rerender, container } = render(<Collapse open>secret.txt</Collapse>);
    expect(screen.getByText("secret.txt")).toBeInTheDocument();
    rerender(<Collapse open={false}>{null}</Collapse>);
    expect(container.querySelector(".collapse-box")).toHaveAttribute("inert");
    act(() => void vi.advanceTimersByTime(400));
    expect(container).toBeEmptyDOMElement();
  });

  it("stays when reopened before it finished closing", () => {
    const { rerender } = render(<Collapse open>row</Collapse>);
    rerender(<Collapse open={false}>row</Collapse>);
    act(() => void vi.advanceTimersByTime(100));
    rerender(<Collapse open>row</Collapse>);
    act(() => void vi.advanceTimersByTime(1000));
    expect(screen.getByText("row").closest(".collapse-box")).toHaveAttribute("data-open", "true");
  });
});

it("IconSwap keeps every state in place and shows only one", () => {
  const { container } = render(<IconSwap show="b" icons={{ a: <i />, b: <b /> }} />);
  expect([...container.querySelectorAll("[data-on]")].map((e) => e.getAttribute("data-on"))).toEqual(["false", "true"]);
});
