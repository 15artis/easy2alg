import { describe, expect, it } from "vitest";
import {
  dimensionFontSize,
  dimensionLabelBox,
  dimensionLeaderAnchor,
  dimensionsBounds,
  footprintDimensionViewBounds,
  footprintDimensions,
  footprintOutlineBounds,
  footprintPadBounds,
  nearestPointOnBounds,
  shiftedDimensionTextAt,
  snapDimensionLabelOffset,
  type CalloutDimension,
  type FootprintDimension,
  type LinearDimension,
} from "../src/shared/footprint-dimensions";
import { footprintViewBounds } from "../src/shared/preview-layers";
import { getDemoFootprint } from "../src/shared/demo-fixtures";
import type { NormalizedFootprint, NormalizedPad } from "../src/shared/schemas";

/**
 * 用户 2026-12-31：PCB 预览「自动显示全部尺寸」。
 * 这里钉住自动推导的口径（总宽/总高/间距/排距/焊盘/孔径）与取景包围盒 ——
 * 数值口径错了，画布上就会写出与封装对不上的假尺寸。
 */

const pad = (
  number: string,
  x: number,
  y: number,
  width: number,
  height: number,
  extra: Partial<NormalizedPad> = {},
): NormalizedPad => ({
  number,
  center: { x, y },
  width,
  height,
  rotation: 0,
  shape: "rectangle",
  polygon: [],
  plated: true,
  holeWidth: 0,
  holeHeight: 0,
  sourceLayerId: 1,
  ...extra,
});

const footprintOf = (
  pads: readonly NormalizedPad[],
  extra: Partial<NormalizedFootprint> = {},
): NormalizedFootprint => ({
  info: {
    lcscId: "C1",
    name: "TEST",
    manufacturer: "",
    manufacturerPartNumber: "TEST",
    sourcePackageName: "TEST",
    targetPackageName: "TEST",
    assemblyProcess: "SMT",
    description: "",
  },
  pads: [...pads],
  holes: [],
  lines: [],
  circles: [],
  sourceOrigin: { x: 0, y: 0 },
  bounds: { minX: -1, minY: -1, maxX: 1, maxY: 1 },
  model3d: null,
  sourceJson: "{}",
  ...extra,
});

const byId = (dims: readonly FootprintDimension[], id: string): FootprintDimension => {
  const found = dims.find((dim) => dim.id === id);
  expect(found, `missing dimension ${id}`).toBeDefined();
  return found!;
};

const linear = (dims: readonly FootprintDimension[], id: string): LinearDimension =>
  byId(dims, id) as LinearDimension;
const callout = (dims: readonly FootprintDimension[], id: string): CalloutDimension =>
  byId(dims, id) as CalloutDimension;

