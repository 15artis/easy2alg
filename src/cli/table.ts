import { readFile } from "node:fs/promises";
import type {
  NormalizedSymbol,
  NormalizedSymbolPin,
  NormalizedSymbolSection,
  NormalizedSymbolShape,
  SymbolPinType,
} from "../shared/schemas";
import { SYMBOL_LABEL_OFFSET, pinLabelWidth, pinNamesSuppressed, symbolFontHeight } from "../shared/symbol-labels";

/**
 * 引脚表（CSV）→ 符号骨架。
 *
 * 为什么不直接编辑 .olb 的 XML：那里面有 40 多个必填属性（hotptX / startX /
 * position / PropDispType …），写错一个 Capture 不报错、只是画错。CSV 是人和 AI
 * 都能可靠编辑的最小面，几何由这里统一算，写库交给 capture-olb.ts 的既有实现。
 *
 * 排版规则（Capture 惯例，不是随手定的）：
 *  - 左右两侧竖排，脚号小的在左、自上而下；间距固定 10 单位 = 100 mil
 *  - 引脚长 30 单位，两端都落在 10 单位网格（Capture 原理图默认吸附网格）
 *  - 本体宽由**该侧最长名字**决定：名字从本体边内缩 5 单位起排，占 4.5 单位/字符
 *  - 本体高 = 较长一侧的脚数 × 10 + 上下各 10，保证边缘也落格
 */

const PIN_LENGTH = 30;
const PIN_PITCH = 10;
const BODY_PAD = 10;
/** 左右两条名字竖带之间至少留这么宽，避免两侧名字背靠背贴上 */
const BODY_GAP = 20;
const MIN_BODY_WIDTH = 40;

export type TableRow = {
  readonly pin: string;
  readonly name: string;
  readonly side: "left" | "right" | "top" | "bottom" | null;
  readonly type: SymbolPinType;
  readonly note: string;
};

/** 极简 CSV 解析：支持双引号包裹与 `""` 转义，够用且无依赖。 */
export const parseCsv = (text: string): string[][] => {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((cell) => cell.trim() !== ""));
};

const HEADER_ALIASES: Readonly<Record<keyof TableRow, readonly string[]>> = {
  pin: ["pin", "引脚", "脚号", "pin number", "number"],
  name: ["name", "符号名", "引脚名", "名称", "signal", "符号名（本图）"],
  side: ["side", "位置", "方向"],
  type: ["type", "类型", "电气类型"],
  note: ["note", "功能", "说明", "备注", "引脚功能"],
};

const findColumn = (header: readonly string[], key: keyof TableRow): number => {
  const aliases = HEADER_ALIASES[key];
  const normalized = header.map((cell) => cell.trim().toLowerCase());
  for (const alias of aliases) {
    const index = normalized.indexOf(alias.toLowerCase());
    if (index >= 0) {
      return index;
    }
  }
  return -1;
};

const PIN_TYPES: readonly SymbolPinType[] = [
  "input",
  "output",
  "bidirectional",
  "passive",
  "power",
  "openCollector",
  "openEmitter",
  "tristate",
  "unspecified",
];

const normalizeType = (value: string): SymbolPinType => {
  const lower = value.trim().toLowerCase();
  if ((PIN_TYPES as readonly string[]).includes(lower)) {
    return lower as SymbolPinType;
  }
  // 中文表里的“方向”列写成 电源/地/双向/输入/输出，映射到 Capture 的电气类型
  if (lower.includes("电源") || lower.includes("power") || lower.includes("vcc")) {
    return "power";
  }
  if (lower.includes("地") || lower.includes("gnd") || lower.includes("ground")) {
    return "power";
  }
  if (lower.includes("双向") || lower.includes("bidir")) {
    return "bidirectional";
  }
  if (lower.includes("输入") || lower === "in") {
    return "input";
  }
  if (lower.includes("输出") || lower === "out") {
    return "output";
  }
  return "passive";
};

