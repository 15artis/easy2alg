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
 *  - 总宽 / 总高：焊盘外沿（含旋转后的真实占位）的包围盒；
 *  - 间距：同一列/同一排焊盘的最小重复中心距 —— 两个方向都有候选时取较小者
 *    （双排封装里较小的是引脚间距，较大的是排距）；
 *  - 排距：另一个方向上重复出现的中心距（如双排封装的左右两排中心距）；
 *  - 焊盘：出现次数最多的焊盘尺寸（按旋转后的实际占位算 W×H）；
 *  - 孔径：源数据里存在的孔（独立机械孔 + 带孔焊盘）中最常见的直径。
 *
 * 坐标系约定：宽/高/间距沿 x 为 horizontal、沿 y 为 vertical；`side` 表示尺寸线
 * 画在被测特征哪一侧；文本锚点 `textAt` 在构造时就定好（y 向上），渲染与包围盒
 * 共用它，避免两边各算一套偏移导致文字压线或取景裁字。
 */

export type FootprintDimensionId =
  | "width"
  | "height"
  | "pitch"
  | "rowGap"
  | "padSize"
  | "hole";

export type DimensionOrientation = "horizontal" | "vertical";
export type DimensionSide = "top" | "bottom" | "left" | "right";

export type LinearDimension = {
  readonly kind: "linear";
  readonly id: "width" | "height" | "pitch" | "rowGap";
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
  readonly id: "padSize" | "hole";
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
  const box = footprintPadBounds(footprint);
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

/** 焊盘按旋转后的实际占位给出的视觉尺寸（旋转 90/270 时交换 W/H） */
const visualPadSize = (pad: NormalizedPad): { readonly w: number; readonly h: number } => {
  if (pad.shape === "polygon" && pad.polygon.length >= 3) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const point of pad.polygon) {
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x);
      maxY = Math.max(maxY, point.y);
    }
    return { w: maxX - minX, h: maxY - minY };
  }
  const normalized = ((Math.round(pad.rotation) % 180) + 180) % 180;
  return normalized === 90
    ? { w: pad.height, h: pad.width }
    : { w: pad.width, h: pad.height };
};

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

const representativePadSize = (
  pads: readonly NormalizedPad[],
): { readonly w: number; readonly h: number; readonly anchor: Point } | null => {
  const groups = new Map<
    string,
    { readonly w: number; readonly h: number; count: number; anchor: Point; bestScore: number }
  >();
  for (const pad of pads) {
    const { w, h } = visualPadSize(pad);
    const key = `${w.toFixed(3)}x${h.toFixed(3)}`;
    const score = pad.center.x + pad.center.y;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { w, h, count: 1, anchor: { ...pad.center }, bestScore: score });
    } else {
      existing.count += 1;
      if (score > existing.bestScore) {
        existing.bestScore = score;
        existing.anchor = { ...pad.center };
      }
    }
  }
  const best = [...groups.values()].sort((a, b) => b.count - a.count)[0];
  return best === undefined
    ? null
    : { w: round3(best.w), h: round3(best.h), anchor: best.anchor };
};

const representativeHole = (
  footprint: NormalizedFootprint,
): { readonly diameter: number; readonly anchor: Point } | null => {
  const holes: { readonly center: Point; readonly diameter: number }[] = [];
  for (const pad of footprint.pads) {
    if (pad.holeWidth > 0) {
      holes.push({ center: pad.center, diameter: Math.max(pad.holeWidth, pad.holeHeight) });
    }
  }
  for (const hole of footprint.holes) {
    holes.push({ center: hole.center, diameter: hole.diameter });
  }
  if (holes.length === 0) {
    return null;
  }
  const groups = new Map<
    string,
    { readonly diameter: number; count: number; anchor: Point; bestScore: number }
  >();
  for (const hole of holes) {
    const diameter = round3(hole.diameter);
    const key = diameter.toFixed(3);
    const score = hole.center.x + hole.center.y;
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, { diameter, count: 1, anchor: { ...hole.center }, bestScore: score });
    } else {
      existing.count += 1;
      if (score > existing.bestScore) {
        existing.bestScore = score;
        existing.anchor = { ...hole.center };
      }
    }
  }
  const best = [...groups.values()].sort((a, b) => b.count - a.count)[0];
  return best === undefined ? null : { diameter: best.diameter, anchor: best.anchor };
};

/**
 * 计算封装的自动尺寸列表（顺序即右侧面板的显示顺序）。
 * 数据不足（无焊盘）时返回空数组。
 */
export const footprintDimensions = (
  footprint: NormalizedFootprint,
): readonly FootprintDimension[] => {
  const box = footprintPadBounds(footprint);
  if (footprint.pads.length === 0 || box === null) {
    return [];
  }
  const width = box.maxX - box.minX;
  const height = box.maxY - box.minY;
  const span = Math.max(width, height, 0.5);
  const fs = Math.max(span * 0.05, 0.02);
  // 尺寸线离被测特征的距离：要容得下字符高度（上方标注放字、竖排标注以字宽贴线）
  const gap = fs * 2.4;
  const result: FootprintDimension[] = [];

  result.push(
    buildLinear({
      id: "width",
      label: "总宽",
      orientation: "horizontal",
      side: "bottom",
      from: { x: box.minX, y: box.minY },
      to: { x: box.maxX, y: box.minY },
      lineAt: box.minY - gap,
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
      lineAt: box.maxX + gap,
      fontSize: fs,
      value: height,
    }),
  );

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
      // 左侧让给竖直间距，底部让给总宽：第二条线再往外挪一档
      const gapLineAt =
        gapOrientation === "vertical"
          ? box.minX - (pitch.direction === "vertical" ? gap * 2.2 : gap)
          : box.minY - gap * 2.2;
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

  const padSize = representativePadSize(footprint.pads);
  if (padSize !== null) {
    const valueText = `${padSize.w.toFixed(2)}×${padSize.h.toFixed(2)} mm`;
    result.push({
      kind: "callout",
      id: "padSize",
      label: "焊盘",
      value: padSize.w,
      valueText,
      text: `焊盘 ${valueText}`,
      anchor: padSize.anchor,
      textAt: { x: box.maxX + gap * 0.95, y: box.maxY + gap * 0.95 },
    });
  }
  const hole = representativeHole(footprint);
  if (hole !== null) {
    const valueText = `Ø${hole.diameter.toFixed(2)} mm`;
    result.push({
      kind: "callout",
      id: "hole",
      label: "孔径",
      value: hole.diameter,
      valueText,
      text: `孔径 ${valueText}`,
      anchor: hole.anchor,
      textAt: { x: box.maxX + gap * 0.95, y: box.maxY + gap * 0.95 - fs * 1.7 },
    });
  }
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
