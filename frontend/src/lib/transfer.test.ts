import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { backoffMs, chunksToSend, formatEta, isCompressible, isRetryable, prepareChunk, RateMeter } from "./transfer";

describe("upload transfer helpers", () => {
  it("plans only the chunks the server doesn't have", () => {
    expect(chunksToSend(0, 8)).toEqual([]);
    expect(chunksToSend(17, 8)).toEqual([0, 1, 2]);
    expect(chunksToSend(17, 8, [0, 2])).toEqual([1]);
    expect(chunksToSend(16, 8, [0, 1])).toEqual([]);
  });

  it("compresses only types that shrink", () => {
    expect(isCompressible("notes.TXT")).toBe(true);
    expect(isCompressible("data.csv")).toBe(true);
    expect(isCompressible("IMG_0001.HEIC")).toBe(false);
    expect(isCompressible("clip.mp4")).toBe(false);
    expect(isCompressible("archive.zip")).toBe(false);
    expect(isCompressible("noext")).toBe(false);
  });

  it("retries transient failures only", () => {
    expect(isRetryable(new ApiError("NETWORK", "x", 0))).toBe(true);
    expect(isRetryable(new ApiError("BUSY", "x", 503))).toBe(true);
    expect(isRetryable(new ApiError("INTERNAL", "x", 500))).toBe(true);
    expect(isRetryable(new ApiError("INVALID_REQUEST", "checksum", 400))).toBe(true);
    expect(isRetryable(new ApiError("CONFLICT", "busy chunk", 409))).toBe(true);
    expect(isRetryable(new ApiError("FORBIDDEN", "x", 403))).toBe(false);
    expect(isRetryable(new ApiError("SESSION_EXPIRED", "x", 401))).toBe(false);
    expect(isRetryable(new ApiError("NOT_FOUND", "x", 404))).toBe(false);
    expect(isRetryable(new DOMException("Aborted", "AbortError"))).toBe(false);
  });

  it("backs off exponentially with jitter, capped", () => {
    expect(backoffMs(1, () => 1)).toBe(1000);
    expect(backoffMs(3, () => 1)).toBe(4000);
    expect(backoffMs(3, () => 0)).toBe(2000);
    expect(backoffMs(20, () => 1)).toBe(30000);
  });

  it("hashes every chunk and gzips only when it saves enough", async () => {
    const text = new Blob(["hello world ".repeat(2000)]);
    const packed = await prepareChunk(text, { tryGzip: true });
    expect(packed.gzip).toBe(true);
    expect(packed.length).toBe(text.size);
    expect(packed.sha256).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const plain = await prepareChunk(text, { tryGzip: false });
    expect(plain.gzip).toBeUndefined();
    expect(plain.sha256).toBe(packed.sha256);
    const noise = new Blob([crypto.getRandomValues(new Uint8Array(20000))]);
    expect((await prepareChunk(noise, { tryGzip: true })).gzip).toBeUndefined();
  });

  it("estimates speed and time left", () => {
    let t = 0;
    const m = new RateMeter(() => t);
    expect(m.sample(0)).toBe(0);
    t = 1000;
    expect(m.sample(10_000_000)).toBe(10_000_000);
    expect(formatEta(600_000_000, 10_000_000)).toBe("1 min left");
    expect(formatEta(5, 10)).toBe("a few seconds left");
    expect(formatEta(100, 0)).toBe("");
  });
});
