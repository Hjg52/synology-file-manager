import { describe, expect, it } from "vitest";
import { buildNames, isoDate, parseStart, splitExt } from "./rename";

const at = new Date(2026, 6, 4, 12).getTime() / 1000;

describe("batch rename names", () => {
  it("fills in name, date and counter and keeps the extension", () => {
    const files = [{ name: "IMG_1.JPG", modifiedAt: at }, { name: "IMG_2.heic", modifiedAt: at }];
    expect(buildNames(files, "Holiday {date} {n}", "01")).toEqual(["Holiday 2026-07-04 01.JPG", "Holiday 2026-07-04 02.heic"]);
    expect(buildNames(files, "{name}-old", "1")).toEqual(["IMG_1-old.JPG", "IMG_2-old.heic"]);
  });
  it("counts from the given start with its number of digits", () => {
    expect(buildNames([{ name: "a" }, { name: "b" }], "{n}", "099")).toEqual(["099", "100"]);
    expect(parseStart("x")).toBeNull();
  });
  it("doesn't expand tokens that come from a file's own name", () => {
    expect(buildNames([{ name: "{n} $& x.txt" }], "{name}", "5")).toEqual(["{n} $& x.txt"]);
  });
  it("has no name for a file without a date, or an empty pattern", () => {
    expect(buildNames([{ name: "a.txt" }], "{date}", "1")).toEqual([null]);
    expect(buildNames([{ name: "a.txt" }], "  ", "1")).toEqual([""]);
  });
  it("splits extensions and formats dates", () => {
    expect(splitExt(".env")).toEqual([".env", ""]);
    expect(splitExt("a.b.JPG")).toEqual(["a.b", ".JPG"]);
    expect(isoDate(at)).toBe("2026-07-04");
  });
});