describe("PCB 自动尺寸：双排 SOIC-8（C7593）", () => {
  const fp = getDemoFootprint("C7593")!;
  const dims = footprintDimensions(fp);

  it("列出 总宽/总高/引脚高/间距/排距/焊盘 六项，不带孔径（无孔）", () => {
    expect(dims.map((dim) => dim.id)).toEqual([
      "width",
      "height",
      "pinHeight",
      "pitch",
      "rowGap",
      "padSize",
    ]);
  });

  it("总宽取焊盘外沿、总高取更高的丝印外框：6.95 × 4.90 mm", () => {
    const width = linear(dims, "width");
    expect(width.value).toBeCloseTo(6.95, 6);
    expect(width.valueText).toBe("6.95 mm");
    expect(width.text).toBe("总宽 6.95 mm");
    expect(width.orientation).toBe("horizontal");
    expect(width.side).toBe("bottom");
    expect(width.from.x).toBeCloseTo(-3.475, 6);
    expect(width.to.x).toBeCloseTo(3.475, 6);
    expect(width.lineAt).toBeLessThan(footprintPadBounds(fp)!.minY);

    const height = linear(dims, "height");
    expect(height.value).toBeCloseTo(4.9, 6);
    expect(height.orientation).toBe("vertical");
    expect(height.side).toBe("right");
    expect(height.from.y).toBeCloseTo(-2.45, 6);
    expect(height.to.y).toBeCloseTo(2.45, 6);
    expect(height.lineAt).toBeGreaterThan(footprintPadBounds(fp)!.maxX);
    expect(height.textRotation).toBe(-90);

    // 引脚之间的最大高度（旧口径）仍要显示，排在总高更外侧
    const pinHeight = linear(dims, "pinHeight");
    expect(pinHeight.value).toBeCloseTo(4.43, 6);
    expect(pinHeight.text).toBe("引脚高 4.43 mm");
    expect(pinHeight.orientation).toBe("vertical");
    expect(pinHeight.side).toBe("right");
    expect(pinHeight.from.y).toBeCloseTo(-2.215, 6);
    expect(pinHeight.to.y).toBeCloseTo(2.215, 6);
    expect(pinHeight.lineAt).toBeGreaterThan(height.lineAt);
  });

  it("间距取较小重复中心距（1.27 竖排），排距取另一方向（5.40 横排）", () => {
    const pitch = linear(dims, "pitch");
    expect(pitch.value).toBeCloseTo(1.27, 6);
    expect(pitch.text).toBe("间距 1.27 mm");
    expect(pitch.orientation).toBe("vertical");
    expect(pitch.side).toBe("left");
    // 取最靠左那一列（x=-2.7）的相邻两脚做锚点
    expect(pitch.from.x).toBeCloseTo(-2.7, 6);
    expect(pitch.to.x).toBeCloseTo(-2.7, 6);
    expect(pitch.to.y - pitch.from.y).toBeCloseTo(1.27, 6);

    const rowGap = linear(dims, "rowGap");
    expect(rowGap.value).toBeCloseTo(5.4, 6);
    expect(rowGap.text).toBe("排距 5.40 mm");
    expect(rowGap.orientation).toBe("horizontal");
    expect(rowGap.side).toBe("bottom");
    // 排在总宽之外（更靠下），两者不会叠在一起
    expect(rowGap.lineAt).toBeLessThan(linear(dims, "width").lineAt);
    expect(rowGap.from.x).toBeCloseTo(-2.7, 6);
    expect(rowGap.to.x).toBeCloseTo(2.7, 6);
    // 取最低那一排（y=-1.905）的左右两脚做水平尺寸界线
    expect(rowGap.from.y).toBeCloseTo(-1.905, 6);
    expect(rowGap.to.y).toBeCloseTo(-1.905, 6);
  });

  it("焊盘：出现最多的视觉尺寸，锚点指向右上角那只脚", () => {
    const padSize = callout(dims, "padSize");
    expect(padSize.valueText).toBe("1.55×0.62 mm");
    expect(padSize.text).toBe("焊盘 1.55×0.62 mm");
    expect(padSize.anchor.x).toBeCloseTo(2.7, 6);
    expect(padSize.anchor.y).toBeCloseTo(1.905, 6);
    // 文字在焊盘包围盒右上方之外，不会压住封装本体
    expect(padSize.textAt.x).toBeGreaterThan(footprintPadBounds(fp)!.maxX);
    expect(padSize.textAt.y).toBeGreaterThan(footprintPadBounds(fp)!.maxY);
  });
});

describe("PCB 自动尺寸：四边引脚 + 中央大焊盘的 QFN（C2040）", () => {
  const fp = getDemoFootprint("C2040")!;
  const dims = footprintDimensions(fp);

  it("旋转 90° 的脚按实际占位统一成同一种焊盘尺寸 0.75×0.20", () => {
    expect(callout(dims, "padSize").valueText).toBe("0.75×0.20 mm");
  });

  it("引脚间距 0.40 mm，排距 7.00 mm", () => {
    const pitch = linear(dims, "pitch");
    expect(pitch.value).toBeCloseTo(0.4, 6);
    expect(pitch.orientation).toBe("vertical");
    expect(linear(dims, "rowGap").value).toBeCloseTo(7.0, 6);
  });
});

describe("PCB 自动尺寸：两脚片式封装", () => {
  const fp = footprintOf([
    pad("1", -0.8, 0, 0.8, 0.9),
    pad("2", 0.8, 0, 0.8, 0.9),
  ]);
  const dims = footprintDimensions(fp);

  it("只有一条横向间距（中心距 1.60），没有排距", () => {
    const pitch = linear(dims, "pitch");
    expect(pitch.value).toBeCloseTo(1.6, 6);
    expect(pitch.orientation).toBe("horizontal");
    expect(pitch.side).toBe("top");
    expect(dims.some((dim) => dim.id === "rowGap")).toBe(false);
  });

  it("总宽/总高按焊盘外沿：2.40 × 0.90 mm", () => {
    expect(linear(dims, "width").value).toBeCloseTo(2.4, 6);
    expect(linear(dims, "height").value).toBeCloseTo(0.9, 6);
    expect(callout(dims, "padSize").valueText).toBe("0.80×0.90 mm");
  });
});

