import type { NormalizedFootprint, NormalizedPad, Point } from "./schemas";
import { footprintViewBounds } from "./preview-layers";

/**
 * PCB 封装预览的**自动尺寸标注**（用户 2026-12-31 要求：自动显示全部尺寸、
 * 每个尺寸可单独显示/隐藏、"全部显示"/"全部隐藏"按键）。
 *
 * 这里只算几何（世界坐标 mm、y 向上），不碰 React —— 预览的标注层与右侧
 * "尺寸显示"面板共用同一份结果，测试也能直接对数值下断言。
 *
 * 自动推导的尺寸：
 *  - 总宽 / 总高：最大外形 = 焊盘外沿（含旋转后的真实占位）∪ 顶层丝印外框的包围盒
 *    （BGA 等以丝印框定义外形的封装，总尺寸必须按丝印算）；
 *  - 引脚宽 / 引脚高：只按焊盘外沿算的最大尺寸（“之前的 总宽/总高”），
 *    仅当与最大外形在该方向上差 ≥ 0.05 mm 时追加，避免与总宽/总高重复刷屏；
 *  - 间距：同一列/同一排焊盘的最小重复中心距 —— 两个方向都有候选时取较小者
 *    （双排封装里较小的是引脚间距，较大的是排距）；
 *  - 排距：另一个方向上重复出现的中心距（如双排封装的左右两排中心距）；
 *  - 焊盘：出现次数最多的焊盘尺寸（按物理尺寸归组，W×H 与 H×W 视为同一种脚；
 *    正圆写 Ød）；另外补标特殊焊盘 —— 中央/散热大焊盘、成组的其它尺寸焊盘
 *    （如 USB-C 外壳脚）—— 避免只看到引脚而漏掉中间的焊盘；
 *  - 孔径：源数据里存在的孔（独立机械孔 + 带孔焊盘）中最常见的直径（槽孔写 W×H）。
 *
 * 坐标系约定：宽/高/间距沿 x 为 horizontal、沿 y 为 vertical；`side` 表示尺寸线
 * 画在被测特征哪一侧；文本锚点 `textAt` 在构造时就定好（y 向上），渲染与包围盒
 * 共用它，避免两边各算一套偏移导致文字压线或取景裁字。
 * 标签可被用户拖动（`DimensionLabelOffset`），默认位置不动；拖动只影响渲染，
 * 不影响取景（`footprintDimensionViewBounds`）。
 */

/**
 * 顶层丝印外框的包围盒：丝印线段端点 ∪ 环状丝印圆（圆形封装的外轮廓）。
 * 实心丝印圆（1 脚角标/装饰点）不算 —— 它们常故意画在轮廓外，算进去会把总宽拉偏。
 */
export const footprintSilkscreenBounds = (footprint: NormalizedFootprint): Bounds | null => {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const include = (x: number, y: number): void => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const line of footprint.lines) {
    if (line.layer !== "silkscreen") {
      continue;
    }
    include(line.start.x, line.start.y);
    include(line.end.x, line.end.y);
  }
  for (const circle of footprint.circles) {
    if (circle.layer !== "silkscreen") {
      continue;
    }
    // 描边圆环（width < 2r）；实心圆盘 width ≈ 2r 是角标，跳过
    if (circle.width >= circle.radius * 2 - 0.01) {
      continue;
    }
    const outer = circle.radius + circle.width / 2;
    include(circle.center.x - outer, circle.center.y - outer);
    include(circle.center.x + outer, circle.center.y + outer);
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
};

/**
 * 封装最大外形：焊盘包围盒 ∪ 顶层丝印外框（用户 2026-12-31：BGA 等封装
 * 的最大尺寸由丝印框定义，只按焊盘算会漏掉丝印那一圈）。
 *
 * 丝印只取线段，不取丝印圆 —— 1 脚角标/装饰圆常故意露在轮廓外，
 * 算进去会把总宽总高拉成角标外沿。丝印全部在焊盘内侧时仍是焊盘外沿。
 */
export const footprintOutlineBounds = (footprint: NormalizedFootprint): Bounds | null => {
  const pads = footprintPadBounds(footprint);
  const silk = footprintSilkscreenBounds(footprint);
  if (pads === null) {
    return silk;
  }
  if (silk === null) {
    return pads;
  }
  return {
    minX: Math.min(pads.minX, silk.minX),
    minY: Math.min(pads.minY, silk.minY),
    maxX: Math.max(pads.maxX, silk.maxX),
    maxY: Math.max(pads.maxY, silk.maxY),
  };
};

export type FootprintDimensionId =
  | "width"
  | "height"
  | "pinWidth"
  | "pinHeight"
  | "pitch"
  | "rowGap"
  | "padSize"
  | "centerPad"
  | "largePad"
  | "altPad1"
  | "altPad2"
  | "hole";

