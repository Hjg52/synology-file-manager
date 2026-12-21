import { describe, expect, it } from "vitest";
import { restoreMessage } from "./TrashDialog";

const item = (name: string) => ({ name, path: `/docs/#recycle/${name}` });

describe("restore message", () => {
  it("says where one item went, and under which name", () => {
    const a = item("a.txt");
    expect(restoreMessage([a], [{ path: a.path, status: "restored", to: "/docs/a.txt" }])).toBe("Restored to /docs.");
    expect(restoreMessage([a], [{ path: a.path, status: "renamed", to: "/docs/a (restored).txt" }])).toBe("Restored to /docs as a (restored).txt, because its old name is taken.");
    expect(restoreMessage([a], [{ path: a.path, status: "failed", message: "No permission." }])).toBe("Couldn't restore a.txt. No permission.");
  });
  it("sums up several, with each reason once", () => {
    const list = ["a", "b", "c"].map(item);
    expect(
      restoreMessage(list, [
        { path: list[0]!.path, status: "restored", to: "/docs/a" },
        { path: list[1]!.path, status: "failed", message: "No permission." },
        { path: list[2]!.path, status: "failed", message: "No permission." },
      ]),
    ).toBe("Restored 1 item. 2 couldn't be restored: No permission.");
  });
});
