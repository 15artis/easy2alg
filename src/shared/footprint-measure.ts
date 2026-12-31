import type { NormalizedFootprint, Point } from "./schemas";
import { padCorners } from "./footprint-dimensions";

/**
 * 卡尺式手动测量（用户 2026-12-31 要求，交互参考嘉立创 EDA 卡尺）：
 * 在 PCB 预览里拖一条测量线，两端可拖动，实时显示距离。
 *
 * 这里只放纯函数：吸附目标、吸附规则、距离与 ΔX/ΔY 文本。
 * 交互态（草稿、选中、拖动）在 FootprintAnnotations 组件里。
 */

export type CaliperMeasurement = {
  readonly id: string;
  /** 起点（世界坐标 mm，y 向上） */
  readonly a: Point;
  /** 终点（世界坐标 mm，y 向上） */
  readonly b: Point;
  /**
   * 读数标签相对默认位置（测量线中点法向偏移处）的拖动位移，单位 mm。
   * 用户 2026-12-31：像 CAD 一样把标签拖到不挡焊盘的地方；缺省 = 默认位置。
   */
  readonly labelOffset?: Point;
};

/** 没吸到任何特征时，自由端点落在这层网格上（mm）—— 避免 0.001 级的小数噪声 */
export const MEASURE_GRID_MM = 0.05;

/**
 * 卡尺可吸附的特征点：焊盘中心、焊盘角点、孔心（以及封装原点）。
 *
 * 测量封装时最常量的是"焊盘中心到焊盘中心"（间距）与"外沿到外沿"（总宽/总高），
 * 焊盘中心 + 旋转后角点正好覆盖这两种，不用人工对准。
 */
export const measureSnapTargets = (footprint: NormalizedFootprint): readonly Point[] => {
  const targets: Point[] = [{ x: 0, y: 0 }];
  for (const pad of footprint.pads) {
    targets.push({ x: pad.center.x, y: pad.center.y });
    for (const corner of padCorners(pad)) {
      targets.push({ x: corner.x, y: corner.y });
    }
  }
  for (const hole of footprint.holes) {
    targets.push({ x: hole.center.x, y: hole.center.y });
  }
  const seen = new Set<string>();
  return targets.filter((point) => {
    const key = `${point.x.toFixed(3)}:${point.y.toFixed(3)}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

/**
 * 吸附：tol 半径内最近的特征点优先；都没有就落到 0.05 mm 网格上。
 * tolerance 由调用方按屏幕像素换算（缩放后手感一致）。
 */
export const snapMeasurePoint = (
  point: Point,
  targets: readonly Point[],
  tolerance: number,
): Point => {
  let best: Point | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    const distance = Math.hypot(target.x - point.x, target.y - point.y);
    if (distance <= tolerance && distance < bestDistance) {
      bestDistance = distance;
      best = target;
    }
  }
  if (best !== null) {
    return { x: best.x, y: best.y };
  }
  return {
    x: Math.round(point.x / MEASURE_GRID_MM) * MEASURE_GRID_MM,
    y: Math.round(point.y / MEASURE_GRID_MM) * MEASURE_GRID_MM,
  };
};

export const measurementLength = (measurement: { readonly a: Point; readonly b: Point }): number =>
  Math.hypot(measurement.b.x - measurement.a.x, measurement.b.y - measurement.a.y);

/** 主读数：如 "2.54 mm"（2 位小数与自动尺寸标注一致） */
export const measurementDistanceText = (measurement: {
  readonly a: Point;
  readonly b: Point;
}): string => `${measurementLength(measurement).toFixed(2)} mm`;

/** 副读数：如 "ΔX 2.54  ΔY 0.00"（取绝对值，方向由画面上的连线体现） */
export const measurementDeltaText = (measurement: {
  readonly a: Point;
  readonly b: Point;
}): string =>
  `ΔX ${Math.abs(measurement.b.x - measurement.a.x).toFixed(2)}  ΔY ${Math.abs(measurement.b.y - measurement.a.y).toFixed(2)}`;