export type CalloutDimensionId = "padSize" | "centerPad" | "largePad" | "altPad1" | "altPad2" | "hole";

export type DimensionOrientation = "horizontal" | "vertical";
export type DimensionSide = "top" | "bottom" | "left" | "right";

/** 标签相对默认位置的拖动位移（世界坐标 mm，y 向上） */
export type DimensionLabelOffset = {
  readonly dx: number;
  readonly dy: number;
};

/** 按器件保存的标签位移表；缺省项 = 默认位置 */
export type DimensionLabelOffsets = Readonly<
  Partial<Record<FootprintDimensionId, DimensionLabelOffset>>
>;

export type LinearDimension = {
  readonly kind: "linear";
  readonly id: "width" | "height" | "pinWidth" | "pinHeight" | "pitch" | "rowGap";
  readonly label: string;
  /** 数值（mm）；焊盘尺寸这类组合量取宽度 */
  readonly value: number;
  /** 面板里显示的值，如 "5.40 mm" / "0.30×1.20 mm" / "Ø0.30 mm" */
  readonly valueText: string;
  /** 画布上显示的完整标注，如 "总宽 5.40 mm" */
  readonly text: string;
  readonly orientation: DimensionOrientation;
  readonly side: DimensionSide;
  /** 两个测量点（世界坐标 mm，y 向上）；水平尺寸 from.x<=to.x，竖直尺寸 from.y<=to.y */
  readonly from: Point;
  readonly to: Point;
  /** 尺寸线位置：水平 → y 坐标；竖直 → x 坐标 */
  readonly lineAt: number;
  /** 文本基线锚点（世界坐标 mm，y 向上） */
  readonly textAt: Point;
  /** 0 = 水平文字；-90 = 竖排（自下而上读） */
  readonly textRotation: 0 | -90;
  readonly textAnchor: "middle";
};

export type CalloutDimension = {
  readonly kind: "callout";
  readonly id: CalloutDimensionId;
  readonly label: string;
  readonly value: number;
  readonly valueText: string;
  readonly text: string;
  /** 引线起点：代表性焊盘/孔的中心 */
  readonly anchor: Point;
  /** 文本基线起点（左端，世界坐标 mm，y 向上） */
  readonly textAt: Point;
};

export type FootprintDimension = LinearDimension | CalloutDimension;

/** 分组容差（mm）：同一列/排的焊盘中心允许的偏差 */
const CLUSTER_TOL = 0.05;

const round3 = (value: number): number => Math.round(value * 1000) / 1000;

export const formatDimensionValue = (value: number): string => `${value.toFixed(2)} mm`;

/** 标注字号（世界 mm）。按封装跨度取比例，自动适应窗口后任何封装观感一致 */
export const dimensionFontSize = (footprint: NormalizedFootprint): number => {
  const box = footprintOutlineBounds(footprint);
  if (box === null) {
    return 0.3;
  }
  const span = Math.max(box.maxX - box.minX, box.maxY - box.minY, 0.5);
  return Math.max(span * 0.05, 0.02);
};

/** 尺寸界线越过尺寸线的长度 */
export const dimensionOvershoot = (fontSize: number): number => fontSize * 0.55;

/**
 * 估算文本宽度（世界 mm）：CJK 按全角、数字/字母按 0.58 字宽、其余按 0.45。
 * 只用于取景包围盒与标签底板，不参与任何精确计算。
 */
export const estimateTextWidth = (text: string, fontSize: number): number => {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === " ") {
      units += 0.32;
    } else if (code >= 0x2e80) {
      units += 1;
    } else if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
      units += 0.58;
    } else {
      units += 0.45;
    }
  }
  return units * fontSize;
};

/** 单个焊盘在封装坐标系里的真实角点（已含旋转；多边形焊盘直接用源轮廓） */
export const padCorners = (pad: NormalizedPad): readonly Point[] => {
  if (pad.shape === "polygon" && pad.polygon.length >= 3) {
    return pad.polygon;
  }
  const rad = (pad.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hw = pad.width / 2;
  const hh = pad.height / 2;
  return [
    { x: -hw, y: -hh },
    { x: hw, y: -hh },
    { x: hw, y: hh },
    { x: -hw, y: hh },
  ].map((corner) => ({
    x: pad.center.x + corner.x * cos - corner.y * sin,
    y: pad.center.y + corner.x * sin + corner.y * cos,
  }));
};

type Bounds = {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
};

/** 全部焊盘（含旋转/多边形）的包围盒；没有焊盘返回 null */
export const footprintPadBounds = (footprint: NormalizedFootprint): Bounds | null => {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pad of footprint.pads) {
    for (const corner of padCorners(pad)) {
      minX = Math.min(minX, corner.x);
      minY = Math.min(minY, corner.y);
      maxX = Math.max(maxX, corner.x);
      maxY = Math.max(maxY, corner.y);
    }
  }
  if (!Number.isFinite(minX)) {
    return null;
  }
  return { minX, minY, maxX, maxY };
};

