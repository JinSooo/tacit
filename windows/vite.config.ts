import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `?hub` shows the page with records from a demo backend, the same ones the Mac demo window reads.
const demoHub = process.env.TACIT_DEMO_HUB;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
    proxy: demoHub ? { "/v1": { target: demoHub, changeOrigin: true, headers: {
      Authorization: `Bearer ${process.env.TACIT_DEMO_TOKEN}`, Origin: demoHub } } } : undefined,
  },
});
