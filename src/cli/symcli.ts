import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { buildCaptureLibraryXml } from "../main/conversion/capture-olb";
import { NormalizedSymbolSchema, type NormalizedSymbol } from "../shared/schemas";
import { diffSymbols, parseLibraryXml, type DiffEntry } from "./olb-xml";
import { checkSymbol, renderSymbolSvg, svgToPng, type CheckIssue } from "./render";
import { findSkillFile, materializeSkill, skillIndexText } from "./skill";
import { readTable, tableToSymbol } from "./table";
import { exportOlb, locateToolchain, mkdtempDirectory, writeOlb } from "./tclsh";

/**
 * symcli —— 不打开 Capture 就能改原理图符号的命令行。
 *
 * 设计上只做三件事：**表 → spec → 库**，每一步都留下可检查的产物。
 *
 *   table   引脚表 → spec.json（几何由规则算出，不手填坐标）
 *   check   栅格 / 重叠 / 超宽 / 重号，属性能算的错
 *   render  spec → PNG + SVG（**写库前必须先看这张图**）
 *   write   spec → .olb（tclsh 无界面写库，写前自动备份）
 *   verify  把 .olb 导回来重新解析 + 再画一张图 + 与 spec 逐脚比对
 *   all     table → check → pre 图 → write → verify（一键闭环）
 *
 * 为什么坚持"写前写后各一张图"：Capture 不会因为标签重叠或引脚落在半格上而报错，
 * 它只是把图默默画歪。能提前发现的只有图，不是退出码。
 */

type Flags = Record<string, string | boolean>;

const USAGE = `symcli —— 无界面编辑 Cadence .olb 符号

用法：
  symcli table <表.csv> --name <符号名> [--ref U] [--fp 封装名] [--skip 12-19]
               [--left N] [--pin-length 30] [-o spec.json]
  symcli check <spec.json> [--json]
  symcli render <spec.json> --out <目录> --stage pre|post [--scale 3] [--grid 10] [--no-checks]
  symcli write <spec.json> --olb <库.OLB> [--force]
  symcli dump <库.OLB> --part <器件名> [-o spec.json] [--bin <tools/bin>]
  symcli verify <spec.json> --olb <库.OLB> [--part <器件名>] --out <目录> [--bin <tools/bin>]
  symcli all <表.csv> --name <符号名> --olb <库.OLB> --out <目录> [--skip 12-19] [--force]
  symcli skill [名称] [--out <目录>]    内置规则：不带参数列目录，给名称打全文，给 --out 落成文件

约定：
  · 坐标 1 单位 = 10 mil，与 Capture 完全一致
  · 引脚两端必须落在 10 单位网格上，否则 Capture 里接不上线
  · write 之前若存在"致命"检查项，会拒绝写入（--force 可越过）
  · 每次 write 前自动备份为 <库>.<时间戳>.bak
`;

const parseArgv = (argv: readonly string[]): { command: string; positional: string[]; flags: Flags } => {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item.startsWith("--")) {
      const name = item.slice(2);
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[name] = true;
      } else {
        flags[name] = next;
        index += 1;
      }
      continue;
    }
    if (item.startsWith("-") && item.length === 2) {
      const name = item.slice(1);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags[name] = next;
        index += 1;
      } else {
        flags[name] = true;
      }
      continue;
    }
    positional.push(item);
  }
  return { command: positional[0] ?? "help", positional: positional.slice(1), flags };
};

const flagString = (flags: Flags, name: string): string | undefined => {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
};