/** 焊盘按旋转后的实际占位给出的视觉尺寸（旋转 90/270 时交换 W/H；任意角度取包围盒） */
const visualPadSize = (pad: NormalizedPad): { readonly w: number; readonly h: number } => {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const corner of padCorners(pad)) {
    minX = Math.min(minX, corner.x);
    minY = Math.min(minY, corner.y);
    maxX = Math.max(maxX, corner.x);
    maxY = Math.max(maxY, corner.y);
  }
  return { w: maxX - minX, h: maxY - minY };
};

type PadSizeGroup = {
  readonly w: number;
  readonly h: number;
  readonly count: number;
  readonly area: number;
  /** 全部是正圆（可写成 Ød） */
  readonly circular: boolean;
  /** 全部是多边形焊盘（非矩形轮廓，按外框取 W×H） */
  readonly polygon: boolean;
  /** 代表焊盘（右上角那一只）的中心 */
  readonly anchor: Point;
  readonly members: readonly NormalizedPad[];
};

const padSizeKey = (w: number, h: number): string =>
  `${Math.min(round3(w), round3(h)).toFixed(3)}x${Math.max(round3(w), round3(h)).toFixed(3)}`;

/**
 * 按"物理尺寸"分组统计焊盘：QFN 四边的脚长宽一样、只是横竖方向不同，
 * 必须把 W×H 与 H×W 归成同一组（否则会误报两种焊盘）。
 * 显示时的 W×H 取该组多数焊盘的视觉朝向（同数时取宽 > 高）。
 * 出现次数降序，同次数取面积大的。
 */
const collectPadGroups = (pads: readonly NormalizedPad[]): readonly PadSizeGroup[] => {
  const groups = new Map<
    string,
    {
      /** 第一种焊盘的视觉朝向（单只焊盘时保留它自己的方向） */
      readonly firstW: number;
      readonly firstH: number;
      wideCount: number;
      tallCount: number;
      count: number;
      circular: boolean;
      polygon: boolean;
      anchor: Point;
      bestScore: number;
      members: NormalizedPad[];
    }
  >();
  for (const pad of pads) {
    const { w, h } = visualPadSize(pad);
    const rw = round3(w);
    const rh = round3(h);
    const key = padSizeKey(rw, rh);
    const score = pad.center.x + pad.center.y;
    const circular = pad.shape === "circle" && Math.abs(rw - rh) <= 0.02;
    const polygon = pad.shape === "polygon" && pad.polygon.length >= 3;
    const wide = rw >= rh;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        firstW: rw,
        firstH: rh,
        wideCount: wide ? 1 : 0,
        tallCount: wide ? 0 : 1,
        count: 1,
        circular,
        polygon,
        anchor: { ...pad.center },
        bestScore: score,
        members: [pad],
      });
    } else {
      existing.count += 1;
      if (wide) existing.wideCount += 1;
      else existing.tallCount += 1;
      existing.circular = existing.circular && circular;
      existing.polygon = existing.polygon && polygon;
      existing.members.push(pad);
      if (score > existing.bestScore) {
        existing.bestScore = score;
        existing.anchor = { ...pad.center };
      }
    }
  }
  return [...groups.values()]
    .map((group) => {
      const useWide = group.count === 1 ? group.firstW >= group.firstH : group.wideCount >= group.tallCount;
      const w = useWide
        ? Math.max(group.firstW, group.firstH)
        : Math.min(group.firstW, group.firstH);
      const h = useWide
        ? Math.min(group.firstW, group.firstH)
        : Math.max(group.firstW, group.firstH);
      return {
        w,
        h,
        count: group.count,
        area: w * h,
        circular: group.circular,
        polygon: group.polygon,
        anchor: group.anchor,
        members: group.members,
      };
    })
    .sort((a, b) => b.count - a.count || b.area - a.area || b.w - a.w || b.h - a.h);
};

/** 一组以外其余焊盘的包围盒；没有其余焊盘返回 null */
const boundsExcluding = (
  pads: readonly NormalizedPad[],
  excluded: readonly NormalizedPad[],
): Bounds | null => {
  const skipped = new Set(excluded);
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const pad of pads) {
    if (skipped.has(pad)) {
      continue;
    }
    for (const corner of padCorners(pad)) {
      minX = Math.min(minX, corner.x);
      minY = Math.min(minY, corner.y);
      maxX = Math.max(maxX, corner.x);
      maxY = Math.max(maxY, corner.y);
    }
  }
  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
};

/** 焊盘尺寸文字：正圆写 Ød，其余写 W×H */
export const formatPadSize = (size: {
  readonly w: number;
  readonly h: number;
  readonly circular: boolean;
}): string =>
  size.circular && Math.abs(size.w - size.h) <= 0.02
    ? `Ø${size.w.toFixed(2)} mm`
    : `${size.w.toFixed(2)}×${size.h.toFixed(2)} mm`;

