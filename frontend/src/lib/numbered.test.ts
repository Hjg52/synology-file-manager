import { expect, it } from "vitest";
import { numberedName } from "./transfer";

it("puts the number before the file type", () => {
  expect(numberedName("photo.jpg", 1)).toBe("photo-1.jpg");
  expect(numberedName("my.holiday.photo.jpg", 12)).toBe("my.holiday.photo-12.jpg");
  expect(numberedName("backup.tar.gz", 2)).toBe("backup-2.tar.gz");
  expect(numberedName("README", 1)).toBe("README-1");
  expect(numberedName(".env", 1)).toBe(".env-1");
});

it("shortens a very long name so the numbered one still fits on the NAS", () => {
  const name = numberedName("é".repeat(125) + ".jpg", 10);
  expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255);
  expect(name).toMatch(/é-10\.jpg$/);
});
