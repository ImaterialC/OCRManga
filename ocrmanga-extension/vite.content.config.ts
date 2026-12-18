import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fromRoot = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@shared": fromRoot("./src/shared"),
      "@background": fromRoot("./src/background"),
    },
  },
  build: {
    outDir: fromRoot("./dist"),
    emptyOutDir: false,
    target: "es2022",
    sourcemap: false,
    minify: false,
    lib: {
      entry: fromRoot("./src/content/client.ts"),
      name: "OCRMangaContentClient",
      formats: ["iife"],
      fileName: () => "content/client.js",
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