type PitchCandidate = {
  /** 焊盘沿这个方向排布（vertical = 沿 y 叠放，尺寸线竖直） */
  readonly direction: DimensionOrientation;
  readonly value: number;
  readonly count: number;
  readonly pairs: readonly { readonly from: Point; readonly to: Point }[];
};

const clusterPads = (
  pads: readonly NormalizedPad[],
  coord: (pad: NormalizedPad) => number,
  tolerance: number,
): readonly (readonly NormalizedPad[])[] => {
  const sorted = [...pads].sort((a, b) => coord(a) - coord(b));
  const clusters: NormalizedPad[][] = [];
  let current: NormalizedPad[] = [];
  let sum = 0;
  for (const pad of sorted) {
    if (current.length === 0) {
      current = [pad];
      sum = coord(pad);
      continue;
    }
    if (Math.abs(coord(pad) - sum / current.length) <= tolerance) {
      current.push(pad);
      sum += coord(pad);
    } else {
      clusters.push(current);
      current = [pad];
      sum = coord(pad);
    }
  }
  if (current.length > 0) {
    clusters.push(current);
  }
  return clusters;
};

/** 某方向上所有"相邻脚距"候选，按出现次数降序（同次数取较小值） */
const pitchCandidates = (
  pads: readonly NormalizedPad[],
  direction: DimensionOrientation,
): readonly PitchCandidate[] => {
  const cross = (pad: NormalizedPad): number =>
    direction === "vertical" ? pad.center.x : pad.center.y;
  const along = (pad: NormalizedPad): number =>
    direction === "vertical" ? pad.center.y : pad.center.x;
  const tally = new Map<
    string,
    { readonly value: number; count: number; readonly pairs: { readonly from: Point; readonly to: Point }[] }
  >();
  for (const cluster of clusterPads(pads, cross, CLUSTER_TOL)) {
    const ordered = [...cluster].sort((a, b) => along(a) - along(b));
    for (let index = 0; index < ordered.length - 1; index += 1) {
      const first = ordered[index];
      const second = ordered[index + 1];
      const spacing = along(second) - along(first);
      if (spacing <= CLUSTER_TOL) {
        continue;
      }
      const value = round3(spacing);
      const key = value.toFixed(3);
      const entry = tally.get(key) ?? { value, count: 0, pairs: [] };
      entry.count += 1;
      entry.pairs.push({
        from: { x: first.center.x, y: first.center.y },
        to: { x: second.center.x, y: second.center.y },
      });
      tally.set(key, entry);
    }
  }
  return [...tally.values()]
    .map((entry) => ({ direction, value: entry.value, count: entry.count, pairs: entry.pairs }))
    .sort((a, b) => b.count - a.count || a.value - b.value);
};

const choosePitch = (
  vertical: PitchCandidate | undefined,
  horizontal: PitchCandidate | undefined,
): PitchCandidate | null => {
  if (vertical !== undefined && horizontal !== undefined) {
    // 两个方向都有重复中心距 → 较小的是引脚间距，另一个留给"排距"
    return horizontal.value < vertical.value - 0.005 ? horizontal : vertical;
  }
  return vertical ?? horizontal ?? null;
};

const chooseRowGap = (
  candidates: readonly PitchCandidate[],
  pitch: PitchCandidate,
): PitchCandidate | null => {
  const rest = candidates.filter((candidate) => Math.abs(candidate.value - pitch.value) > 0.02);
  if (rest.length === 0) {
    return null;
  }
  // 出现次数最多者优先；次数相同优先取与间距垂直的方向（双排封装的典型情况）
  return [...rest].sort((a, b) => {
    if (b.count !== a.count) {
      return b.count - a.count;
    }
    const aOpposite = a.direction !== pitch.direction ? 1 : 0;
    const bOpposite = b.direction !== pitch.direction ? 1 : 0;
    if (aOpposite !== bOpposite) {
      return bOpposite - aOpposite;
    }
    return a.value - b.value;
  })[0];
};

/** 挑出最靠近 size 侧的锚点对：左侧取最小 x、右侧最大 x、上方最大 y、下方最小 y */
const pickPair = (
  candidate: PitchCandidate,
  side: DimensionSide,
): { readonly from: Point; readonly to: Point } => {
  const score = (pair: { readonly from: Point; readonly to: Point }): number => {
    switch (side) {
      case "left":
        return Math.min(pair.from.x, pair.to.x);
      case "right":
        return -Math.max(pair.from.x, pair.to.x);
      case "top":
        return -Math.max(pair.from.y, pair.to.y);
      case "bottom":
        return Math.min(pair.from.y, pair.to.y);
    }
  };
  return [...candidate.pairs].sort((a, b) => score(a) - score(b))[0];
};