describe("PCB 自动尺寸：两向中心距不同时取较小者为间距", () => {
  it("2×2 阵列（列距 0.6、行距 2.0）", () => {
    const fp = footprintOf([
      pad("1", -1, -0.3, 0.3, 0.4),
      pad("2", 1, -0.3, 0.3, 0.4),
      pad("3", -1, 0.3, 0.3, 0.4),
      pad("4", 1, 0.3, 0.3, 0.4),
    ]);
    const dims = footprintDimensions(fp);
    const pitch = linear(dims, "pitch");
    expect(pitch.value).toBeCloseTo(0.6, 6);
    expect(pitch.orientation).toBe("vertical");
    expect(linear(dims, "rowGap").value).toBeCloseTo(2.0, 6);
    expect(linear(dims, "rowGap").orientation).toBe("horizontal");
  });
});

describe("PCB 自动尺寸：孔径", () => {
  it("带孔焊盘与独立机械孔都计入，取出现最多的直径", () => {
    const fp = footprintOf(
      [
        pad("1", -1.27, 0, 1.6, 1.6, { holeWidth: 0.9, holeHeight: 0.9, shape: "circle" }),
        pad("2", 1.27, 0, 1.6, 1.6, { holeWidth: 0.9, holeHeight: 0.9, shape: "circle" }),
      ],
      { holes: [{ center: { x: 0, y: 2.5 }, diameter: 1.6 }] },
    );
    const dims = footprintDimensions(fp);
    const hole = callout(dims, "hole");
    expect(hole.valueText).toBe("Ø0.90 mm");
    expect(hole.text).toBe("孔径 Ø0.90 mm");
    expect(hole.anchor.x).toBe(1.27);
    // 孔标注排在焊盘标注下面，不互相压字
    expect(hole.textAt.y).toBeLessThan(callout(dims, "padSize").textAt.y);
    expect(hole.textAt.x).toBeCloseTo(callout(dims, "padSize").textAt.x, 6);
  });

  it("只有独立机械孔时也给出孔径", () => {
    const fp = footprintOf([pad("1", 0, 0, 2, 2)], {
      holes: [{ center: { x: 0, y: 0 }, diameter: 1.6 }],
    });
    expect(callout(footprintDimensions(fp), "hole").valueText).toBe("Ø1.60 mm");
  });
});

