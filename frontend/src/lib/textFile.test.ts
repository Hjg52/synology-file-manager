import { describe, expect, it } from "vitest";
import { canEdit, decodeText, EDIT_MAX_BYTES, encodeText, sha256Hex } from "./textFile";

const bytes = (...b: number[]) => new Uint8Array(b);
const utf8 = (s: string) => new TextEncoder().encode(s);
const file = (name: string, more = {}) => ({ name, path: `/home/${name}`, ref: "r", isDir: false, size: 10, ...more });

describe("text file round trip", () => {
  for (const [what, raw] of [
    ["plain", utf8("a\nb\n")],
    ["empty", utf8("")],
    ["Windows line endings", utf8("a\r\nb\r\n")],
    ["old Mac line endings", utf8("a\rb\r")],
    ["byte order mark", bytes(0xef, 0xbb, 0xbf, ...utf8("naïve ☕\r\n"))],
  ] as const) {
    it(`gives back the exact bytes: ${what}`, () => {
      const f = decodeText(raw);
      expect(f.text).not.toMatch(/\r|\ufeff/);
      expect(f.mixedEol).toBe(false);
      expect([...encodeText(f.text, f)]).toEqual([...raw]);
    });
  }

  it("uses the commonest line ending when they are mixed, and says so", () => {
    const f = decodeText(utf8("a\r\nb\r\nc\n"));
    expect(f).toMatchObject({ text: "a\nb\nc\n", eol: "\r\n", mixedEol: true });
  });

  it("refuses files it would damage by saving", () => {
    expect(() => decodeText(bytes(0x63, 0x61, 0x66, 0xe9))).toThrow(/UTF-8/); // Latin-1
    expect(() => decodeText(bytes(0xff, 0xfe, 0x61, 0x00))).toThrow(/UTF-8/); // UTF-16
    expect(() => decodeText(bytes(0x61, 0x00, 0x62))).toThrow(/isn't plain text/);
  });

  it("hashes like the server does", async () => {
    expect(await sha256Hex(utf8("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("canEdit", () => {
  it("offers editing for plain text files up to the limit", () => {
    for (const n of ["a.txt", "a.md", "a.json", "a.csv", ".env", "Dockerfile"]) expect(canEdit(file(n)), n).toBe(true);
    expect(canEdit(file("a.txt", { size: undefined }))).toBe(true);
    expect(canEdit(file("a.txt", { size: EDIT_MAX_BYTES }))).toBe(true);
  });
  it("doesn't for other files, big ones, rich text or read-only ones", () => {
    for (const n of ["a.pdf", "a.jpg", "a.docx", "a.rtf"]) expect(canEdit(file(n)), n).toBe(false);
    expect(canEdit(file("a.txt", { size: EDIT_MAX_BYTES + 1 }))).toBe(false);
    expect(canEdit(file("a.txt", { access: { read: true, write: false, delete: false } }))).toBe(false);
    expect(canEdit(file("a.txt", { isDir: true }))).toBe(false);
  });
});