const buildLinear = (args: {
  readonly id: LinearDimension["id"];
  readonly label: string;
  readonly orientation: DimensionOrientation;
  readonly side: DimensionSide;
  readonly from: Point;
  readonly to: Point;
  readonly lineAt: number;
  readonly fontSize: number;
  readonly value: number;
}): LinearDimension => {
  const { fontSize: fs } = args;
  const from =
    args.orientation === "horizontal"
      ? { x: Math.min(args.from.x, args.to.x), y: args.from.y }
      : { x: args.from.x, y: Math.min(args.from.y, args.to.y) };
  const to =
    args.orientation === "horizontal"
      ? { x: Math.max(args.from.x, args.to.x), y: args.from.y }
      : { x: args.from.x, y: Math.max(args.from.y, args.to.y) };
  const valueText = formatDimensionValue(args.value);
  const textAt =
    args.orientation === "horizontal"
      ? { x: (from.x + to.x) / 2, y: args.lineAt + fs * 0.5 }
      : {
          x: args.lineAt + (args.side === "right" ? fs * 1.4 : -fs * 0.3),
          y: (from.y + to.y) / 2,
        };
  return {
    kind: "linear",
    id: args.id,
    label: args.label,
    value: args.value,
    valueText,
    text: `${args.label} ${valueText}`,
    orientation: args.orientation,
    side: args.side,
    from,
    to,
    lineAt: args.lineAt,
    textAt,
    textRotation: args.orientation === "horizontal" ? 0 : -90,
    textAnchor: "middle",
  };
};

type RawCallout = {
  readonly id: CalloutDimensionId;
  readonly label: string;
  readonly value: number;
  readonly valueText: string;
  readonly anchor: Point;
};

/**
 * 焊盘尺寸标注：主尺寸（出现次数最多的那一组）+ 特殊焊盘。
 * 特殊焊盘（用户 2026-12-31「中间的焊盘没有显示尺寸，还需要考虑其他焊盘的特殊性」）：
 *  - 单个大焊盘（面积 ≥ 主尺寸 1.8 倍）落在其余焊盘包围盒中部 → "中心焊盘"
 *    （QFN/DFN 的散热焊盘），落在边缘 → "大焊盘"（如 SOT-89 的散热片）；
 *  - 出现 ≥ 2 次、尺寸与主尺寸不同的另一组焊盘（如 USB-C 外壳脚）→
 *    "大焊盘" / "小焊盘" / "异形焊盘"；最多列 2 组，避免零星杂脚刷屏。
 */
const padCallouts = (footprint: NormalizedFootprint): readonly RawCallout[] => {
  const pads = footprint.pads;
  if (pads.length === 0) {
    return [];
  }
  const groups = collectPadGroups(pads);
  const dominant = groups[0];
  const callouts: RawCallout[] = [
    {
      id: "padSize",
      label: "焊盘",
      value: dominant.w,
      valueText: formatPadSize(dominant),
      anchor: dominant.anchor,
    },
  ];
  const extras = groups
    .slice(1)
    .filter((group) => group.count >= 2 || group.area >= dominant.area * 1.8)
    .sort((a, b) => b.area - a.area || b.count - a.count)
    .slice(0, 2);
  const usedLabels = new Set<string>(["焊盘"]);
  const uniqueLabel = (base: string): string => {
    if (!usedLabels.has(base)) {
      usedLabels.add(base);
      return base;
    }
    let index = 2;
    while (usedLabels.has(`${base}${index}`)) {
      index += 1;
    }
    const label = `${base}${index}`;
    usedLabels.add(label);
    return label;
  };
  let altIndex = 0;
  for (const group of extras) {
    let id: CalloutDimensionId;
    let baseLabel: string;
    if (group.count === 1) {
      const others = boundsExcluding(pads, group.members);
      let inside = false;
      if (others !== null) {
        const spanX = others.maxX - others.minX;
        const spanY = others.maxY - others.minY;
        inside =
          spanX > 0 &&
          spanY > 0 &&
          group.anchor.x > others.minX + spanX * 0.1 &&
          group.anchor.x < others.maxX - spanX * 0.1 &&
          group.anchor.y > others.minY + spanY * 0.1 &&
          group.anchor.y < others.maxY - spanY * 0.1;
      }
      if (inside) {
        id = "centerPad";
        baseLabel = "中心焊盘";
      } else {
        id = "largePad";
        baseLabel = "大焊盘";
      }
    } else {
      altIndex += 1;
      id = altIndex === 1 ? "altPad1" : "altPad2";
      baseLabel =
        group.area > dominant.area * 1.05
          ? "大焊盘"
          : group.area < dominant.area * 0.95
            ? "小焊盘"
            : group.polygon
              ? "异形焊盘"
              : "焊盘";
    }
    callouts.push({
      id,
      label: uniqueLabel(baseLabel),
      value: group.w,
      valueText: formatPadSize(group),
      anchor: group.anchor,
    });
  }
  return callouts;
};

