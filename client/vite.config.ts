import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  root: r("."),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@hatch/space-sdk/client": r("./src/compat/client.tsx"),
      "@hatch/space-sdk/pdf": r("./src/compat/pdf.tsx"),
      "@hatch/space-sdk/fields": r("./src/compat/fields.ts"),
    },
  },
  server: {
    proxy: {
      "/api": "http://localhost:8787",
    },
  },
  build: {
    outDir: "dist",
    chunkSizeWarningLimit: 2500,
  },
});
