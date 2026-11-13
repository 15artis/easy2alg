import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import captureRules from "./skill/references/capture-rules.md?raw";
import troubleshooting from "./skill/references/troubleshooting.md?raw";
import skillMain from "./skill/SKILL.md?raw";

/**
 * skill 规则内嵌在 CLI 里。
 *
 * 为什么不用外部目录：规则要跟着 exe 走。编进 `symcli.mjs` 之后，一个文件就是全部，
 * 换电脑、进 asar、只拷贝单文件都能用；AI 侧 `symcli skill` 直接拿文本，不需要
 * 知道规则文件被放在哪个盘。
 *
 * 真源仍在 `src/cli/skill/**.md`（人改的地方），构建时由 vite 的 `?raw` 变成字符串。
 * 改完必须 `npm run cli:build`，否则 CLI 输出的还是旧规则。
 */

export type SkillFile = {
  /** 相对 skill 根的路径，同时用作 `symcli skill <名称>` 的键 */
  readonly path: string;
  readonly content: string;
  readonly summary: string;
};

export const SKILL_FILES: readonly SkillFile[] = [
  {
    path: "SKILL.md",
    content: skillMain,
    summary: "主规则：硬规则、命令、引脚表格式、注释块、常见错误、出图怎么读",
  },
  {
    path: "references/capture-rules.md",
    content: captureRules,
    summary: "Capture 符号的实测口径：坐标、引脚、标签落点、写库语义",
  },
  {
    path: "references/troubleshooting.md",
    content: troubleshooting,
    summary: "故障判定顺序：重号、重叠、未落格、库被占用、回读为空、前后图不一致",
  },
];

const normalizeKey = (value: string): string =>
  value
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^skill\//i, "")
    .trim()
    .toLowerCase();

/** 按名称找篇目；也认 `capture-rules`、`capture-rules.md`、`references/capture-rules.md` 三种写法。 */
export const findSkillFile = (name: string): SkillFile | undefined => {
  const key = normalizeKey(name);
  return SKILL_FILES.find((file) => {
    const full = normalizeKey(file.path);
    const base = full.split("/").pop() ?? full;
    return key === full || key === base || `${key}.md` === full || `${key}.md` === base;
  });
};

export const skillIndexText = (): string => {
  const lines = SKILL_FILES.map((file) => `  ${file.path.padEnd(32)} ${file.summary}`);
  return ["symcli 内置规则（用 `symcli skill <名称>` 取全文）：", "", ...lines, ""].join("\n");
};

/**
 * 把内置规则落成文件，返回写出的绝对路径。
 *
 * 有些宿主只认磁盘上的 SKILL.md（不会替你去跑 `symcli skill`），
 * 那就 `--out` 落一份到它扫的目录里 —— 内容与内嵌版完全同源。
 */
export const materializeSkill = async (outDir: string): Promise<string[]> => {
  const root = resolve(outDir);
  const written: string[] = [];
  for (const file of SKILL_FILES) {
    const target = join(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, "utf8");
    written.push(target);
  }
  return written;
};
