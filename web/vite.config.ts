import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { accessSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
// Both desktop installers ship web/dist alone. Vite otherwise only warns and leaves
// a broken CSS URL when an isolated build omits the shared status icons.
for (const icon of ["signal", "enso"]) accessSync(new URL(`../site/src/assets/${icon}.svg`, import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  cacheDir: `${root}/.vite`,
  build: { outDir: `${root}/dist`, emptyOutDir: true },
  server: { proxy: { "/v1": { target: `http://127.0.0.1:${process.env.RA_PORT || 47823}`, changeOrigin: true } } },
});
