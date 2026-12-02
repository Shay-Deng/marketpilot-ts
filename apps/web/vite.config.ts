import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// 开发时 /api 代理到 gateway（:3000）；生产由 Caddy 转发
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env["GATEWAY_URL"] ?? "http://127.0.0.1:3000",
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/api/, ""),
      },
    },
  },
  test: { include: ["test/**/*.test.ts"] },
});
