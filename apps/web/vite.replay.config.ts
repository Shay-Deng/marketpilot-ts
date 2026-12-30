import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 排查回放页（静态备用页的一部分）：组件和排查台是同一份代码，只把 ./api 换成读录制文件的实现
const replayApi = fileURLToPath(new URL("src/replay/api.ts", import.meta.url));

export default defineConfig({
  // 相对路径：放在 GitHub Pages 的任何目录下都能用
  base: "./",
  plugins: [
    {
      name: "replay-api",
      enforce: "pre",
      resolveId: (source) => (source === "./api" ? replayApi : null),
    },
    react(),
  ],
  // 放仓库根的 dist/（已忽略），scripts/build-fallback.mjs 从这里取
  build: { outDir: "../../dist/replay", emptyOutDir: true, rollupOptions: { input: "replay.html" } },
  server: { port: 5174 },
});