const flagNumber = (flags: Flags, name: string): number | undefined => {
  const value = flagString(flags, name);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const flagBool = (flags: Flags, name: string): boolean => flags[name] === true || flags[name] === "true";

const fileExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

const loadSpec = async (path: string): Promise<NormalizedSymbol> => {
  const target = resolve(path);
  if (!(await fileExists(target))) {
    throw new Error(`spec 不存在：${target}`);
  }
  const raw: unknown = JSON.parse(await readFile(target, "utf8"));
  const parsed = NormalizedSymbolSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`spec 校验失败（${target}）：\n${parsed.error.issues.map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`).join("\n")}`);
  }
  return parsed.data;
};

const printIssues = (issues: readonly CheckIssue[]): number => {
  const fatal = issues.filter((issue) => issue.fatal);
  const warn = issues.filter((issue) => !issue.fatal);
  if (fatal.length > 0) {
    process.stdout.write(`\n致命问题 ${fatal.length} 条（必须修）：\n`);
    for (const issue of fatal) {
      process.stdout.write(`  ✗ [${issue.kind}] ${issue.detail}\n`);
    }
  }
  if (warn.length > 0) {
    process.stdout.write(`\n提示 ${warn.length} 条：\n`);
    for (const issue of warn) {
      process.stdout.write(`  · [${issue.kind}] ${issue.detail}\n`);
    }
  }
  if (issues.length === 0) {
    process.stdout.write("\n检查通过：没有致命项，也没有提示项。\n");
  }
  return fatal.length;
};

/**
 * 规则文本内嵌在 CLI 里，`skill` 只负责取出来。
 *
 * 三种用法对应三种宿主：AI 直接读 stdout（最常见）、`list` 让它先看目录、
 * `--out` 给只认磁盘目录的宿主落一份。内容同源，不会出现"文档与实现不一致"。
 */
const commandSkill = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const outDir = flagString(flags, "out");
  if (outDir !== undefined) {
    const written = await materializeSkill(outDir);
    process.stdout.write(`已落盘 ${written.length} 个文件：\n`);
    for (const path of written) {
      process.stdout.write(`  ${path}\n`);
    }
    return 0;
  }
  const name = positional[0];
  if (name === "list" || name === "ls" || name === "index") {
    process.stdout.write(skillIndexText());
    return 0;
  }
  // 不带名称时直接给主规则 —— AI 第一条命令就能拿到全部约定，不用先探目录
  const file = name === undefined ? findSkillFile("SKILL.md") : findSkillFile(name);
  if (file === undefined) {
    process.stderr.write(`没有这一篇：${name}\n\n${skillIndexText()}`);
    return 2;
  }
  process.stdout.write(file.content.endsWith("\n") ? file.content : `${file.content}\n`);
  return 0;
};

const commandTable = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const source = positional[0];
  if (source === undefined) {
    process.stderr.write("缺少引脚表路径\n");
    return 2;
  }
  const name = flagString(flags, "name");
  if (name === undefined) {
    process.stderr.write("缺少 --name（符号名，写入 .olb 的 Package 名）\n");
    return 2;
  }
  const rows = await readTable(resolve(source));
  if (rows.length === 0) {
    process.stderr.write(`表里没有有效行：${source}\n`);
    return 2;
  }
  const skipFlag = flagString(flags, "skip");
  const legendFlag = flagString(flags, "legend");
  const legend =
    legendFlag === undefined
      ? undefined
      : (await readFile(resolve(legendFlag), "utf8"))
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .filter((line) => line.trim() !== "");
  const symbol = tableToSymbol(rows, {
    name,
    ...(flagString(flags, "ref") === undefined ? {} : { refdesPrefix: flagString(flags, "ref") as string }),
    ...(flagString(flags, "fp") === undefined ? {} : { pcbFootprint: flagString(flags, "fp") as string }),
    ...(flagNumber(flags, "left") === undefined ? {} : { leftCount: flagNumber(flags, "left") as number }),
    ...(flagNumber(flags, "pin-length") === undefined ? {} : { pinLength: flagNumber(flags, "pin-length") as number }),
    ...(skipFlag === undefined ? {} : { skip: skipFlag.split(",").map((item) => item.trim()) }),
    ...(legend === undefined ? {} : { legend }),
  });
  const out = resolve(flagString(flags, "o") ?? `${name}.spec.json`);
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(symbol, null, 2)}\n`, "utf8");
  const body = symbol.sections[0];
  process.stdout.write(
    `生成 ${out}\n  符号 ${symbol.name}　位号 ${symbol.refdesPrefix}　${body.pins.length} 脚\n  本体 ${body.shapes[0]?.kind === "rect" ? `${body.shapes[0].max.x} × ${body.shapes[0].max.y}` : "?"} 单位（1 单位 = 10 mil）\n`,
  );
  return 0;
};

