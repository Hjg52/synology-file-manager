import { Transform, type TransformCallback } from "node:stream";

/**
 * Pass through only bytes [start, end] (inclusive) of a stream. Used when DSM
 * ignores a Range request and returns the whole file: we skip to the requested
 * offset ourselves so the browser can still seek. Memory use stays at one
 * chunk; the caller destroys the upstream once this ends.
 */
export function byteSlice(start: number, end: number): Transform {
  let pos = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      const chunkStart = pos;
      const chunkEnd = pos + chunk.length - 1;
      pos += chunk.length;
      if (chunkEnd < start) return cb();
      if (chunkStart > end) {
        this.push(null);
        return cb();
      }
      const from = Math.max(0, start - chunkStart);
      const to = Math.min(chunk.length, end - chunkStart + 1);
      this.push(chunk.subarray(from, to));
      if (chunkStart + to - 1 >= end) this.push(null);
      cb();
    },
  });
}