/** 最常见孔径（含带孔焊盘与独立机械孔）；异形孔（槽孔）按 W×H 写 */
const holeCallout = (footprint: NormalizedFootprint): RawCallout | null => {
  const holes: { readonly center: Point; readonly width: number; readonly height: number }[] = [];
  for (const pad of footprint.pads) {
    if (pad.holeWidth <= 0 && pad.holeHeight <= 0) {
      continue;
    }
    const normalized = ((Math.round(pad.rotation) % 180) + 180) % 180;
    const hw = normalized === 90 ? pad.holeHeight : pad.holeWidth;
    const hh = normalized === 90 ? pad.holeWidth : pad.holeHeight;
    holes.push({
      center: pad.center,
      width: Math.max(hw, hh),
      height: Math.min(hw, hh),
    });
  }
  for (const hole of footprint.holes) {
    holes.push({ center: hole.center, width: hole.diameter, height: hole.diameter });
  }
  if (holes.length === 0) {
    return null;
  }
  const groups = new Map<
    string,
    {
      readonly width: number;
      readonly height: number;
      count: number;
      anchor: Point;
      bestScore: number;
    }
  >();
  for (const hole of holes) {
    const width = round3(hole.width);
    const height = round3(hole.height);
    const key = `${width.toFixed(3)}x${height.toFixed(3)}`;
    const score = hole.center.x + hole.center.y;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        width,
        height,
        count: 1,
        anchor: { ...hole.center },
        bestScore: score,
      });
    } else {
      existing.count += 1;
      if (score > existing.bestScore) {
        existing.bestScore = score;
        existing.anchor = { ...hole.center };
      }
    }
  }
  const best = [...groups.values()].sort(
    (a, b) => b.count - a.count || b.width * b.height - a.width * a.height,
  )[0];
  if (best === undefined) {
    return null;
  }
  const valueText =
    Math.abs(best.width - best.height) <= 0.02
      ? `Ø${best.width.toFixed(2)} mm`
      : `${best.width.toFixed(2)}×${best.height.toFixed(2)} mm`;
  return {
    id: "hole",
    label: "孔径",
    value: best.width,
    valueText,
    anchor: best.anchor,
  };
};

/**
 * 计算封装的自动尺寸列表（顺序即右侧面板的显示顺序）。
 * 数据不足（无焊盘）时返回空数组。
 */