const commandCheck = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const path = positional[0];
  if (path === undefined) {
    process.stderr.write("缺少 spec 路径\n");
    return 2;
  }
  const symbol = await loadSpec(path);
  const issues = checkSymbol(symbol);
  if (flagBool(flags, "json")) {
    process.stdout.write(`${JSON.stringify({ symbol: symbol.name, issues }, null, 2)}\n`);
  } else {
    process.stdout.write(`检查 ${symbol.name}（${symbol.sections.length} 段）\n`);
    printIssues(issues);
  }
  return issues.some((issue) => issue.fatal) ? 1 : 0;
};

type RenderArtifacts = {
  readonly png: string;
  readonly svg: string;
  readonly issues: readonly CheckIssue[];
};

const renderTo = async (
  symbol: NormalizedSymbol,
  outDir: string,
  stage: string,
  flags: Flags,
): Promise<RenderArtifacts> => {
  const scale = flagNumber(flags, "scale") ?? 3;
  const grid = flagNumber(flags, "grid") ?? 10;
  const { svg, issues } = renderSymbolSvg(symbol, {
    gridStep: grid,
    checks: !flagBool(flags, "no-checks"),
    caption: stage,
  });
  const directory = resolve(outDir);
  await mkdir(directory, { recursive: true });
  const stem = `${symbol.name}.${stage}`;
  const svgPath = join(directory, `${stem}.svg`);
  const pngPath = join(directory, `${stem}.png`);
  await writeFile(svgPath, svg, "utf8");
  const size = await svgToPng(svg, pngPath, scale);
  process.stdout.write(`出图 ${pngPath}　${size.width}×${size.height} px\n`);
  return { png: pngPath, svg: svgPath, issues };
};

const commandRender = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const path = positional[0];
  if (path === undefined) {
    process.stderr.write("缺少 spec 路径\n");
    return 2;
  }
  const symbol = await loadSpec(path);
  const outDir = flagString(flags, "out") ?? dirname(resolve(path));
  const stage = flagString(flags, "stage") ?? "pre";
  const { issues } = await renderTo(symbol, outDir, stage, flags);
  printIssues(issues);
  return issues.some((issue) => issue.fatal) ? 1 : 0;
};

const commandWrite = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const path = positional[0];
  const olb = flagString(flags, "olb");
  if (path === undefined || olb === undefined) {
    process.stderr.write("用法：symcli write <spec.json> --olb <库.OLB>\n");
    return 2;
  }
  const symbol = await loadSpec(path);
  const issues = checkSymbol(symbol);
  const fatal = issues.filter((issue) => issue.fatal);
  if (fatal.length > 0 && !flagBool(flags, "force")) {
    process.stdout.write("拒绝写入：存在致命问题。先修 spec（或 --force 强行写入）。\n");
    printIssues(issues);
    return 1;
  }
  const toolchain = await locateToolchain({ bin: flagString(flags, "bin") });
  if (toolchain === null) {
    process.stderr.write("找不到 Cadence tools/bin（tclsh.exe + orDb_Dll_Tcl*.dll）。用 --bin 指定，或设 E2A_CADENCE_BIN。\n");
    return 2;
  }
  const target = resolve(olb);
  const xml = buildCaptureLibraryXml(symbol, target);
  const xmlPath = `${target}.${Date.now()}.xml`;
  await writeFile(xmlPath, xml, "utf8");
  const outcome = await writeOlb(toolchain, xml, target, { force: flagBool(flags, "force") });
  process.stdout.write(
    [
      outcome.ok ? `写入成功 ${target}` : `写入失败：${outcome.message}`,
      `  mode ${outcome.mode}（0=新建 1=覆盖）　${outcome.created ? "新建库" : "已有库"}`,
      outcome.backupPath === null ? "  无备份（目标原本不存在）" : `  写前备份 ${outcome.backupPath}`,
      `  XML 留档 ${xmlPath}`,
    ].join("\n") + "\n",
  );
  return outcome.ok ? 0 : 1;
};

