import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fromRoot = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  root: fromRoot("./src"),
  publicDir: fromRoot("./public"),
  resolve: {
    alias: {
      "@shared": fromRoot("./src/shared"),
      "@background": fromRoot("./src/background"),
    },
  },
  build: {
    outDir: fromRoot("./dist"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
    minify: false,
    modulePreload: false,
    rollupOptions: {
      input: {
        "service-worker": fromRoot("./src/background/service-worker.ts"),
        "popup/popup": fromRoot("./src/popup/popup.html"),
        "options/options": fromRoot("./src/options/options.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
        format: "es",
      },
    },
  },
});