export const footprintDimensions = (
  footprint: NormalizedFootprint,
): readonly FootprintDimension[] => {
  // 总宽/总高取最大外形（焊盘 ∪ 顶层丝印）；其余间距/标注的排布也按它让位
  const box = footprintOutlineBounds(footprint);
  if (footprint.pads.length === 0 || box === null) {
    return [];
  }
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  const span = Math.max(width, height, 0.5);
  const fs = Math.max(span * 0.05, 0.02);
  // 尺寸线离被测特征的距离：要容得下字符高度（上方标注放字、竖排标注以字宽贴线）
  const gap = fs * 2.4;
  // 同侧多条尺寸线的轨道间距（track 0 在 gap 处，逐轨再外移 1.45×gap）
  const trackStep = gap * 1.45;
  const bottomTrack = (index: number): number => box.minY - gap - index * trackStep;
  const rightTrack = (index: number): number => box.maxX + gap + index * trackStep;
  const result: FootprintDimension[] = [];

  // 引脚之间最大尺寸（只按焊盘外沿）：与最大外形差 ≥0.05 mm 时才单列，
  // 否则（丝印没超出焊盘）它和总宽/总高数值相同，重复显示只会刷屏。
  const padBox = footprintPadBounds(footprint);
  const pinWidth = padBox === null ? width : padBox.maxX - padBox.minX;
  const pinHeight = padBox === null ? height : padBox.maxY - padBox.minY;
  const showPinWidth = width - pinWidth >= 0.05;
  const showPinHeight = height - pinHeight >= 0.05;

  result.push(
    buildLinear({
      id: "width",
      label: "总宽",
      orientation: "horizontal",
      side: "bottom",
      from: { x: box.minX, y: box.minY },
      to: { x: box.maxX, y: box.minY },
      lineAt: bottomTrack(0),
      fontSize: fs,
      value: width,
    }),
    buildLinear({
      id: "height",
      label: "总高",
      orientation: "vertical",
      side: "right",
      from: { x: box.maxX, y: box.minY },
      to: { x: box.maxX, y: box.maxY },
      lineAt: rightTrack(0),
      fontSize: fs,
      value: height,
    }),
  );
  if (showPinWidth && padBox !== null) {
    result.push(
      buildLinear({
        id: "pinWidth",
        label: "引脚宽",
        orientation: "horizontal",
        side: "bottom",
        from: { x: padBox.minX, y: padBox.minY },
        to: { x: padBox.maxX, y: padBox.minY },
        lineAt: bottomTrack(1),
        fontSize: fs,
        value: pinWidth,
      }),
    );
  }
  if (showPinHeight && padBox !== null) {
    result.push(
      buildLinear({
        id: "pinHeight",
        label: "引脚高",
        orientation: "vertical",
        side: "right",
        from: { x: padBox.maxX, y: padBox.minY },
        to: { x: padBox.maxX, y: padBox.maxY },
        lineAt: rightTrack(1),
        fontSize: fs,
        value: pinHeight,
      }),
    );
  }

  const verticalCandidates = pitchCandidates(footprint.pads, "vertical");
  const horizontalCandidates = pitchCandidates(footprint.pads, "horizontal");
  const pitch = choosePitch(verticalCandidates[0], horizontalCandidates[0]);
  if (pitch !== null) {
    const orientation = pitch.direction;
    const side: DimensionSide = orientation === "vertical" ? "left" : "top";
    const lineAt = orientation === "vertical" ? box.minX - gap : box.maxY + gap;
    const pair = pickPair(pitch, side);
    result.push(
      buildLinear({
        id: "pitch",
        label: "间距",
        orientation,
        side,
        from: pair.from,
        to: pair.to,
        lineAt,
        fontSize: fs,
        value: pitch.value,
      }),
    );
    const rowGap = chooseRowGap([...verticalCandidates, ...horizontalCandidates], pitch);
    if (rowGap !== null) {
      const gapOrientation = rowGap.direction;
      const gapSide: DimensionSide = gapOrientation === "vertical" ? "left" : "bottom";
      // 左侧让给竖直间距，底部让给总宽/引脚宽：再往外挪一档
      const gapLineAt =
        gapOrientation === "vertical"
          ? box.minX - (pitch.direction === "vertical" ? gap * 2.2 : gap)
          : bottomTrack(showPinWidth ? 2 : 1);
      const gapPair = pickPair(rowGap, gapSide);
      result.push(
        buildLinear({
          id: "rowGap",
          label: "排距",
          orientation: gapOrientation,
          side: gapSide,
          from: gapPair.from,
          to: gapPair.to,
          lineAt: gapLineAt,
          fontSize: fs,
          value: rowGap.value,
        }),
      );
    }
  }

  const callouts: RawCallout[] = [...padCallouts(footprint)];
  const hole = holeCallout(footprint);
  if (hole !== null) {
    callouts.push(hole);
  }
  callouts.forEach((callout, index) => {
    result.push({
      kind: "callout",
      id: callout.id,
      label: callout.label,
      value: callout.value,
      valueText: callout.valueText,
      text: `${callout.label} ${callout.valueText}`,
      anchor: callout.anchor,
      // 右侧自上而下排开：放在「总高」/「引脚高」尺寸线与竖排文字的更外侧
      // （有引脚高时线在 track 1，竖排字占线外约 1.65 字宽），标签不压尺寸线/不压焊盘
      textAt: {
        x: box.maxX + gap * (showPinHeight ? 2.45 : 1) + fs * 2.6,
        y: box.maxY + gap * 0.95 - index * fs * 1.75,
      },
    });
  });
  return result;
};