describe("PCB 自动尺寸：特殊焊盘（中心/大焊盘、多种尺寸、圆盘、槽孔）", () => {
  it("QFN（C2040）补出中央散热焊盘：中心焊盘 3.20×3.20 mm，排在引脚焊盘下面一行", () => {
    const fp = getDemoFootprint("C2040")!;
    const dims = footprintDimensions(fp);
    expect(dims.map((dim) => dim.id)).toEqual([
      "width",
      "height",
      "pitch",
      "rowGap",
      "padSize",
      "centerPad",
    ]);
    const center = callout(dims, "centerPad");
    expect(center.label).toBe("中心焊盘");
    expect(center.valueText).toBe("3.20×3.20 mm");
    expect(center.text).toBe("中心焊盘 3.20×3.20 mm");
    expect(center.anchor).toEqual({ x: 0, y: 0 });
    // 标签在焊盘包围盒右外侧，与焊盘标注同列向下排开，不压字
    expect(center.textAt.x).toBeCloseTo(callout(dims, "padSize").textAt.x, 6);
    expect(center.textAt.x).toBeGreaterThan(footprintPadBounds(fp)!.maxX);
    expect(center.textAt.y).toBeLessThan(callout(dims, "padSize").textAt.y);
  });

  it("QFN（C163691）四边不同朝向的脚归成一种焊盘尺寸，中央大焊盘单独标", () => {
    const fp = getDemoFootprint("C163691")!;
    const dims = footprintDimensions(fp);
    // 左/右列与上/下排的视觉 W×H 相反，但物理尺寸相同 → 只能有一个焊盘尺寸组
    expect(callout(dims, "padSize").valueText).toBe("0.80×0.28 mm");
    expect(dims.filter((dim) => dim.kind === "callout").map((dim) => dim.id)).toEqual([
      "padSize",
      "centerPad",
    ]);
    expect(callout(dims, "centerPad").valueText).toBe("3.35×3.35 mm");
  });

  it("USB-C（C20197）的 16 个信号脚 + 4 个外壳大脚：外壳脚作为第二组焊盘尺寸", () => {
    const fp = getDemoFootprint("C20197")!;
    const dims = footprintDimensions(fp);
    expect(callout(dims, "padSize").valueText).toBe("0.30×1.15 mm");
    const large = callout(dims, "altPad1");
    expect(large.label).toBe("大焊盘");
    expect(large.valueText).toBe("1.25×1.55 mm");
    expect(large.text).toBe("大焊盘 1.25×1.55 mm");
    // 代表焊盘取右上角那只外壳脚
    expect(large.anchor).toEqual({ x: 4.55, y: 1.75 });
    // 两个机械定位孔 Ø0.65
    expect(callout(dims, "hole").valueText).toBe("Ø0.65 mm");
    // 多个标注纵向排开，互不重叠
    const callouts = dims.filter(
      (dim): dim is CalloutDimension => dim.kind === "callout",
    );
    for (let i = 1; i < callouts.length; i += 1) {
      expect(callouts[i].textAt.y).toBeLessThan(callouts[i - 1].textAt.y);
    }
  });

  it("独立的大焊盘不在引脚包围盒中部（如 SOT-89 散热片）叫大焊盘，不叫中心焊盘", () => {
    const fp = footprintOf([
      pad("1", -1, -1, 0.5, 0.5),
      pad("2", 1, -1, 0.5, 0.5),
      pad("3", 0, 1, 1.5, 1.5),
    ]);
    const dims = footprintDimensions(fp);
    const large = callout(dims, "largePad");
    expect(large.label).toBe("大焊盘");
    expect(large.valueText).toBe("1.50×1.50 mm");
    expect(dims.some((dim) => dim.id === "centerPad")).toBe(false);
  });

  it("零星单只不同尺寸的焊盘（如 1 脚略大）不刷屏成额外标注", () => {
    const fp = footprintOf([
      pad("1", -1, 0, 0.6, 0.6),
      pad("2", 1, 0, 0.55, 0.55),
      pad("3", 2, 0, 0.55, 0.55),
    ]);
    const dims = footprintDimensions(fp);
    expect(dims.filter((dim) => dim.kind === "callout").map((dim) => dim.id)).toEqual(["padSize"]);
    expect(callout(dims, "padSize").valueText).toBe("0.55×0.55 mm");
  });

  it("正圆焊盘写 Ød，方形/矩形照常写 W×H", () => {
    const circular = footprintOf([
      pad("1", -1, 0, 1.5, 1.5, { shape: "circle" }),
      pad("2", 1, 0, 1.5, 1.5, { shape: "circle" }),
    ]);
    expect(callout(footprintDimensions(circular), "padSize").valueText).toBe("Ø1.50 mm");
    expect(callout(footprintDimensions(circular), "padSize").text).toBe("焊盘 Ø1.50 mm");

    const square = footprintOf([pad("1", 0, 0, 1.5, 1.5)]);
    expect(callout(footprintDimensions(square), "padSize").valueText).toBe("1.50×1.50 mm");
  });

  it("槽孔（椭圆孔）按 W×H 写，圆孔仍写 Ød", () => {
    const slotted = footprintOf([
      pad("1", 0, 0, 2.4, 1.4, { holeWidth: 1.2, holeHeight: 0.6 }),
    ]);
    const hole = callout(footprintDimensions(slotted), "hole");
    expect(hole.valueText).toBe("1.20×0.60 mm");
    expect(hole.text).toBe("孔径 1.20×0.60 mm");
  });

  it("多边形焊盘按外框给尺寸", () => {
    const fp = footprintOf([
      pad("1", 0, 0, 1, 1, {
        shape: "polygon",
        polygon: [
          { x: -1, y: -0.5 },
          { x: 1, y: -0.5 },
          { x: 0, y: 1 },
        ],
      }),
    ]);
    expect(callout(footprintDimensions(fp), "padSize").valueText).toBe("2.00×1.50 mm");
  });
});

