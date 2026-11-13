import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

/**
 * 无界面操作 .olb 的全部底层动作。
 *
 * 只依赖 Cadence 自带的 `tclsh.exe` + `orDb_Dll_Tcl<nn>.dll`，不拉起 Capture GUI
 * （用户明确要求 GUI 只能由本人启动，AI 侧一律走命令行）。
 *
 * 语义来自 app 侧 `src/main/connectors/capture-writer.ts` 的实测结论，这里是
 * **独立实现而不是引用**：那份代码链路上挂着 `logging`（间接依赖 Electron），
 * CLI 里 import 会把 electron 拖进来。两份模板必须保持同步，改动时一起改。
 *
 *  - mode 0 = 新建库：目标不存在才用。已存在会被静默改名（t.OLB → t1.OLB）
 *  - mode 1 = 追加：打开已有库写入，同名器件覆盖，且自动留 `<名字>_0.OBK`
 */

const executeFile = promisify(execFile);

export type Toolchain = {
  readonly binDirectory: string;
  readonly tclshPath: string;
  readonly dllPath: string;
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

const directoryExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

const findOrDbTclDll = async (binDirectory: string): Promise<string | null> => {
  const exact = join(binDirectory, "orDb_Dll_Tcl64.dll");
  if (await fileExists(exact)) {
    return exact;
  }
  try {
    const names = (await readdir(binDirectory))
      .filter((name) => /^orDb_Dll_Tcl\d+\.dll$/i.test(name))
      .sort((left, right) => right.localeCompare(left));
    return names.length === 0 ? null : join(binDirectory, names[0]);
  } catch {
    return null;
  }
};

const toolchainOf = async (binDirectory: string): Promise<Toolchain | null> => {
  const tclshPath = join(binDirectory, "tclsh.exe");
  if (!(await fileExists(tclshPath))) {
    return null;
  }
  const dllPath = await findOrDbTclDll(binDirectory);
  return dllPath === null ? null : { binDirectory, tclshPath, dllPath };
};

/** 常见安装布局。深度足够覆盖 `D:/user_software/cadence/Cadence/Cadence_SPB_17.4-2019`。 */
const CANDIDATE_ROOTS = (): readonly string[] => {
  const roots: string[] = [];
  for (const drive of ["C:", "D:", "E:", "F:"]) {
    roots.push(`${drive}/Cadence`, `${drive}/cadence`, `${drive}/Program Files/Cadence`);
  }
  roots.push(
    "D:/user_software/cadence/Cadence",
    "E:/user_software/cadence/Cadence",
    "C:/user_software/cadence/Cadence",
  );
  return roots;
};

/** 在 root 下找 tools/bin，以及各版本子目录里的 tools/bin（覆盖 SPB_17.4 / Cadence_SPB_17.4-2019 这类命名）。 */
const scanRoot = async (root: string): Promise<Toolchain[]> => {
  const found: Toolchain[] = [];
  if (!(await directoryExists(root))) {
    return found;
  }
  const direct = await toolchainOf(join(root, "tools", "bin"));
  if (direct !== null) {
    found.push(direct);
  }
  let children: string[];
  try {
    children = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return found;
  }
  for (const child of children) {
    const candidate = await toolchainOf(join(root, child, "tools", "bin"));
    if (candidate !== null) {
      found.push(candidate);
    }
  }
  return found;
};

export type LocateOptions = {
  /** 显式指定 tools/bin 目录（最高优先级） */
  readonly bin?: string | undefined;
};

/**
 * 找 Cadence 的 tools/bin。
 *
 * 优先级：`--bin` > 环境变量 E2A_CADENCE_BIN > 已知安装布局。
 * 同一台机装多个版本时取**版本号最大的**（与本机 17.4/23.1 并存的情况一致）。
 */
export const locateToolchain = async (options: LocateOptions = {}): Promise<Toolchain | null> => {
  if (options.bin !== undefined) {
    return toolchainOf(resolve(options.bin));
  }
  const fromEnv = process.env.E2A_CADENCE_BIN;
  if (fromEnv !== undefined && fromEnv !== "") {
    const found = await toolchainOf(resolve(fromEnv));
    if (found !== null) {
      return found;
    }
  }
  for (const root of CANDIDATE_ROOTS()) {
    const found = await scanRoot(root);
    if (found.length > 0) {
      return found.sort((left, right) =>
        right.binDirectory.localeCompare(left.binDirectory, "en", { numeric: true }),
      )[0];
    }
  }
  return null;
};

/** Tcl 双引号字符串转义：反斜杠、引号、$ 与 [] 都必须在字面量里失效。 */
const tclString = (value: string): string =>
  value.replace(/\\/g, "/").replace(/(["$[\]])/g, "\\$1");

/**
 * 注意：下面是**模板字符串里的 Tcl 源码**，每个 Tcl 变量前的 `$` 都必须写成 `\$`，
 * 否则 TypeScript 会把它当插值（`$::e2aStatusPath` 直接是语法错误）。
 */

const STATUS_PROC = `set statusFh ""
proc E2A_Status {pText} {
  global statusFh
  if {\$statusFh eq ""} { set statusFh [open \$::e2aStatusPath "a"] }
  puts \$statusFh \$pText
  flush \$statusFh
}
if {[file exists \$::e2aStatusPath]} { file delete -force \$::e2aStatusPath }
`;

const RUNNER_TEMPLATE = (
  root: string,
  dllPath: string,
  xmlPath: string,
  olbPath: string,
  logPath: string,
  statusPath: string,
  mode: number,
): string => `set root "${tclString(root)}"
set env(PATH) "\$root;\$env(PATH)"
set ::e2aStatusPath "${tclString(statusPath)}"
${STATUS_PROC}
set loadStatus [catch {load "${tclString(dllPath)}" DboTclWriteBasic} loadResult]
E2A_Status "loadStatus=\$loadStatus"
if {\$loadStatus != 0} {
  E2A_Status "result=error"
  E2A_Status "message=\$loadResult"
  close \$statusFh
  exit 0
}
set importStatus [catch {XMATIC_XML2OLB "${tclString(xmlPath)}" "${tclString(olbPath)}" ${mode} "${tclString(logPath)}" ""} importResult]
E2A_Status "catchStatus=\$importStatus"
E2A_Status "importResult=\$importResult"
if {\$importStatus != 0} {
  E2A_Status "result=error"
  E2A_Status "message=\$importResult"
} else {
  E2A_Status "result=ok"
}
close \$statusFh
exit 0
`;

const EXPORT_TEMPLATE = (
  root: string,
  dllPath: string,
  olbPath: string,
  xmlPath: string,
  statusPath: string,
): string => `set root "${tclString(root)}"
set env(PATH) "\$root;\$env(PATH)"
set ::e2aStatusPath "${tclString(statusPath)}"
${STATUS_PROC}
set loadStatus [catch {load "${tclString(dllPath)}" DboTclWriteBasic} loadResult]
E2A_Status "loadStatus=\$loadStatus"
if {\$loadStatus != 0} {
  E2A_Status "result=error"
  E2A_Status "message=\$loadResult"
  close \$statusFh
  exit 0
}
set exportStatus [catch {XMATIC_OLB2XML "${tclString(olbPath)}" "${tclString(xmlPath)}"} exportResult]
E2A_Status "catchStatus=\$exportStatus"
E2A_Status "exportResult=\$exportResult"
if {\$exportStatus != 0} {
  E2A_Status "result=error"
  E2A_Status "message=\$exportResult"
} else {
  E2A_Status "result=ok"
}
close \$statusFh
exit 0
`;

const readStatus = async (statusPath: string): Promise<Map<string, string>> => {
  const entries = new Map<string, string>();
  try {
    const content = await readFile(statusPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const index = line.indexOf("=");
      if (index > 0) {
        entries.set(line.slice(0, index), line.slice(index + 1));
      }
    }
  } catch {
    entries.set("result", "error");
    entries.set("message", "tclsh 没有产出状态文件（进程可能未启动）");
  }
  return entries;
};

export type RunResult = {
  readonly ok: boolean;
  readonly message: string;
  readonly raw: ReadonlyMap<string, string>;
};

const runTclsh = async (toolchain: Toolchain, script: string, statusPath: string): Promise<RunResult> => {
  const scriptPath = join(dirname(statusPath), `${basename(statusPath)}.tcl`);
  await writeFile(scriptPath, script, "utf8");
  let spawnError: string | null = null;
  try {
    await executeFile(toolchain.tclshPath, [scriptPath], {
      cwd: dirname(toolchain.tclshPath),
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    // tclsh 可能返回非 0，但状态文件里仍有有用信息 —— 以文件为准
    spawnError = error instanceof Error ? error.message : String(error);
  }
  const status = await readStatus(statusPath);
  const ok = status.get("result") === "ok";
  return {
    ok,
    message: ok
      ? (status.get("importResult") ?? status.get("exportResult") ?? "ok")
      : (status.get("message") ?? spawnError ?? "未知错误"),
    raw: status,
  };
};

/** Capture 库锁：`<库名>lck` / `<库名>.lck`，只是标记文件，不锁句柄。 */
export const lockFileOf = async (libraryPath: string): Promise<string | null> => {
  const directory = dirname(libraryPath);
  const name = basename(libraryPath).toLowerCase();
  try {
    const entries = await readdir(directory);
    const found = entries.find((entry) => {
      const lower = entry.toLowerCase();
      return lower === `${name}lck` || lower === `${name}.lck`;
    });
    return found === undefined ? null : join(directory, found);
  } catch {
    return null;
  }
};

export const isCaptureRunning = async (): Promise<boolean> => {
  try {
    const { stdout } = await executeFile("tasklist", ["/FI", "IMAGENAME eq Capture.exe", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    return /capture\.exe/i.test(stdout);
  } catch {
    // 查不到就当作在跑：宁可让用户确认一次，也不要静默写进一个被内存副本覆盖的库
    return true;
  }
};

export type WriteOutcome = {
  readonly ok: boolean;
  readonly message: string;
  readonly created: boolean;
  readonly mode: number;
  /** 本次写前备份出来的文件（目标原本不存在时为 null） */
  readonly backupPath: string | null;
};

const timestamp = (): string => {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
};

export const mkdtempDirectory = async (): Promise<string> => {
  const path = join(tmpdir(), `symcli-${Math.random().toString(36).slice(2, 10)}`);
  await mkdir(path, { recursive: true });
  return path;
};

/**
 * 把库 XML 写进 .olb。
 *
 * 写前三件事：备份原库、查锁、按目标是否已存在选 mode。
 * 备份**自己再存一份带时间戳的**——XMATIC 的 `.OBK` 只保留上一版，连续写两次
 * 就找不回最初那份了。
 */
export const writeOlb = async (
  toolchain: Toolchain,
  xml: string,
  libraryPath: string,
  options: { readonly force?: boolean } = {},
): Promise<WriteOutcome> => {
  const target = resolve(libraryPath);
  const exists = await fileExists(target);
  await mkdir(dirname(target), { recursive: true });

  let backupPath: string | null = null;
  if (exists) {
    backupPath = `${target}.${timestamp()}.bak`;
    await copyFile(target, backupPath);
  }

  const lockPath = await lockFileOf(target);
  if (lockPath !== null && options.force !== true) {
    const running = await isCaptureRunning();
    if (running) {
      return {
        ok: false,
        message: `库被 Capture 占用（锁文件 ${basename(lockPath)} 且 Capture.exe 在运行）。请先在 Capture 里关闭该库，或加 --force 强制写入（写入后需在 Capture 里重新载入）。`,
        created: false,
        mode: -1,
        backupPath,
      };
    }
  }

  const work = await mkdtempDirectory();
  const xmlPath = join(work, "library.xml");
  const logPath = join(work, "import.log");
  const statusPath = join(work, "status.txt");
  await writeFile(xmlPath, xml, "utf8");

  const mode = exists ? 1 : 0;
  const result = await runTclsh(
    toolchain,
    RUNNER_TEMPLATE(toolchain.binDirectory, toolchain.dllPath, xmlPath, target, logPath, statusPath, mode),
    statusPath,
  );

  if (!result.ok) {
    return { ok: false, message: result.message, created: false, mode, backupPath };
  }
  const written = await fileExists(target);
  return {
    ok: written,
    message: written ? "ok" : "tclsh 报告成功，但目标 .olb 不存在",
    created: !exists,
    mode,
    backupPath,
  };
};

/** 导出 .olb → XML（无界面）。 */
export const exportOlb = async (
  toolchain: Toolchain,
  libraryPath: string,
  xmlPath: string,
): Promise<RunResult> => {
  const target = resolve(libraryPath);
  if (!(await fileExists(target))) {
    return { ok: false, message: `库不存在：${target}`, raw: new Map() };
  }
  await mkdir(dirname(resolve(xmlPath)), { recursive: true });
  const work = await mkdtempDirectory();
  const statusPath = join(work, "status.txt");
  return runTclsh(
    toolchain,
    EXPORT_TEMPLATE(toolchain.binDirectory, toolchain.dllPath, target, resolve(xmlPath), statusPath),
    statusPath,
  );
};

export const cleanupDirectory = async (path: string): Promise<void> => {
  await rm(path, { recursive: true, force: true });
};