const normalizeSide = (value: string): TableRow["side"] => {
  const lower = value.trim().toLowerCase();
  if (lower === "left" || lower === "左" || lower.startsWith("left")) {
    return "left";
  }
  if (lower === "right" || lower === "右" || lower.startsWith("right")) {
    return "right";
  }
  if (lower === "top" || lower === "上") {
    return "top";
  }
  if (lower === "bottom" || lower === "下" || lower === "b") {
    return "bottom";
  }
  return null;
};

export const readTable = async (path: string): Promise<TableRow[]> => {
  const rows = parseCsv(await readFile(path, "utf8"));
  if (rows.length === 0) {
    return [];
  }
  const header = rows[0];
  const columnPin = findColumn(header, "pin");
  const columnName = findColumn(header, "name");
  if (columnPin < 0 || columnName < 0) {
    throw new Error(
      `表头缺少引脚列或名字列。当前表头：${header.join(" | ")}；需要含「引脚/pin」与「符号名/name」两列`,
    );
  }
  const columnSide = findColumn(header, "side");
  const columnType = findColumn(header, "type");
  const columnNote = findColumn(header, "note");
  const cell = (row: readonly string[], index: number): string =>
    index < 0 ? "" : (row[index] ?? "").trim();

  const parsed: TableRow[] = [];
  for (const row of rows.slice(1)) {
    const pin = cell(row, columnPin);
    const name = cell(row, columnName);
    if (pin === "" || pin === "-" || pin === "—") {
      continue;
    }
    parsed.push({
      pin,
      name,
      side: normalizeSide(cell(row, columnSide)),
      type: normalizeType(cell(row, columnType)),
      note: cell(row, columnNote),
    });
  }
  return parsed;
};

/** 自然序：1、2、10、75、G1、G2（与 buildCaptureLibraryXml 的 position 顺序一致）。 */
const comparePins = (left: string, right: string): number =>
  left.localeCompare(right, "en", { numeric: true, sensitivity: "base" });

const snapUp = (value: number, step: number): number => Math.ceil(value / step) * step;

export type BuildOptions = {
  readonly name: string;
  readonly refdesPrefix?: string;
  readonly pcbFootprint?: string;
  /** 左侧放几个脚；不传则按总脚数对半分 */
  readonly leftCount?: number;
  readonly pinLength?: number;
  /** 不排布的脚号（Key B 缺口 12~19 这类） */
  readonly skip?: readonly string[];
  /**
   * 本体中缝里的注释文本（每项一行，ASCII）。
   *
   * 为什么放中缝：左右两侧已经被引脚名占满，69 脚的表逐脚加注释会把本体撑到
   * 3 倍宽；中缝本来就是空的，把"哪种协议用哪几个脚"这类速查放进去不额外占地。
   * 文本会写进 OLB 的 CommentText，随符号一起显示在原理图上。
   */
  readonly legend?: readonly string[];
};

/** 注释文本字号（源单位）：经 symbolFontHeight 折算后比引脚名小一号。 */
const LEGEND_FONT = 6;
/** 注释行距，与 render / capture-olb 的 round(height × 1.556) 同口径。 */
const LEGEND_STEP = 12;

const expandSkip = (spec: readonly string[] | undefined): Set<string> => {
  const set = new Set<string>();
  for (const item of spec ?? []) {
    const range = /^(\d+)\s*[-~]\s*(\d+)$/.exec(item.trim());
    if (range !== null) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      for (let value = Math.min(from, to); value <= Math.max(from, to); value += 1) {
        set.add(String(value));
      }
    } else if (item.trim() !== "") {
      set.add(item.trim());
    }
  }
  return set;
};

/**
 * 重名引脚一律拼脚号：`GND` → `GND_3 / GND_5 / GND_11`。
 *
 * 这是 easy2alg 既有约定（`shared/symbol-normalize.ts` 的 `dedupePinNames`），
 * CLI 也必须走同一条 —— 连接器上十几个 GND、五个 3V3 如果全叫裸名字，
 * 符号上会是一列一模一样的文字，看不出哪个脚对应哪个焊盘。
 *
 * 必须**在布局之前**做：名字变长（`GND_3` 比 `GND` 宽）会改变本体宽度，
 * 放到布局后会被判 overflow。
 */