const commandDump = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const olb = positional[0];
  const part = flagString(flags, "part");
  if (olb === undefined || part === undefined) {
    process.stderr.write("用法：symcli dump <库.OLB> --part <器件名>\n");
    return 2;
  }
  const toolchain = await locateToolchain({ bin: flagString(flags, "bin") });
  if (toolchain === null) {
    process.stderr.write("找不到 Cadence tools/bin。用 --bin 指定。\n");
    return 2;
  }
  // 导出的中间 XML 不能落在库目录里（那是用户的 Cadence 工程目录，别污染）
  const outFlag = flagString(flags, "o");
  const scratch = outFlag === undefined ? await mkdtempDirectory() : dirname(resolve(outFlag));
  const xmlPath = join(scratch, `${part}.dump.xml`);
  const result = await exportOlb(toolchain, olb, xmlPath);
  if (!result.ok) {
    process.stderr.write(`导出失败：${result.message}\n`);
    return 1;
  }
  const { packages } = parseLibraryXml(await readFile(xmlPath, "utf8"));
  const found = packages.find((item) => item.name === part);
  if (found === undefined) {
    process.stderr.write(
      `库里没有器件 ${part}。现有 ${packages.length} 个，前 20 个：${packages.slice(0, 20).map((item) => item.name).join(", ")}\n`,
    );
    return 1;
  }
  const out = flagString(flags, "o");
  if (out !== undefined) {
    await writeFile(resolve(out), `${JSON.stringify(found, null, 2)}\n`, "utf8");
    process.stdout.write(`导出 spec ${resolve(out)}\n`);
  }
  process.stdout.write(
    `回读 ${found.name}：${found.sections.length} 段 / ${found.sections.reduce((sum, section) => sum + section.pins.length, 0)} 脚　XML ${xmlPath}\n`,
  );
  return 0;
};

type VerifyReport = {
  readonly part: string;
  readonly pinCount: number;
  readonly sectionCount: number;
  readonly diff: readonly DiffEntry[];
  readonly png: string;
  readonly issues: readonly CheckIssue[];
};

const verifyLibrary = async (
  symbol: NormalizedSymbol,
  olbPath: string,
  part: string,
  outDir: string,
  bin: string | undefined,
): Promise<VerifyReport> => {
  const toolchain = await locateToolchain({ bin });
  if (toolchain === null) {
    throw new Error("找不到 Cadence tools/bin（tclsh.exe + orDb_Dll_Tcl*.dll）");
  }
  const xmlPath = join(resolve(outDir), `${part}.readback.xml`);
  await mkdir(resolve(outDir), { recursive: true });
  const exported = await exportOlb(toolchain, olbPath, xmlPath);
  if (!exported.ok) {
    throw new Error(`从 .olb 导出失败：${exported.message}`);
  }
  const { packages } = parseLibraryXml(await readFile(xmlPath, "utf8"));
  const actual = packages.find((item) => item.name === part);
  if (actual === undefined) {
    throw new Error(`写入后回读不到器件 ${part}（库里有 ${packages.length} 个 Package）`);
  }
  const rendered = await renderTo(actual, outDir, "post", {});
  return {
    part,
    pinCount: actual.sections.reduce((sum, section) => sum + section.pins.length, 0),
    sectionCount: actual.sections.length,
    diff: diffSymbols(symbol, actual),
    png: rendered.png,
    issues: rendered.issues,
  };
};

