/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Keep Rust compiler errors from `tauri dev` visible instead of clearing the terminal.
  clearScreen: false,
  server: {
    host: "localhost",
    // Tauri's devUrl points at this exact port, so never fall back to another one.
    port: 5173,
    strictPort: true,
    // Rebuilding the Rust side writes under src-tauri/target; it must not trigger Vite reloads.
    watch: { ignored: ["**/src-tauri/**"] },
    proxy: {
      // Same-origin for the page, so cookies/CORS never matter in dev and
      // Web Audio can read the streamed media without CORS headers.
      "/api": { target: "http://127.0.0.1:8000", changeOrigin: false },
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
