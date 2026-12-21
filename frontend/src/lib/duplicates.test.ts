import { describe, expect, it } from "vitest";
import type { DuplicateGroup, FileItem } from "../api/client";
import { batches, copyToKeep, extraCopies, toggle, without } from "./duplicates";

const f = (path: string, modifiedAt?: number) => ({ path, name: path.slice(path.lastIndexOf("/") + 1), ref: "r", isDir: false, size: 5, modifiedAt }) as FileItem;
const g: DuplicateGroup = { id: 0, files: [f("/a/x/2.jpg", 20), f("/a/1.jpg", 10), f("/a/3.jpg", 10)] };

describe("duplicate selection", () => {
  it("keeps the oldest copy, then the one nearest the top", () => {
    expect(copyToKeep(g.files).path).toBe("/a/1.jpg");
    expect([...extraCopies([g])].sort()).toEqual(["/a/3.jpg", "/a/x/2.jpg"]);
    expect(copyToKeep([f("/a/b/c"), f("/a/c", 5)]).path).toBe("/a/c");
  });

  it("never lets every copy be selected", () => {
    let s: ReadonlySet<string> = new Set();
    for (const x of g.files) s = toggle(s, g, x.path);
    expect(s.size).toBe(2);
    expect(s.has("/a/3.jpg")).toBe(false);
    expect(toggle(s, g, "/a/1.jpg").has("/a/1.jpg")).toBe(false);
  });

  it("drops deleted files and groups with one copy left", () => {
    expect(without([g], new Set(["/a/1.jpg"]))[0]!.files).toHaveLength(2);
    expect(without([g], new Set(["/a/1.jpg", "/a/3.jpg"]))).toEqual([]);
  });

  it("splits deletes into batches", () => {
    expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batches([])).toEqual([]);
  });
});
