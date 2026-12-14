import { describe, expect, it } from "vitest";
import { formatBytes, pathCrumbs, pathFromRoute, routeForPath } from "./format";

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
  it("round-trips awkward names through the URL", () => {
    const p = "/home/50% off #1/a?b&c/naïve";
    const route = routeForPath(p);
    expect(route).not.toContain("#");
    expect(route).not.toContain("?");
    expect(pathFromRoute(route.replace(/^\/browse\//, ""))).toBe(p);
  });
  it("rejects malformed route encodings", () => {
    expect(pathFromRoute("home/%E0%A4%A")).toBeNull();
    expect(pathFromRoute("")).toBeNull();
  });
});