/** 所有尺寸标注（尺寸线 + 界线 + 文字）的包围盒；空列表返回 null */
export const dimensionsBounds = (
  dimensions: readonly FootprintDimension[],
  fontSize: number,
): Bounds | null => {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let any = false;
  const include = (x: number, y: number): void => {
    any = true;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  const fs = fontSize;
  for (const dim of dimensions) {
    if (dim.kind === "callout") {
      include(dim.anchor.x, dim.anchor.y);
      include(dim.textAt.x - fs * 0.25, dim.textAt.y + fs * 0.35);
      const textWidth = estimateTextWidth(dim.text, fs);
      include(dim.textAt.x, dim.textAt.y);
      include(dim.textAt.x + textWidth, dim.textAt.y + fs * 1.15);
      continue;
    }
    const overshoot = dimensionOvershoot(fs);
    const outward = dim.side === "top" || dim.side === "right" ? 1 : -1;
    include(dim.from.x, dim.from.y);
    include(dim.to.x, dim.to.y);
    const textWidth = estimateTextWidth(dim.text, fs);
    if (dim.orientation === "horizontal") {
      include(dim.from.x, dim.lineAt + outward * overshoot);
      include(dim.to.x, dim.lineAt + outward * overshoot);
      include(dim.textAt.x - textWidth / 2, dim.textAt.y);
      include(dim.textAt.x + textWidth / 2, dim.textAt.y + fs * 1.15);
    } else {
      include(dim.lineAt + outward * overshoot, dim.from.y);
      include(dim.lineAt + outward * overshoot, dim.to.y);
      // 竖排文字：基线在右、字身向左展开（见标注层渲染约定）
      include(dim.textAt.x - fs * 1.2, dim.textAt.y - textWidth / 2);
      include(dim.textAt.x + fs * 0.2, dim.textAt.y + textWidth / 2);
    }
  }
  return any ? { minX, minY, maxX, maxY } : null;
};

/**
 * PCB 预览"适应窗口"用的包围盒：在焊盘取景框基础上并入**全部自动尺寸标注**
 * （含隐藏项 —— 否则切换显示/隐藏会改变取景、画面跳动），保证一打开就能看全尺寸。
 */
export const footprintDimensionViewBounds = (
  footprint: NormalizedFootprint,
): Bounds => {
  const base = footprintViewBounds(footprint);
  const dimensions = footprintDimensions(footprint);
  if (dimensions.length === 0) {
    return base;
  }
  const fs = dimensionFontSize(footprint);
  const box = dimensionsBounds(dimensions, fs);
  if (box === null) {
    return base;
  }
  const pad = fs * 0.9;
  return {
    minX: Math.min(base.minX, box.minX - pad),
    minY: Math.min(base.minY, box.minY - pad),
    maxX: Math.max(base.maxX, box.maxX + pad),
    maxY: Math.max(base.maxY, box.maxY + pad),
  };
};

/* ---------- 标签拖动定位（用户 2026-12-31：像 CAD 一样把标注拖到不挡焊盘的位置） ---------- */

/** 标签拖动落点网格（mm） */
export const DIMENSION_LABEL_GRID_MM = 0.05;

/** 拖动后的文本锚点：默认 textAt + 偏移 */
export const shiftedDimensionTextAt = (
  dim: FootprintDimension,
  offset: DimensionLabelOffset | undefined,
): Point =>
  offset === undefined || (offset.dx === 0 && offset.dy === 0)
    ? { x: dim.textAt.x, y: dim.textAt.y }
    : { x: dim.textAt.x + offset.dx, y: dim.textAt.y + offset.dy };

/**
 * 标签文字的实际占位盒（世界坐标 mm，y 向上）。渲染层的命中矩形、引线终点与测试
 * 共用这一份口径 —— 渲染与命中各算一套就会出现"点不到 / 引线悬空"。
 */
export const dimensionLabelBox = (
  dim: FootprintDimension,
  fontSize: number,
  offset?: DimensionLabelOffset,
): Bounds => {
  const fs = fontSize;
  const at = shiftedDimensionTextAt(dim, offset);
  const width = estimateTextWidth(dim.text, fs);
  if (dim.kind === "linear" && dim.orientation === "vertical") {
    // rotate(-90) 竖排：沿 y 居中展开，字身向左
    return {
      minX: at.x - fs * 1.05,
      maxX: at.x + fs * 0.25,
      minY: at.y - width / 2,
      maxY: at.y + width / 2,
    };
  }
  if (dim.kind === "linear") {
    return {
      minX: at.x - width / 2,
      maxX: at.x + width / 2,
      minY: at.y - fs * 0.3,
      maxY: at.y + fs * 1.05,
    };
  }
  return {
    minX: at.x - fs * 0.15,
    maxX: at.x + width + fs * 0.15,
    minY: at.y - fs * 0.3,
    maxY: at.y + fs * 1.05,
  };
};

/** 标签被拖离原位后，引线接回被测特征的那一点（线性尺寸接尺寸线中点附近） */
export const dimensionLeaderAnchor = (dim: FootprintDimension): Point => {
  if (dim.kind === "callout") {
    return { x: dim.anchor.x, y: dim.anchor.y };
  }
  return dim.orientation === "horizontal"
    ? { x: dim.textAt.x, y: dim.lineAt }
    : { x: dim.lineAt, y: dim.textAt.y };
};

/** 点到包围盒的最近点（引线从被测点接到标签盒边缘，不插进文字里） */
export const nearestPointOnBounds = (
  box: Bounds,
  point: Point,
): Point => ({
  x: Math.min(Math.max(point.x, box.minX), box.maxX),
  y: Math.min(Math.max(point.y, box.minY), box.maxY),
});

/** 拖动偏移落到 0.05 mm 网格；贴近默认位置（半格内）直接归零，方便磁吸复位 */
export const snapDimensionLabelOffset = (offset: DimensionLabelOffset): DimensionLabelOffset => {
  const snap = (value: number): number => {
    const quantized = Math.round(value / DIMENSION_LABEL_GRID_MM) * DIMENSION_LABEL_GRID_MM;
    return Math.abs(quantized) < DIMENSION_LABEL_GRID_MM ? 0 : round3(quantized);
  };
  return { dx: snap(offset.dx), dy: snap(offset.dy) };
};
