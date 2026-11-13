import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * symcli 的独立打包配置 —— 与 Electron 的三条产线（main / preload / renderer）无关。
 *
 * 为什么单独打一个 mjs 而不是加进 electron-vite：CLI 要能在**没有 Electron 运行时**
 * 的环境里跑（AI 侧、CI、纯命令行），产物必须是一个 node 直接执行的单文件。
 * `src/cli/*` 只 import `shared/*` 与 `conversion/capture-olb.ts`，两者都不依赖
 * Electron，所以打包后没有 `electron` 外部依赖。
 *
 * `sharp` 保持 external：它是原生模块（.node），打进 bundle 反而会失效。
 */
export default defineConfig({
  build: {
    ssr: true,
    target: "node22",
    outDir: "out/cli",
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: { symcli: resolve("src/cli/symcli.ts") },
      external: ["sharp"],
      output: {
        format: "es",
        entryFileNames: "[name].mjs",
        banner: "#!/usr/bin/env node",
      },
    },
  },
  resolve: {
    alias: { "@shared": resolve("src/shared") },
  },
});
