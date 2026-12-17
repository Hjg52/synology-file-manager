import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import type { Plugin } from "vite";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };

/**
 * Write .br and .gz copies of text assets at build time; the server sends the
 * smallest one the browser accepts (TD-035). Costs the NAS no CPU per request.
 */
function precompress(): Plugin {
  return {
    name: "sfm-precompress",
    apply: "build",
    closeBundle() {
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p);
          else if (/\.(js|mjs|css|html|svg|json|webmanifest|txt)$/.test(name) && statSync(p).size >= 1024) {
            const raw = readFileSync(p);
            writeFileSync(p + ".br", brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
            writeFileSync(p + ".gz", gzipSync(raw, { level: 9 }));
          }
        }
      };
      walk("dist");
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), precompress()],
  // Lets the page notice when the server has been updated (home-screen apps keep old pages).
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:8080", "/healthz": "http://localhost:8080" },
  },
  build: { outDir: "dist", sourcemap: false, chunkSizeWarningLimit: 600 },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
