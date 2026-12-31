import { describe, expect, it } from "vitest";
import {
  MEASURE_GRID_MM,
  measurementDeltaText,
  measurementDistanceText,
  measurementLength,
  measureSnapTargets,
  snapMeasurePoint,
} from "../src/shared/footprint-measure";
import { getDemoFootprint } from "../src/shared/demo-fixtures";

/**
 * 卡尺测量的纯函数口径：特征吸附、0.05 mm 网格兜底、距离/ΔX·ΔY 文本。
 */
describe("卡尺吸附", () => {
  const fp = getDemoFootprint("C7593")!;
  const targets = measureSnapTargets(fp);

  it("吸附目标包含焊盘中心与旋转后的角点（并去重）", () => {
    expect(targets).toContainEqual({ x: -2.7, y: 1.905 });
    // 左上角 = 中心 - 半宽（0.775）/ + 半高（0.31）
    expect(targets).toContainEqual({ x: -3.475, y: 2.215 });
    const keys = targets.map((point) => `${point.x}:${point.y}`);
    expect(new Set(keys).size).toBe(targets.length);
  });

  it("容差内的点吸到最近的特征点", () => {
    // 离左上角 (0, 0.02) —— 容差 0.05 内吸到角点
    expect(snapMeasurePoint({ x: -3.47, y: 2.2 }, targets, 0.05)).toEqual({ x: -3.475, y: 2.215 });
    // 离 1 脚中心更近
    expect(snapMeasurePoint({ x: -2.68, y: 1.89 }, targets, 0.05)).toEqual({ x: -2.7, y: 1.905 });
  });

  it("容差外落到 0.05 mm 网格", () => {
    const snapped = snapMeasurePoint({ x: 10.013, y: -4.027 }, targets, 0.2);
    expect(snapped.x).toBeCloseTo(Math.round(10.013 / MEASURE_GRID_MM) * MEASURE_GRID_MM, 9);
    expect(snapped.y).toBeCloseTo(Math.round(-4.027 / MEASURE_GRID_MM) * MEASURE_GRID_MM, 9);
    expect(snapped.x).toBeCloseTo(10, 9);
    expect(snapped.y).toBeCloseTo(-4.05, 9);
  });
});

describe("测量读数文本", () => {
  it("距离按 2 位小数 + mm 输出", () => {
    const measurement = { a: { x: 0, y: 0 }, b: { x: 3, y: 4 } };
    expect(measurementLength(measurement)).toBe(5);
    expect(measurementDistanceText(measurement)).toBe("5.00 mm");
    expect(measurementDistanceText({ a: { x: 1, y: 1 }, b: { x: 1, y: 1 } })).toBe("0.00 mm");
  });

  it("ΔX/ΔY 取绝对值（方向由连线体现）", () => {
    expect(measurementDeltaText({ a: { x: 5, y: 2 }, b: { x: 2.5, y: 0.25 } })).toBe(
      "ΔX 2.50  ΔY 1.75",
    );
    expect(measurementDeltaText({ a: { x: 0, y: 0 }, b: { x: 1.27, y: 0 } })).toBe(
      "ΔX 1.27  ΔY 0.00",
    );
  });
});
