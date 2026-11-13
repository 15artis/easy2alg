import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

/**
 * 让安装后的 exe 自带命令行：`Easy2ALG.exe --symcli skill`。
 *
 * 关键点是**不要求目标机装 Node**：用 `ELECTRON_RUN_AS_NODE=1` 把
 * `process.execPath`（exe 自己）当 node 运行时跑 `resources/cli/symcli.mjs`。
 * 于是 CLI、规则文本、出图都在安装包里，AI 侧只需要知道 exe 在哪。
 *
 * 用 spawnSync 而不是异步：CLI 是独占的短进程，主进程此时还没建窗口，
 * 同步等它结束、原样透传退出码，比在 GUI 生命周期里挂一个异步等待清楚得多。
 */

/** 命令行开关；`--cli` 是给记不住名字的人的别名。 */
const CLI_FLAGS = ["--symcli", "--cli"] as const;

const locateCliEntry = (): string | null => {
  const candidates = [
    // 打包后：electron-builder 的 extraResources 把 out/cli 复制到 resources/cli
    join(process.resourcesPath, "cli", "symcli.mjs"),
    // 开发时：仓库里的构建产物
    join(app.getAppPath(), "out", "cli", "symcli.mjs"),
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
};

/**
 * 命中 CLI 开关时接管整个进程，正常情况下**不会返回**。
 * 没有该开关时立即返回，对 GUI 启动零影响。
 */
export const launchCliIfRequested = (): void => {
  const flagIndex = process.argv.findIndex((arg) => (CLI_FLAGS as readonly string[]).includes(arg));
  if (flagIndex < 0) {
    return;
  }

  const args = process.argv.slice(flagIndex + 1);
  const entry = locateCliEntry();
  if (entry === null) {
    process.stderr.write(
      "找不到 symcli.mjs。开发模式先跑 `npm run cli:build`；安装版请确认 resources/cli 存在。\n",
    );
    process.exit(2);
  }

  const result = spawnSync(process.execPath, [entry, ...args], {
    stdio: "inherit",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });

  if (result.error !== undefined && result.error !== null) {
    process.stderr.write(`启动 CLI 失败：${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
};