describe("尺寸标签拖动几何（用户 2026-12-31）", () => {
  const fp = getDemoFootprint("C7593")!;
  const dims = footprintDimensions(fp);
  const fs = dimensionFontSize(fp);

  it("拖动偏移纯平移标签盒与文本锚点；未偏移时为默认位置", () => {
    const width = linear(dims, "width");
    const base = dimensionLabelBox(width, fs);
    const shifted = dimensionLabelBox(width, fs, { dx: 1.5, dy: -2.25 });
    expect(shifted.minX).toBeCloseTo(base.minX + 1.5, 6);
    expect(shifted.maxX).toBeCloseTo(base.maxX + 1.5, 6);
    expect(shifted.minY).toBeCloseTo(base.minY - 2.25, 6);
    expect(shifted.maxY).toBeCloseTo(base.maxY - 2.25, 6);
    expect(shiftedDimensionTextAt(width, { dx: 1.5, dy: -2.25 })).toEqual({
      x: width.textAt.x + 1.5,
      y: width.textAt.y - 2.25,
    });
    expect(shiftedDimensionTextAt(width, undefined)).toEqual(width.textAt);

    const padSize = callout(dims, "padSize");
    const padBox = dimensionLabelBox(padSize, fs, { dx: 0.5, dy: 0.75 });
    const padBase = dimensionLabelBox(padSize, fs);
    expect(padBox.minX).toBeCloseTo(padBase.minX + 0.5, 6);
    expect(padBox.maxY).toBeCloseTo(padBase.maxY + 0.75, 6);
  });

  it("竖排尺寸标签（总高）的盒子沿 y 居中、字身向左，与渲染一致", () => {
    const height = linear(dims, "height");
    const box = dimensionLabelBox(height, fs);
    expect(box.minX).toBeCloseTo(height.textAt.x - fs * 1.05, 6);
    expect(box.maxX).toBeCloseTo(height.textAt.x + fs * 0.25, 6);
    expect((box.minY + box.maxY) / 2).toBeCloseTo(height.textAt.y, 6);
  });

  it("引线锚点：线性尺寸接尺寸线、标注接被测点", () => {
    const width = linear(dims, "width");
    expect(dimensionLeaderAnchor(width)).toEqual({ x: width.textAt.x, y: width.lineAt });
    const height = linear(dims, "height");
    expect(dimensionLeaderAnchor(height)).toEqual({ x: height.lineAt, y: height.textAt.y });
    const padSize = callout(dims, "padSize");
    expect(dimensionLeaderAnchor(padSize)).toEqual(padSize.anchor);
  });

  it("点到标签盒最近点 + 拖动偏移落在 0.05 mm 网格", () => {
    const box = { minX: 0, maxX: 10, minY: 0, maxY: 10 };
    expect(nearestPointOnBounds(box, { x: -5, y: 5 })).toEqual({ x: 0, y: 5 });
    expect(nearestPointOnBounds(box, { x: 20, y: -4 })).toEqual({ x: 10, y: 0 });
    expect(nearestPointOnBounds(box, { x: 3, y: 4 })).toEqual({ x: 3, y: 4 });

    expect(snapDimensionLabelOffset({ dx: 0.02, dy: -0.02 })).toEqual({ dx: 0, dy: 0 });
    expect(snapDimensionLabelOffset({ dx: 0.13, dy: -0.24 })).toEqual({ dx: 0.15, dy: -0.25 });
    expect(snapDimensionLabelOffset({ dx: 1.5, dy: 2 })).toEqual({ dx: 1.5, dy: 2 });
  });
});