const dedupeTableNames = (rows: readonly TableRow[]): TableRow[] => {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = row.name.trim();
    if (name !== "") {
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  const used = new Set<string>();
  return rows.map((row) => {
    const name = row.name.trim();
    if (name === "") {
      return row;
    }
    let candidate = (counts.get(name) ?? 0) > 1 ? `${name}_${row.pin}` : name;
    let counter = 2;
    while (used.has(candidate)) {
      candidate = `${name}_${row.pin}_${counter}`;
      counter += 1;
    }
    used.add(candidate);
    return candidate === row.name ? row : { ...row, name: candidate };
  });
};

export const tableToSymbol = (
  rows: readonly TableRow[],
  options: BuildOptions,
): NormalizedSymbol => {
  const skip = expandSkip(options.skip);
  const pinLength = options.pinLength ?? PIN_LENGTH;
  const usable = dedupeTableNames(
    rows
      .filter((row) => !skip.has(row.pin))
      .filter((row, index, list) => list.findIndex((other) => other.pin === row.pin) === index)
      .sort((left, right) => comparePins(left.pin, right.pin)),
  );

  // 上下引脚由 placeVertical 单独摆，不能参与左右分列 —— 否则会被分到右列一次、
  // 又被摆到底部一次，脚号重复（check 会直接报 duplicate）
  const horizontal = usable.filter((row) => row.side !== "top" && row.side !== "bottom");
  const explicitTop = usable.filter((row) => row.side === "top");
  const explicitBottom = usable.filter((row) => row.side === "bottom");
  const explicitLeft = horizontal.filter((row) => row.side === "left");
  const explicitRight = horizontal.filter((row) => row.side === "right");
  const auto = horizontal.filter((row) => row.side === null);

  const useExplicit = explicitLeft.length + explicitRight.length > 0;
  let leftRows: TableRow[];
  let rightRows: TableRow[];
  const targetLeft = options.leftCount ?? Math.ceil(horizontal.length / 2);
  if (useExplicit) {
    // 表里给了 side 就照办；没标的按顺序先补左列到目标脚数，剩下的给右列
    // （只指定了 right 时不至于把 60 多个脚全塞进左列）
    leftRows = [...explicitLeft];
    rightRows = [...explicitRight];
    const queue = [...auto];
    while (leftRows.length < targetLeft && queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) {
        leftRows.push(next);
      }
    }
    rightRows.push(...queue);
  } else {
    leftRows = horizontal.slice(0, targetLeft);
    rightRows = horizontal.slice(targetLeft);
  }
  // 分完列再按脚号排一次：显式指定 side 的脚（G1~G4）也要落回它们在脚号序里的位置，
  // 否则会被顶到列首，图上看起来像"机械脚是第一脚"
  const byNumber = (left: TableRow, right: TableRow): number => comparePins(left.pin, right.pin);
  leftRows = [...leftRows].sort(byNumber);
  rightRows = [...rightRows].sort(byNumber);

  const longest = (list: readonly TableRow[]): number =>
    list.reduce((max, row) => Math.max(max, pinLabelWidth(row.name)), 0);
  const leftDepth = longest(leftRows);
  const rightDepth = longest(rightRows);
  const legendLines = (options.legend ?? [])
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line) => line.length > 0);
  const legendWidth = legendLines.reduce((max, line) => Math.max(max, pinLabelWidth(line)), 0);
  const contentWidth =
    (leftDepth > 0 ? leftDepth + SYMBOL_LABEL_OFFSET : 0) +
    (rightDepth > 0 ? rightDepth + SYMBOL_LABEL_OFFSET : 0) +
    BODY_GAP +
    (legendLines.length > 0 ? legendWidth + BODY_GAP : 0);
  // 宽度取 20 的倍数：本体中线因此必落在 10 单位网格上，上/下引脚才能对称且落格
  const bodyWidth = Math.max(MIN_BODY_WIDTH, snapUp(contentWidth, PIN_PITCH * 2));

  const verticalRows = [...explicitTop, ...explicitBottom];
  const rowCount = Math.max(leftRows.length, rightRows.length);
  const bodyHeight = Math.max(
    PIN_PITCH * 2,
    snapUp(rowCount * PIN_PITCH + BODY_PAD * 2, PIN_PITCH),
  );

  const pins: NormalizedSymbolPin[] = [];
  const makePin = (
    pin: string,
    name: string,
    type: SymbolPinType,
    body: { x: number; y: number },
    connection: { x: number; y: number },
  ): NormalizedSymbolPin => ({
    name,
    number: pin,
    body,
    connection,
    length: pinLength,
    type,
    // 名字与脚号相同时只留名字（Capture 会把两者都画出来，等于画两遍）
    visible: true,
  });

  leftRows.forEach((row, index) => {
    const y = BODY_PAD + index * PIN_PITCH;
    pins.push(makePin(row.pin, row.name, row.type, { x: 0, y }, { x: -pinLength, y }));
  });
  rightRows.forEach((row, index) => {
    const y = BODY_PAD + index * PIN_PITCH;
    pins.push(
      makePin(row.pin, row.name, row.type, { x: bodyWidth, y }, { x: bodyWidth + pinLength, y }),
    );
  });
  // 上/下引脚：从中间向两侧排，间距 20（留给竖排名字，10 会挤在一起）
  const verticalSpread = 20;
  const placeVertical = (list: readonly TableRow[], side: "top" | "bottom"): void => {
    list.forEach((row, index) => {
      const offset = (index - (list.length - 1) / 2) * verticalSpread;
      // 吸附到 10 单位网格：竖排引脚落半格同样接不上线
      const x = Math.round((bodyWidth / 2 + offset) / PIN_PITCH) * PIN_PITCH;
      const y = side === "top" ? 0 : bodyHeight;
      pins.push(
        makePin(
          row.pin,
          row.name,
          row.type,
          { x, y },
          { x, y: side === "top" ? -pinLength : bodyHeight + pinLength },
        ),
      );
    });
  };
  placeVertical(explicitTop, "top");
  placeVertical(explicitBottom, "bottom");

  const shapes: NormalizedSymbolShape[] = [
    {
      kind: "rect",
      min: { x: 0, y: 0 },
      max: { x: bodyWidth, y: bodyHeight },
      cornerRadius: 0,
      // 与 Capture 自带库一致：本体是填充的（导出件里 fillStyle="1"）。
      // 不填的话回读图与写前图会长得不一样，白让人怀疑"写进去的东西变了"
      filled: true,
    },
  ];

  if (legendLines.length > 0) {
    // 中缝居中：按行数算视觉块高，再让块的上下沿等距留白
    const capHeight = Math.round(symbolFontHeight(LEGEND_FONT) * 0.7);
    const blockHeight = (legendLines.length - 1) * LEGEND_STEP + capHeight + 2;
    shapes.push({
      kind: "text",
      text: legendLines.join("\n"),
      at: {
        x: Math.round((bodyWidth - legendWidth) / 2),
        y: Math.round((bodyHeight - blockHeight) / 2 + capHeight),
      },
      rotation: 0,
      height: LEGEND_FONT,
    });
  }

  const section: NormalizedSymbolSection = {
    name: options.name,
    bounds: { minX: -pinLength, minY: -pinLength, maxX: bodyWidth + pinLength, maxY: bodyHeight + pinLength },
    pins,
    shapes,
  };

  return {
    name: options.name,
    refdesPrefix: options.refdesPrefix ?? "U",
    pcbFootprint: options.pcbFootprint ?? "",
    sections: [section],
    sourceJson: JSON.stringify({
      from: "pin-table",
      generatedAt: new Date().toISOString(),
      rows: rows.length,
      skipped: [...skip],
      body: { width: bodyWidth, height: bodyHeight },
      /** 表里备注只在生成时用，不进符号；留档便于回查"这个脚当初为什么这么画" */
      notes: rows.filter((row) => row.note !== "").map((row) => [row.pin, row.note]),
    }),
  };
};

/** 供 `check` 提示用：整段名字都被关掉时，Capture 只画脚号。 */
export const namesSuppressedHint = (symbol: NormalizedSymbol): boolean =>
  symbol.sections.some((section) => pinNamesSuppressed(section));