const commandVerify = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const path = positional[0];
  const olb = flagString(flags, "olb");
  const outDir = flagString(flags, "out");
  if (path === undefined || olb === undefined || outDir === undefined) {
    process.stderr.write("用法：symcli verify <spec.json> --olb <库.OLB> --out <目录>\n");
    return 2;
  }
  const symbol = await loadSpec(path);
  const part = flagString(flags, "part") ?? symbol.name;
  try {
    const report = await verifyLibrary(symbol, resolve(olb), part, outDir, flagString(flags, "bin"));
    process.stdout.write(
      `回读 ${report.part}：${report.sectionCount} 段 / ${report.pinCount} 脚\n后图 ${report.png}\n`,
    );
    if (report.diff.length === 0) {
      process.stdout.write("与 spec 逐脚比对：完全一致。\n");
    } else {
      process.stdout.write(`与 spec 有 ${report.diff.length} 处差异：\n`);
      for (const entry of report.diff.slice(0, 60)) {
        process.stdout.write(`  · [${entry.kind}] ${entry.detail}\n`);
      }
      if (report.diff.length > 60) {
        process.stdout.write(`  …… 其余 ${report.diff.length - 60} 条见报告 JSON\n`);
      }
    }
    printIssues(report.issues);
    return report.diff.length === 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
};

const commandAll = async (positional: readonly string[], flags: Flags): Promise<number> => {
  const source = positional[0];
  const name = flagString(flags, "name");
  const olb = flagString(flags, "olb");
  const outDir = flagString(flags, "out");
  if (source === undefined || name === undefined || olb === undefined || outDir === undefined) {
    process.stderr.write("用法：symcli all <表.csv> --name <符号名> --olb <库.OLB> --out <目录>\n");
    return 2;
  }
  const specPath = join(resolve(outDir), `${name}.spec.json`);
  const tableCode = await commandTable([source], { ...flags, name, o: specPath });
  if (tableCode !== 0) {
    return tableCode;
  }
  const symbol = await loadSpec(specPath);
  process.stdout.write("\n[1/4] 写前检查\n");
  const issues = checkSymbol(symbol);
  printIssues(issues);
  process.stdout.write("\n[2/4] 写前出图（人先看图，再决定写不写）\n");
  const before = await renderTo(symbol, outDir, "pre", flags);
  if (issues.some((issue) => issue.fatal) && !flagBool(flags, "force")) {
    process.stdout.write(
      `\n停止：写前检查有 ${issues.filter((issue) => issue.fatal).length} 条致命问题，未写入库。\n图已生成：${before.png}\n`,
    );
    return 1;
  }
  process.stdout.write("\n[3/4] 写库\n");
  const writeCode = await commandWrite([specPath], { ...flags, olb });
  if (writeCode !== 0) {
    return writeCode;
  }
  process.stdout.write("\n[4/4] 写后回读 + 出图比对\n");
  const verifyCode = await commandVerify([specPath], { ...flags, olb, out: outDir, part: symbol.name });
  process.stdout.write(
    `\n前图 ${before.png}\n后图 ${join(resolve(outDir), `${symbol.name}.post.png`)}\n两张图 + 上面的检查清单就是本次改动的验收依据。\n`,
  );
  return verifyCode;
};

const main = async (): Promise<number> => {
  const { command, positional, flags } = parseArgv(process.argv.slice(2));
  switch (command) {
    case "table":
      return commandTable(positional, flags);
    case "check":
      return commandCheck(positional, flags);
    case "render":
      return commandRender(positional, flags);
    case "write":
      return commandWrite(positional, flags);
    case "dump":
      return commandDump(positional, flags);
    case "verify":
      return commandVerify(positional, flags);
    case "all":
      return commandAll(positional, flags);
    case "skill":
    case "rules":
      return commandSkill(positional, flags);
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`未知命令：${command}\n\n${USAGE}`);
      return 2;
  }
};

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`失败：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