describe("PCB 自动尺寸：总宽/总高取最大外形（焊盘 ∪ 顶层丝印）", () => {
  const silkscreenRect = (
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): NormalizedFootprint["lines"] => {
    const corners = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];
    return corners.map((start, index) => ({
      start,
      end: corners[(index + 1) % corners.length],
      width: 0.15,
      layer: "silkscreen" as const,
    }));
  };

  it("BGA 类封装：丝印外框大于焊盘阵列时，总宽/总高按丝印外框标注", () => {
    const fp = footprintOf([pad("1", -0.5, 0, 0.6, 0.6), pad("2", 0.5, 0, 0.6, 0.6)], {
      lines: silkscreenRect(-2, -1.5, 2, 1.5),
      // 实心丝印圆（1 脚角标，width ≈ 2r）故意露在外框外，不能把总宽拉成它的外沿
      circles: [{ center: { x: 5, y: 0 }, radius: 0.2, width: 0.4, layer: "silkscreen" }],
    });
    const dims = footprintDimensions(fp);
    const width = linear(dims, "width");
    expect(width.value).toBeCloseTo(4, 6);
    expect(width.from.x).toBeCloseTo(-2, 6);
    expect(width.to.x).toBeCloseTo(2, 6);
    expect(width.lineAt).toBeLessThan(-1.5);
    const height = linear(dims, "height");
    expect(height.value).toBeCloseTo(3, 6);
    expect(height.from.y).toBeCloseTo(-1.5, 6);
    expect(height.to.y).toBeCloseTo(1.5, 6);
    expect(height.lineAt).toBeGreaterThan(2);
    // 标注文字排在丝印外框之外
    expect(callout(dims, "padSize").textAt.x).toBeGreaterThan(2);
    expect(footprintOutlineBounds(fp)).toEqual({ minX: -2, minY: -1.5, maxX: 2, maxY: 1.5 });

    // 引脚之间的最大尺寸（只按焊盘外沿 1.6 × 0.6）也要单独显示
    const pinWidth = linear(dims, "pinWidth");
    expect(pinWidth.label).toBe("引脚宽");
    expect(pinWidth.value).toBeCloseTo(1.6, 6);
    expect(pinWidth.from.x).toBeCloseTo(-0.8, 6);
    expect(pinWidth.to.x).toBeCloseTo(0.8, 6);
    expect(pinWidth.lineAt).toBeLessThan(width.lineAt);
    const pinHeightDim = linear(dims, "pinHeight");
    expect(pinHeightDim.value).toBeCloseTo(0.6, 6);
    expect(pinHeightDim.lineAt).toBeGreaterThan(height.lineAt);
    // 右侧标注要让开两条竖直尺寸线
    expect(callout(dims, "padSize").textAt.x).toBeGreaterThan(pinHeightDim.lineAt);
  });

  it("丝印在焊盘内侧时仍按焊盘外沿标注（不被丝印缩小）", () => {
    const fp = footprintOf([pad("1", -1, 0, 1, 1), pad("2", 1, 0, 1, 1)], {
      lines: silkscreenRect(-0.5, -0.5, 0.5, 0.5),
    });
    expect(linear(footprintDimensions(fp), "width").value).toBeCloseTo(3, 6);
    expect(footprintOutlineBounds(fp)).toEqual({ minX: -1.5, minY: -0.5, maxX: 1.5, maxY: 0.5 });
    // 最大外形与引脚范围完全重合 → 不重复给出引脚宽/引脚高
    expect(footprintDimensions(fp).some((dim) => dim.id === "pinWidth")).toBe(false);
    expect(footprintDimensions(fp).some((dim) => dim.id === "pinHeight")).toBe(false);
  });
});

describe("PCB 自动尺寸：取景包围盒与空数据", () => {
  it("适应窗口包含全部尺寸标注（总宽在下、焊盘文字在右），且与隐藏无关", () => {
    const fp = getDemoFootprint("C7593")!;
    const base = footprintViewBounds(fp);
    const extended = footprintDimensionViewBounds(fp);
    expect(extended.minY).toBeLessThan(base.minY);
    expect(extended.maxX).toBeGreaterThan(base.maxX);
    expect(extended.minX).toBeLessThanOrEqual(base.minX);
    expect(extended.maxY).toBeGreaterThanOrEqual(base.maxY);
    // 取景只看几何，不受显示/隐藏状态影响（调用方无需传隐藏集）
    expect(footprintDimensionViewBounds(fp)).toEqual(extended);
  });

  it("尺寸几何包围盒是全部标注点的并集", () => {
    const dims = footprintDimensions(getDemoFootprint("C7593")!);
    const box = dimensionsBounds(dims, 0.3)!;
    for (const dim of dims) {
      if (dim.kind === "linear") {
        expect(box.minX).toBeLessThanOrEqual(Math.min(dim.from.x, dim.to.x));
        expect(box.maxX).toBeGreaterThanOrEqual(Math.max(dim.from.x, dim.to.x));
      } else {
        expect(box.maxX).toBeGreaterThan(dim.textAt.x);
        expect(box.minX).toBeLessThanOrEqual(dim.anchor.x);
      }
    }
  });

  it("没有焊盘时不给尺寸，取景退回原包围盒", () => {
    const fp = footprintOf([], { bounds: { minX: -1, minY: -2, maxX: 3, maxY: 4 } });
    expect(footprintDimensions(fp)).toEqual([]);
    expect(footprintDimensionViewBounds(fp)).toEqual({ minX: -1, minY: -2, maxX: 3, maxY: 4 });
  });
});
