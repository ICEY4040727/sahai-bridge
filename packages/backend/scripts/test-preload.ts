import { resolve } from "node:path";

// db/client.ts 在模块顶层用 const 固化 DB_PATH（import 时即求值），
// 测试若在 beforeAll 里才设置 env 已经太晚。因此由 [test] preload 在
// 任何测试模块被 import 之前设好，指向专用测试库，避免误删生产库数据。
// 本文件仅在 `bun test` 时加载；`bun run` / 生产服务不会执行。
// 使用 ??= 保留手动覆盖：外部显式指定 DB_PATH 时以外部值为准。
process.env.DB_PATH ??= resolve(import.meta.dirname, "../data/bun-test.db");
