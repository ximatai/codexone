import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { staticTheme } from "./theme-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    staticTheme(),
    react(),
    {
      name: "gateway-asset-budget",
      apply: "build",
      writeBundle({ dir }) {
        if (!dir) return;
        // Include copied public files as well as chunks emitted by Rolldown.
        const root = join(dir, "assets");
        const files = readdirSync(root);
        let bytes = statSync(join(dir, "index.html")).size;
        if (!files.length || files.length > 32 || bytes > 65536)
          this.error("Gateway web asset count or index size exceeded");
        for (const name of files) {
          const size = statSync(join(root, name)).size;
          bytes += size;
          if (
            !/^[a-zA-Z0-9._-]+\.(js|css)$/.test(name) ||
            name.length > 128 ||
            size > 1048576 ||
            bytes > 4194304
          )
            this.error("Gateway asset type or size limit exceeded for " + name);
        }
      },
    },
  ],
  build: {
    // The gateway serves at most 32 immutable asset files per snapshot.
    // Keep feature routes lazy, coalesce shared components and their small styles.
    cssCodeSplit: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "controls",
              test: /node_modules\/(@mantine\/(core|hooks)|@tabler|@tanstack)\//,
              minShareCount: 2,
            },
          ],
        },
        entryFileNames: "assets/[name]-h-[hash:8].js",
        chunkFileNames: "assets/[name]-h-[hash:8].js",
        assetFileNames: "assets/[name]-h-[hash:8][extname]",
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5179,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:18081",
        ws: true,
        changeOrigin: false,
      },
    },
  },
  // A late request can outlive the browser fixture's route interception.
  // The real gateway tests use their own origin, never the development proxy.
  preview: process.env.CODEXONE_WEB_TEST_PORT ? { proxy: {} } : undefined,
  test: {
    environment: "jsdom",
    setupFiles: ["./tests/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
  },
});
