import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { makeHarness } from "./helpers.js";

describe("static frontend", () => {
  it("serves build-time compressed copies and never lets the page itself be cached", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sfm-static-"));
    const html = "<!doctype html><title>x</title>" + "<p>padding</p>".repeat(200);
    const js = "console.log('hi');".repeat(200);
    writeFileSync(join(dir, "index.html"), html);
    writeFileSync(join(dir, "index.html.br"), brotliCompressSync(html));
    writeFileSync(join(dir, "app.js"), js);
    writeFileSync(join(dir, "app.js.gz"), gzipSync(js));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "assets", "index-abc123.js"), js);
    writeFileSync(join(dir, "assets", "index-abc123.js.gz"), gzipSync(js));
    const h = await makeHarness({ STATIC_DIR: dir });
    try {
      const page = await h.app.inject({ method: "GET", url: "/browse", headers: { "accept-encoding": "br, gzip" } });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-encoding"]).toBe("br");
      expect(page.headers["cache-control"]).toBe("no-cache");
      expect(page.headers.vary).toMatch(/accept-encoding/i);
      const asset = await h.app.inject({ method: "GET", url: "/app.js", headers: { "accept-encoding": "br, gzip" } });
      expect(asset.headers["content-encoding"]).toBe("gzip");
      expect(asset.headers["cache-control"]).toBe("public, max-age=3600");
      // Hashed files never change: kept by the browser, never by a shared cache.
      const hashed = await h.app.inject({ method: "GET", url: "/assets/index-abc123.js", headers: { "accept-encoding": "gzip" } });
      expect(hashed.headers["content-encoding"]).toBe("gzip");
      expect(hashed.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
      const gone = await h.app.inject({ method: "GET", url: "/assets/index-old.js" });
      expect(gone.headers["cache-control"]).toBe("no-cache");
      const plain = await h.app.inject({ method: "GET", url: "/app.js" });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(plain.body).toBe(js);
    } finally {
      await h.close();
    }
  });
});
