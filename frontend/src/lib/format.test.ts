import { describe, expect, it } from "vitest";
import { formatBytes, pathCrumbs, pathFromState } from "./format";

describe("format helpers", () => {
  it("formats sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 ** 3)).toBe("5.0 GB");
    expect(formatBytes(undefined)).toBe("");
  });
  it("builds breadcrumbs", () => {
    expect(pathCrumbs("/home/Photos/2024")).toEqual([
      { name: "home", path: "/home" },
      { name: "Photos", path: "/home/Photos" },
      { name: "2024", path: "/home/Photos/2024" },
    ]);
  });
  it("reads the folder from history state, never trusting junk", () => {
    expect(pathFromState({ path: "/home/50% off #1/naïve" })).toBe("/home/50% off #1/naïve");
    expect(pathFromState(null)).toBeNull();
    expect(pathFromState({ path: "home" })).toBeNull();
    expect(pathFromState({ path: "/" })).toBeNull();
    expect(pathFromState({ path: 42 })).toBeNull();
  });
});
