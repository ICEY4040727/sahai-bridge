import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const Dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: Number(process.env.PORT) || 49381,
    // 绑 :: 让 127.0.0.1 / localhost / [::1] 三种写法都能打开页面，
    // 否则 Windows 下 `localhost` 只解析到 ::1，用 127.0.0.1 会连不上。
    host: process.env.HOST || "::",
  },
  resolve: {
    alias: {
      shared: resolve(Dirname, "../shared"),
      "@": resolve(Dirname, "./src"),
    },
  },
});
