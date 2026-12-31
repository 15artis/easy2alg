import { describe, expect, it } from "vitest";
import {
  dimensionsBounds,
  footprintDimensionViewBounds,
  footprintDimensions,
  footprintPadBounds,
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

  it("列出 总宽/总高/间距/排距/焊盘 五项，不带孔径（无孔）", () => {
    expect(dims.map((dim) => dim.id)).toEqual(["width", "height", "pitch", "rowGap", "padSize"]);
  });

  it("总宽/总高取焊盘外沿：6.95 × 4.43 mm", () => {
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
    expect(height.value).toBeCloseTo(4.43, 6);
    expect(height.orientation).toBe("vertical");
    expect(height.side).toBe("right");
    expect(height.from.y).toBeCloseTo(-2.215, 6);
    expect(height.to.y).toBeCloseTo(2.215, 6);
    expect(height.lineAt).toBeGreaterThan(footprintPadBounds(fp)!.maxX);
    expect(height.textRotation).toBe(-90);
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
