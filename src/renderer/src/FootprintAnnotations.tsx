import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { Eye, EyeOff, RotateCcw, Ruler, Trash2 } from "lucide-react";
import type { NormalizedFootprint, Point } from "../../shared/schemas";
import {
  dimensionFontSize,
  dimensionLabelBox,
  dimensionLeaderAnchor,
  dimensionOvershoot,
  estimateTextWidth,
  nearestPointOnBounds,
  shiftedDimensionTextAt,
  snapDimensionLabelOffset,
  type CalloutDimension,
  type DimensionLabelOffset,
  type DimensionLabelOffsets,
  type FootprintDimension,
  type FootprintDimensionId,
  type LinearDimension,
} from "../../shared/footprint-dimensions";
import {
  measurementDeltaText,
  measurementDistanceText,
  measurementLength,
  measureSnapTargets,
  snapMeasurePoint,
  type CaliperMeasurement,
} from "../../shared/footprint-measure";

/**
 * PCB 封装预览上的**标注层**：自动尺寸标注 + 卡尺式手动测量。
 *
 * 画在 PanZoom 的同一套世界坐标里（mm）：外层 `<g transform="scale(1 -1)">`
 * 把封装坐标（y 向上）翻成屏幕方向，文字再用反向的 `scale(1 -1)` 折回正立 ——
 * 与 FootprintPreview 里焊盘编号一个套路。尺寸线描边用 `non-scaling-stroke`
 * 保持屏幕像素恒定；卡尺的端点手柄/标签字号按 `1/scale` 换算，缩放时不跟着变粗变大。
 *
 * 交互分流：
 *  - 卡尺激活时盖一张透明 `data-draggable` 捕获层 —— PanZoom 看见它会跳过平移，
 *    左键按下拖 = 拉测量线；只是点一下（位移小于阈值）= 进入"点两下"模式
 *    （先定起点，移动鼠标实时读数，再点一下定终点）。中键仍可平移画布。
 *  - 已落下的测量线：两端圆点始终可拖（`data-draggable` 自己吃指针），
 *    拖线/点标签选中，Delete 删除选中项，标签旁的 × 直接删除。
 */

const DIM_COLOR = "#2563c9";
const DIM_HALO = "#f8fafc";
/** 所有卡尺测量线本身统一用一种颜色（选中时略深）—— 区分靠端点圆点与读数标签配色 */
export const CALIPER_LINE_COLOR = "#d6336c";
export const CALIPER_LINE_SELECTED_COLOR = "#9c2250";
/**
 * 端点圆点 + 读数标签的配色（用户 2026-12-31：每根测量线的两端圆点与标签
 * 用各自不同的颜色，线本身保持同色）。按测量顺序循环取色；选中时用同色系深色。
 */
export const CALIPER_PALETTE: readonly {
  readonly base: string;
  readonly selected: string;
}[] = [
  { base: "#d6336c", selected: "#9c2250" }, // 玫红（第一条，沿用原色）
  { base: "#0f8a7e", selected: "#0a5f57" }, // 青绿
  { base: "#7c3aed", selected: "#5524b8" }, // 紫
  { base: "#d9730d", selected: "#9a4f05" }, // 橙
  { base: "#0e93b8", selected: "#086982" }, // 湖蓝
  { base: "#5f9e16", selected: "#41700c" }, // 草绿
  { base: "#b23ac0", selected: "#7d2288" }, // 品红紫
  { base: "#b7432c", selected: "#832c1c" }, // 砖红
];

const caliperColors = (index: number): { readonly base: string; readonly selected: string } =>
  CALIPER_PALETTE[((index % CALIPER_PALETTE.length) + CALIPER_PALETTE.length) % CALIPER_PALETTE.length];

const FONT_SIZE_PX = 12;
const SUB_FONT_SIZE_PX = 9.5;
const HANDLE_PX = 5;
const HANDLE_HIT_PX = 9;
const MIN_DRAW_PX = 4;
const SNAP_PX = 12;

type AnnotationView = {
  readonly tx: number;
  readonly ty: number;
  readonly width: number;
  readonly height: number;
  readonly scale: number;
};

type Draft = {
  readonly anchor: Point;
  readonly current: Point;
  /** drawing = 指针按住拖动中；anchored = 单击定起点，等第二次单击定终点 */
  readonly phase: "drawing" | "anchored";
};

/** 模块级序号：测量线跨越组件重挂载（切 tab / 切器件）仍不撞 id */
let measurementSeq = 0;
const nextMeasurementId = (): string => `m${Date.now().toString(36)}-${(measurementSeq += 1)}`;

/**
 * 屏幕坐标 → 标注世界坐标（y 向上，mm）。
 * 与 SymbolPreview.worldPoint 同口径：用元素自己的 getScreenCTM()（含祖先
 * translate+scale 与翻转），手算逆矩阵 —— jsdom 没有 DOMPoint。
 */
const worldPoint = (event: ReactPointerEvent<SVGElement>): Point | null => {
  const element = event.currentTarget as SVGGraphicsElement;
  const matrix = element.getScreenCTM?.();
  if (matrix == null) {
    return null;
  }
  let inverse: {
    readonly a: number;
    readonly b: number;
    readonly c: number;
    readonly d: number;
    readonly e: number;
    readonly f: number;
  };
  try {
    inverse = matrix.inverse();
  } catch {
    return null;
  }
  return {
    x: inverse.a * event.clientX + inverse.c * event.clientY + inverse.e,
    y: inverse.b * event.clientX + inverse.d * event.clientY + inverse.f,
  };
};

/** 在翻转过的世界组里画出正立文字：translate → 抵消外层的 scale(1 -1) → 旋转 */
const UprightText = ({
  x,
  y,
  fontSize,
  rotation = 0,
  anchor = "start",
  fill,
  halo,
  fontWeight,
  testId,
  children,
}: {
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
  readonly rotation?: number;
  readonly anchor?: "start" | "middle" | "end";
  readonly fill: string;
  /** 文字描边底色（paint-order: stroke），压在尺寸线上的文字仍清晰 */
  readonly halo?: string;
  readonly fontWeight?: number;
  readonly testId?: string;
  readonly children: ReactNode;
}): ReactElement => (
  <text
    x={0}
    y={0}
    transform={`translate(${x} ${y}) scale(1 -1)${rotation === 0 ? "" : ` rotate(${rotation})`}`}
    textAnchor={anchor}
    fontSize={fontSize}
    fontWeight={fontWeight}
    fill={fill}
    stroke={halo ?? "none"}
    strokeWidth={halo === undefined ? undefined : fontSize * 0.2}
    strokeLinejoin="round"
    paintOrder="stroke"
    pointerEvents="none"
    data-testid={testId}
  >
    {children}
  </text>
);

/** 标签拖动的公共属性：命中矩形的透明底板 + 指针事件（只有可交互时才挂） */
type LabelDragProps = {
  readonly interactive: boolean;
  readonly onLabelDown?: (event: ReactPointerEvent<SVGGElement>) => void;
  readonly onLabelMove?: (event: ReactPointerEvent<SVGGElement>) => void;
  readonly onLabelUp?: (event: ReactPointerEvent<SVGGElement>) => void;
  readonly onLabelDoubleClick?: () => void;
};

const LabelDragGroup = ({
  id,
  fs,
  box,
  interactive,
  onLabelDown,
  onLabelMove,
  onLabelUp,
  onLabelDoubleClick,
  children,
}: LabelDragProps & {
  readonly id: FootprintDimensionId;
  readonly fs: number;
  readonly box: { readonly minX: number; readonly minY: number; readonly maxX: number; readonly maxY: number };
  readonly children: ReactNode;
}): ReactElement => {
  const pad = fs * 0.18;
  return (
    <g
      className="dim-label"
      data-draggable={interactive ? "true" : undefined}
      data-testid={`dim-label-${id}`}
      style={interactive ? { cursor: "move" } : undefined}
      onPointerDown={interactive ? onLabelDown : undefined}
      onPointerMove={interactive ? onLabelMove : undefined}
      onPointerUp={interactive ? onLabelUp : undefined}
      onPointerCancel={interactive ? onLabelUp : undefined}
      onDoubleClick={interactive ? onLabelDoubleClick : undefined}
    >
      {interactive ? (
        <rect
          x={box.minX - pad}
          y={box.minY - pad}
          width={box.maxX - box.minX + pad * 2}
          height={box.maxY - box.minY + pad * 2}
          rx={fs * 0.15}
          fill="transparent"
          pointerEvents="all"
          data-testid={`dim-label-hit-${id}`}
        />
      ) : null}
      {children}
    </g>
  );
};

const LinearDimView = ({
  dim,
  fontSize,
  offset,
  interactive,
  onLabelDown,
  onLabelMove,
  onLabelUp,
  onLabelDoubleClick,
}: {
  readonly dim: LinearDimension;
  readonly fontSize: number;
  readonly offset?: DimensionLabelOffset;
} & LabelDragProps): ReactElement => {
  const fs = fontSize;
  const overshoot = dimensionOvershoot(fs);
  const outward = dim.side === "top" || dim.side === "right" ? 1 : -1;
  const horizontal = dim.orientation === "horizontal";
  const strokeWidth = 1.15;

  // 尺寸线两端：外侧开放箭头（尖端点在被测特征对应的界线上）
  const span = horizontal ? dim.to.x - dim.from.x : dim.to.y - dim.from.y;
  const head = Math.min(fs * 0.55, Math.max(span * 0.4, fs * 0.12));
  const half = head * 0.42;
  const t = dim.lineAt;
  const arrowPath = horizontal
    ? `M ${dim.from.x + head} ${t + half} L ${dim.from.x} ${t} L ${dim.from.x + head} ${t - half} ` +
      `M ${dim.to.x - head} ${t + half} L ${dim.to.x} ${t} L ${dim.to.x - head} ${t - half}`
    : `M ${t - half} ${dim.from.y + head} L ${t} ${dim.from.y} L ${t + half} ${dim.from.y + head} ` +
      `M ${t - half} ${dim.to.y - head} L ${t} ${dim.to.y} L ${t + half} ${dim.to.y - head}`;

  const textAt = shiftedDimensionTextAt(dim, offset);
  const box = dimensionLabelBox(dim, fs, offset);
  const moved = offset !== undefined && (offset.dx !== 0 || offset.dy !== 0);
  const leaderFrom = dimensionLeaderAnchor(dim);
  const leaderTo = nearestPointOnBounds(box, leaderFrom);

  return (
    <g data-testid={`dim-mark-${dim.id}`} data-dim={dim.id}>
      <line
        x1={dim.from.x}
        y1={dim.from.y}
        x2={horizontal ? dim.from.x : t + outward * overshoot}
        y2={horizontal ? t + outward * overshoot : dim.from.y}
        stroke={DIM_COLOR}
        strokeWidth={strokeWidth}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
      />
      <line
        x1={dim.to.x}
        y1={dim.to.y}
        x2={horizontal ? dim.to.x : t + outward * overshoot}
        y2={horizontal ? t + outward * overshoot : dim.to.y}
        stroke={DIM_COLOR}
        strokeWidth={strokeWidth}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
      />
      <line
        x1={horizontal ? dim.from.x : t}
        y1={horizontal ? t : dim.from.y}
        x2={horizontal ? dim.to.x : t}
        y2={horizontal ? t : dim.to.y}
        stroke={DIM_COLOR}
        strokeWidth={strokeWidth}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
      />
      <path
        d={arrowPath}
        fill="none"
        stroke={DIM_COLOR}
        strokeWidth={strokeWidth}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
      />
      {/* 标签拖离原位时，用引线接回原尺寸线位置（CAD DIMTMOVE 的做法） */}
      {moved ? (
        <g data-testid={`dim-leader-${dim.id}`} pointerEvents="none">
          <line
            x1={leaderFrom.x}
            y1={leaderFrom.y}
            x2={leaderTo.x}
            y2={leaderTo.y}
            stroke={DIM_COLOR}
            strokeWidth={1}
            strokeDasharray="4 3"
            vectorEffect="non-scaling-stroke"
          />
          <circle cx={leaderFrom.x} cy={leaderFrom.y} r={fs * 0.12} fill={DIM_COLOR} />
        </g>
      ) : null}
      <LabelDragGroup
        id={dim.id}
        fs={fs}
        box={box}
        interactive={interactive}
        onLabelDown={onLabelDown}
        onLabelMove={onLabelMove}
        onLabelUp={onLabelUp}
        onLabelDoubleClick={onLabelDoubleClick}
      >
        <UprightText
          x={textAt.x}
          y={textAt.y}
          fontSize={fs}
          rotation={dim.textRotation}
          anchor={dim.textAnchor}
          fill={DIM_COLOR}
          halo={DIM_HALO}
          fontWeight={650}
          testId={`dim-text-${dim.id}`}
        >
          {dim.text}
        </UprightText>
      </LabelDragGroup>
    </g>
  );
};

const CalloutView = ({
  dim,
  fontSize,
  offset,
  interactive,
  onLabelDown,
  onLabelMove,
  onLabelUp,
  onLabelDoubleClick,
}: {
  readonly dim: CalloutDimension;
  readonly fontSize: number;
  readonly offset?: DimensionLabelOffset;
} & LabelDragProps): ReactElement => {
  const fs = fontSize;
  const textAt = shiftedDimensionTextAt(dim, offset);
  const box = dimensionLabelBox(dim, fs, offset);
  // 引线从被测点（焊盘/孔中心）接到标签盒边缘：拖动标签时引线自动跟随，不会插进文字
  const end = nearestPointOnBounds(box, dim.anchor);
  return (
    <g data-testid={`dim-mark-${dim.id}`} data-dim={dim.id}>
      <line
        x1={dim.anchor.x}
        y1={dim.anchor.y}
        x2={end.x}
        y2={end.y}
        stroke={DIM_COLOR}
        strokeWidth={1.1}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
      />
      <circle
        cx={dim.anchor.x}
        cy={dim.anchor.y}
        r={fs * 0.15}
        fill={DIM_COLOR}
        pointerEvents="none"
      />
      <LabelDragGroup
        id={dim.id}
        fs={fs}
        box={box}
        interactive={interactive}
        onLabelDown={onLabelDown}
        onLabelMove={onLabelMove}
        onLabelUp={onLabelUp}
        onLabelDoubleClick={onLabelDoubleClick}
      >
        <UprightText
          x={textAt.x}
          y={textAt.y}
          fontSize={fs}
          anchor="start"
          fill={DIM_COLOR}
          halo={DIM_HALO}
          fontWeight={650}
          testId={`dim-text-${dim.id}`}
        >
          {dim.text}
        </UprightText>
      </LabelDragGroup>
    </g>
  );
};

type CaliperShapeProps = {
  readonly id: string | null;
  readonly a: Point;
  readonly b: Point;
  readonly scale: number;
  /** 第几条测量（决定配色）；草稿传"即将追加的下标" */
  readonly colorIndex?: number;
  /** 读数标签相对默认位置的拖动位移（mm） */
  readonly labelOffset?: Point;
  readonly selected?: boolean;
  readonly interactive?: boolean;
  readonly onSelectDown?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onPillDown?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onPillMove?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onPillUp?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onPillDoubleClick?: () => void;
  readonly onHandleDown?: (event: ReactPointerEvent<SVGElement>, end: "a" | "b") => void;
  readonly onHandleMove?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onHandleUp?: (event: ReactPointerEvent<SVGElement>) => void;
  readonly onDelete?: () => void;
};

/**
 * 一条卡尺测量线（或拖动中的草稿）：
 * 主线 + 两端垂直端帽 + 端点圆形手柄 + 法向偏移的中线标签（主读数 mm / 副读数 ΔX·ΔY）
 * + 标签右侧的删除钮。所有屏幕尺寸都除以当前 scale，保持恒定观感。
 */
const CaliperShape = ({
  id,
  a,
  b,
  scale,
  colorIndex = 0,
  labelOffset,
  selected = false,
  interactive = false,
  onSelectDown,
  onPillDown,
  onPillMove,
  onPillUp,
  onPillDoubleClick,
  onHandleDown,
  onHandleMove,
  onHandleUp,
  onDelete,
}: CaliperShapeProps): ReactElement => {
  const px = (value: number): number => value / scale;
  const palette = caliperColors(colorIndex);
  // 线本身统一色；端点圆点、读数标签、删除钮用这条测量自己的颜色
  const lineColor = selected ? CALIPER_LINE_SELECTED_COLOR : CALIPER_LINE_COLOR;
  const color = selected ? palette.selected : palette.base;
  const length = measurementLength({ a, b });
  const ux = length > 1e-6 ? (b.x - a.x) / length : 1;
  const uy = length > 1e-6 ? (b.y - a.y) / length : 0;
  // 法线：永远让标签落在测量线的上侧（y 更大的一侧），不会与线重叠
  let nx = -uy;
  let ny = ux;
  if (ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const defaultLabel = { x: mid.x + nx * px(24), y: mid.y + ny * px(24) };
  // 读数标签默认贴在中线法向；被拖动后叠加自定义位移（CAD 式拖动标签避让焊盘）
  const label = {
    x: defaultLabel.x + (labelOffset?.x ?? 0),
    y: defaultLabel.y + (labelOffset?.y ?? 0),
  };

  const mainText = measurementDistanceText({ a, b });
  const subText = measurementDeltaText({ a, b });
  const fsMain = px(FONT_SIZE_PX);
  const fsSub = px(SUB_FONT_SIZE_PX);
  const padX = px(7);
  const padY = px(4);
  const pillW = Math.max(estimateTextWidth(mainText, fsMain), estimateTextWidth(subText, fsSub)) + padX * 2;
  // 两行按字高排：上下 padding + 主读数 + 行间 + 副读数（基线落在各行字身底部）
  const mainCap = fsMain * 0.8;
  const subCap = fsSub * 0.8;
  const pillH = padY * 2 + mainCap + px(3) + subCap;
  const mainBaseline = label.y + pillH / 2 - padY - mainCap;
  const subBaseline = label.y - pillH / 2 + padY;

  const tickHalf = px(6);
  const tickA1 = { x: a.x - nx * tickHalf, y: a.y - ny * tickHalf };
  const tickA2 = { x: a.x + nx * tickHalf, y: a.y + ny * tickHalf };
  const tickB1 = { x: b.x - nx * tickHalf, y: b.y - ny * tickHalf };
  const tickB2 = { x: b.x + nx * tickHalf, y: b.y + ny * tickHalf };

  const testIdPrefix = id === null ? "caliper-draft" : `caliper-${id}`;
  const selectable = interactive && onSelectDown !== undefined;
  const deleteCenter = { x: label.x + pillW / 2 + px(10), y: label.y };
  const deleteR = px(7);

  return (
    <g data-testid={testIdPrefix} pointerEvents={interactive ? undefined : "none"}>
      {/* 细线命中区：方便点中测量线选中（描边透明但可接收事件） */}
      {selectable ? (
        <line
          x1={a.x}
          y1={a.y}
          x2={b.x}
          y2={b.y}
          stroke="transparent"
          strokeWidth={12}
          vectorEffect="non-scaling-stroke"
          pointerEvents="stroke"
          style={{ cursor: "pointer" }}
          data-draggable="true"
          onPointerDown={onSelectDown}
          data-testid={`${testIdPrefix}-hit`}
        />
      ) : null}
      {/* 两端垂直端帽（卡尺刻线观感）；长度为 0 时略去避免方向奇异 */}
      {length > 1e-6 ? (
        <path
          d={`M ${tickA1.x} ${tickA1.y} L ${tickA2.x} ${tickA2.y} M ${tickB1.x} ${tickB1.y} L ${tickB2.x} ${tickB2.y}`}
          fill="none"
          stroke={lineColor}
          strokeWidth={1.6}
          vectorEffect="non-scaling-stroke"
          pointerEvents="none"
        />
      ) : null}
      <line
        x1={a.x}
        y1={a.y}
        x2={b.x}
        y2={b.y}
        stroke={lineColor}
        strokeWidth={selected ? 2 : 1.6}
        vectorEffect="non-scaling-stroke"
        pointerEvents="none"
        data-testid={`${testIdPrefix}-line`}
      />
      {/* 标签底板 + 两行读数 */}
      <rect
        x={label.x - pillW / 2}
        y={label.y - pillH / 2}
        width={pillW}
        height={pillH}
        rx={px(4)}
        fill="#ffffff"
        fillOpacity={0.95}
        stroke={color}
        strokeWidth={selected ? 1.4 : 1}
        vectorEffect="non-scaling-stroke"
        data-draggable={selectable ? "true" : undefined}
        onPointerDown={selectable ? (onPillDown ?? onSelectDown) : undefined}
        onPointerMove={selectable ? onPillMove : undefined}
        onPointerUp={selectable ? onPillUp : undefined}
        onPointerCancel={selectable ? onPillUp : undefined}
        onDoubleClick={selectable ? onPillDoubleClick : undefined}
        style={selectable ? { cursor: "move" } : undefined}
        data-testid={`${testIdPrefix}-pill`}
      />
      <UprightText
        x={label.x}
        y={mainBaseline}
        fontSize={fsMain}
        anchor="middle"
        fill={color}
        fontWeight={700}
        testId={`${testIdPrefix}-distance`}
      >
        {mainText}
      </UprightText>
      <UprightText
        x={label.x}
        y={subBaseline}
        fontSize={fsSub}
        anchor="middle"
        fill={color}
        fontWeight={600}
        testId={`${testIdPrefix}-delta`}
      >
        {subText}
      </UprightText>
      {interactive ? (
        <>
          {(["a", "b"] as const).map((end) => {
            const point = end === "a" ? a : b;
            return (
              <g key={end}>
                {/* 更大的透明命中圆，缩小后也抓得住 */}
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={px(HANDLE_HIT_PX)}
                  fill="transparent"
                  style={{ cursor: "grab" }}
                  data-draggable="true"
                  onPointerDown={(event) => {
                    if (event.button !== 0) {
                      return;
                    }
                    onHandleDown?.(event, end);
                  }}
                  onPointerMove={onHandleMove}
                  onPointerUp={onHandleUp}
                  onPointerCancel={onHandleUp}
                  data-testid={`${testIdPrefix}-handle-${end}-hit`}
                />
                <circle
                  cx={point.x}
                  cy={point.y}
                  r={px(HANDLE_PX)}
                  fill="#ffffff"
                  stroke={color}
                  strokeWidth={selected ? 2.2 : 1.8}
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                  data-testid={`${testIdPrefix}-handle-${end}`}
                />
                <circle cx={point.x} cy={point.y} r={px(1.6)} fill={color} pointerEvents="none" />
              </g>
            );
          })}
          {id !== null && onDelete !== undefined ? (
            <g
              style={{ cursor: "pointer" }}
              data-draggable="true"
              onPointerDown={(event) => {
                event.stopPropagation();
                onDelete();
              }}
              data-testid={`${testIdPrefix}-delete`}
            >
              <title>删除此测量</title>
              <circle
                cx={deleteCenter.x}
                cy={deleteCenter.y}
                r={deleteR}
                fill="#ffffff"
                stroke={color}
                strokeWidth={1.4}
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={`M ${deleteCenter.x - deleteR * 0.38} ${deleteCenter.y - deleteR * 0.38} L ${deleteCenter.x + deleteR * 0.38} ${deleteCenter.y + deleteR * 0.38} M ${deleteCenter.x + deleteR * 0.38} ${deleteCenter.y - deleteR * 0.38} L ${deleteCenter.x - deleteR * 0.38} ${deleteCenter.y + deleteR * 0.38}`}
                stroke={color}
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
                pointerEvents="none"
              />
            </g>
          ) : null}
        </>
      ) : null}
    </g>
  );
};

export const FootprintAnnotations = ({
  footprint,
  dimensions,
  hiddenDimensions,
  scale,
  view,
  caliperActive,
  measurements,
  onChangeMeasurements,
  onExitCaliper,
  labelOffsets,
  onChangeLabelOffsets,
}: {
  readonly footprint: NormalizedFootprint;
  readonly dimensions: readonly FootprintDimension[];
  readonly hiddenDimensions: ReadonlySet<FootprintDimensionId>;
  readonly scale: number;
  readonly view: AnnotationView;
  readonly caliperActive: boolean;
  readonly measurements: readonly CaliperMeasurement[];
  readonly onChangeMeasurements: (next: readonly CaliperMeasurement[]) => void;
  readonly onExitCaliper?: () => void;
  /** 尺寸标签相对默认位置的位移（按器件记忆，世界坐标 mm） */
  readonly labelOffsets?: DimensionLabelOffsets;
  readonly onChangeLabelOffsets?: (next: DimensionLabelOffsets) => void;
}): ReactElement => {
  const fontSize = useMemo(() => dimensionFontSize(footprint), [footprint]);
  const snapTargets = useMemo(() => measureSnapTargets(footprint), [footprint]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const drawRef = useRef<{ readonly pointerId: number | undefined } | null>(null);
  const handleRef = useRef<{
    readonly pointerId: number | undefined;
    readonly id: string;
    readonly end: "a" | "b";
  } | null>(null);
  /** 正在拖动的尺寸标签（用户 2026-12-31：像 CAD 一样把标注拖离焊盘） */
  const labelDragRef = useRef<{
    readonly pointerId: number | undefined;
    readonly id: FootprintDimensionId;
    readonly start: Point;
    readonly base: DimensionLabelOffset;
  } | null>(null);
  /** 正在拖动的卡尺读数标签（把读数拖到不挡焊盘的地方） */
  const caliperLabelDragRef = useRef<{
    readonly pointerId: number | undefined;
    readonly id: string;
    readonly start: Point;
    readonly base: Point;
  } | null>(null);
  const draftRef = useRef<Draft | null>(draft);
  draftRef.current = draft;

  // 换器件（footprint 变了）时丢弃草稿与选中，避免把旧坐标画到新封装上
  useEffect(() => {
    setDraft(null);
    setSelectedId(null);
    drawRef.current = null;
    handleRef.current = null;
    labelDragRef.current = null;
    caliperLabelDragRef.current = null;
  }, [footprint]);

  // 退出卡尺工具：丢掉未完成的草稿；已有测量保留
  useEffect(() => {
    if (!caliperActive) {
      setDraft(null);
      drawRef.current = null;
    }
  }, [caliperActive]);

  const selectedExists = selectedId !== null && measurements.some((item) => item.id === selectedId);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "Escape") {
        if (draftRef.current !== null) {
          setDraft(null);
          drawRef.current = null;
          event.stopPropagation();
        } else if (caliperActive) {
          onExitCaliper?.();
        }
        return;
      }
      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        selectedId !== null &&
        selectedExists
      ) {
        onChangeMeasurements(measurements.filter((item) => item.id !== selectedId));
        setSelectedId(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [caliperActive, measurements, onChangeMeasurements, onExitCaliper, selectedExists, selectedId]);

  /** 屏幕像素换算后的吸附：特征点优先，否则落 0.05 mm 网格 */
  const resolvePoint = (event: ReactPointerEvent<SVGElement>): Point | null => {
    const raw = worldPoint(event);
    if (raw === null) {
      return null;
    }
    return snapMeasurePoint(raw, snapTargets, SNAP_PX / scale);
  };

  const commitMeasurement = (a: Point, b: Point): void => {
    const next: CaliperMeasurement = { id: nextMeasurementId(), a, b };
    onChangeMeasurements([...measurements, next]);
    setSelectedId(next.id);
  };

  // 捕获层覆盖当前视口（世界坐标），让画布任意位置都能起笔拖测量线
  const captureRect = useMemo(() => {
    const pad = 0.5;
    const widthWorld = view.width / view.scale;
    const heightWorld = view.height / view.scale;
    return {
      x: -view.tx / view.scale - pad,
      y: (view.ty - view.height) / view.scale - pad,
      width: widthWorld + pad * 2,
      height: heightWorld + pad * 2,
    };
  }, [view]);

  const onCapturePointerDown = (event: ReactPointerEvent<SVGRectElement>): void => {
    if (event.button !== 0) {
      // 中键留给 PanZoom 平移（捕获层不吞掉其它按键）
      return;
    }
    const point = resolvePoint(event);
    if (point === null) {
      return;
    }
    event.stopPropagation();
    const current = draftRef.current;
    if (current !== null && current.phase === "anchored") {
      // 第二次单击：把当前点定为终点并落线下单
      setDraft(null);
      if (Math.hypot(point.x - current.anchor.x, point.y - current.anchor.y) > 0) {
        commitMeasurement(current.anchor, point);
      }
      return;
    }
    setSelectedId(null);
    drawRef.current = { pointerId: event.pointerId };
    setDraft({ anchor: point, current: point, phase: "drawing" });
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onCapturePointerMove = (event: ReactPointerEvent<SVGRectElement>): void => {
    const current = draftRef.current;
    if (current === null) {
      return;
    }
    const draw = drawRef.current;
    if (draw !== null) {
      if (draw.pointerId !== undefined && event.pointerId !== undefined && draw.pointerId !== event.pointerId) {
        return;
      }
      const point = resolvePoint(event);
      if (point === null) {
        return;
      }
      setDraft((value) => (value === null ? value : { ...value, current: point }));
      return;
    }
    if (current.phase === "anchored") {
      // 单击定起点后鼠标未按键移动：实时跟随并刷新读数
      const point = resolvePoint(event);
      if (point !== null) {
        setDraft({ anchor: current.anchor, current: point, phase: "anchored" });
      }
    }
  };

  const onCapturePointerUp = (event: ReactPointerEvent<SVGRectElement>): void => {
    const draw = drawRef.current;
    if (draw === null) {
      return;
    }
    if (draw.pointerId !== undefined && event.pointerId !== undefined && draw.pointerId !== event.pointerId) {
      return;
    }
    drawRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    const current = draftRef.current;
    if (current === null) {
      return;
    }
    const point = resolvePoint(event) ?? current.current;
    const movedPx = Math.hypot(point.x - current.anchor.x, point.y - current.anchor.y) * scale;
    if (movedPx >= MIN_DRAW_PX) {
      setDraft(null);
      commitMeasurement(current.anchor, point);
      return;
    }
    // 只点了一下：保留草稿进入"点两下"模式，等下一次单击定终点
    setDraft({ anchor: current.anchor, current: point, phase: "anchored" });
  };

  const startHandleDrag = (
    event: ReactPointerEvent<SVGElement>,
    id: string,
    end: "a" | "b",
  ): void => {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    setSelectedId(id);
    handleRef.current = { pointerId: event.pointerId, id, end };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const moveHandle = (event: ReactPointerEvent<SVGElement>): void => {
    const drag = handleRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    const point = resolvePoint(event);
    if (point === null) {
      return;
    }
    onChangeMeasurements(
      measurements.map((item) =>
        item.id === drag.id ? { ...item, [drag.end]: point } : item,
      ),
    );
  };

  const endHandleDrag = (event: ReactPointerEvent<SVGElement>): void => {
    const drag = handleRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    handleRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };

  const deleteMeasurement = (id: string): void => {
    onChangeMeasurements(measurements.filter((item) => item.id !== id));
    if (selectedId === id) {
      setSelectedId(null);
    }
  };

  /* ---------- 卡尺读数标签拖动 ---------- */

  const updateMeasurement = (
    id: string,
    updater: (item: CaliperMeasurement) => CaliperMeasurement,
  ): void => {
    onChangeMeasurements(
      measurements.map((item) => (item.id === id ? updater(item) : item)),
    );
  };

  const startCaliperLabelDrag = (event: ReactPointerEvent<SVGElement>, id: string): void => {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    setSelectedId(id);
    const start = worldPoint(event);
    if (start === null) {
      return;
    }
    const current = measurements.find((item) => item.id === id);
    const base = current?.labelOffset ?? { x: 0, y: 0 };
    caliperLabelDragRef.current = { pointerId: event.pointerId, id, start, base };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const moveCaliperLabel = (event: ReactPointerEvent<SVGElement>): void => {
    const drag = caliperLabelDragRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    const point = worldPoint(event);
    if (point === null) {
      return;
    }
    const snapped = snapDimensionLabelOffset({
      dx: drag.base.x + point.x - drag.start.x,
      dy: drag.base.y + point.y - drag.start.y,
    });
    const next = snapped.dx === 0 && snapped.dy === 0 ? undefined : { x: snapped.dx, y: snapped.dy };
    const current = measurements.find((item) => item.id === drag.id);
    if (current === undefined) {
      return;
    }
    const existing = current.labelOffset;
    if (
      next === undefined
        ? existing === undefined
        : existing !== undefined && existing.x === next.x && existing.y === next.y
    ) {
      return;
    }
    updateMeasurement(drag.id, (item) => {
      const { labelOffset: _drop, ...rest } = item;
      return next === undefined ? rest : { ...rest, labelOffset: next };
    });
  };

  const endCaliperLabelDrag = (event: ReactPointerEvent<SVGElement>): void => {
    const drag = caliperLabelDragRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    caliperLabelDragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };

  const resetCaliperLabelOffset = (id: string): void => {
    const target = measurements.find((item) => item.id === id);
    if (target?.labelOffset === undefined) {
      return;
    }
    updateMeasurement(id, (item) => {
      const { labelOffset: _drop, ...rest } = item;
      return rest;
    });
  };

  /* ---------- 尺寸标签拖动（用户 2026-12-31：像 CAD 一样拖到不挡焊盘的位置） ---------- */

  const labelInteractive = !caliperActive && onChangeLabelOffsets !== undefined;

  const startLabelDrag = (event: ReactPointerEvent<SVGGElement>, id: FootprintDimensionId): void => {
    if (event.button !== 0 || !labelInteractive) {
      return;
    }
    // 吃掉 pointerdown：PanZoom 不会在拖标签时跟着平移画布
    event.stopPropagation();
    const start = worldPoint(event);
    if (start === null) {
      return;
    }
    const base = (labelOffsets ?? {})[id] ?? { dx: 0, dy: 0 };
    labelDragRef.current = { pointerId: event.pointerId, id, start, base };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const moveLabelDrag = (event: ReactPointerEvent<SVGGElement>): void => {
    const drag = labelDragRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    const point = worldPoint(event);
    if (point === null) {
      return;
    }
    const snapped = snapDimensionLabelOffset({
      dx: drag.base.dx + point.x - drag.start.x,
      dy: drag.base.dy + point.y - drag.start.y,
    });
    const current = labelOffsets ?? {};
    const existing = current[drag.id];
    const zero = snapped.dx === 0 && snapped.dy === 0;
    if (
      zero
        ? existing === undefined
        : existing !== undefined && existing.dx === snapped.dx && existing.dy === snapped.dy
    ) {
      return;
    }
    const next: Partial<Record<FootprintDimensionId, DimensionLabelOffset>> = { ...current };
    if (zero) {
      delete next[drag.id];
    } else {
      next[drag.id] = snapped;
    }
    onChangeLabelOffsets?.(next);
  };

  const endLabelDrag = (event: ReactPointerEvent<SVGGElement>): void => {
    const drag = labelDragRef.current;
    if (drag === null) {
      return;
    }
    if (drag.pointerId !== undefined && event.pointerId !== undefined && drag.pointerId !== event.pointerId) {
      return;
    }
    labelDragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };

  const resetLabelOffset = (id: FootprintDimensionId): void => {
    const current = labelOffsets ?? {};
    if (current[id] === undefined) {
      return;
    }
    const next = { ...current };
    delete next[id];
    onChangeLabelOffsets?.(next);
  };

  const visibleDimensions = dimensions.filter((dim) => !hiddenDimensions.has(dim.id));

  return (
    <g className="footprint-annotations" data-testid="footprint-annotations">
      <g transform="scale(1 -1)">
        {caliperActive ? (
          <rect
            className="caliper-capture"
            data-testid="caliper-capture"
            data-draggable="true"
            x={captureRect.x}
            y={captureRect.y}
            width={captureRect.width}
            height={captureRect.height}
            fill="transparent"
            style={{ cursor: "crosshair" }}
            onPointerDown={onCapturePointerDown}
            onPointerMove={onCapturePointerMove}
            onPointerUp={onCapturePointerUp}
            onPointerCancel={onCapturePointerUp}
          />
        ) : null}
        <g className="dim-layer">
          {visibleDimensions.map((dim) => {
            const labelProps = {
              offset: labelOffsets?.[dim.id],
              interactive: labelInteractive,
              onLabelDown: (event: ReactPointerEvent<SVGGElement>) => startLabelDrag(event, dim.id),
              onLabelMove: moveLabelDrag,
              onLabelUp: endLabelDrag,
              onLabelDoubleClick: () => resetLabelOffset(dim.id),
            };
            return dim.kind === "linear" ? (
              <LinearDimView key={dim.id} dim={dim} fontSize={fontSize} {...labelProps} />
            ) : (
              <CalloutView key={dim.id} dim={dim} fontSize={fontSize} {...labelProps} />
            );
          })}
        </g>
        {measurements.map((measurement, index) => (
          <CaliperShape
            key={measurement.id}
            id={measurement.id}
            colorIndex={index}
            a={measurement.a}
            b={measurement.b}
            scale={scale}
            selected={selectedId === measurement.id}
            interactive
            labelOffset={measurement.labelOffset}
            onPillDown={(event) => startCaliperLabelDrag(event, measurement.id)}
            onPillMove={moveCaliperLabel}
            onPillUp={endCaliperLabelDrag}
            onPillDoubleClick={() => resetCaliperLabelOffset(measurement.id)}
            onSelectDown={(event) => {
              if (event.button !== 0) {
                return;
              }
              event.stopPropagation();
              setSelectedId(measurement.id);
            }}
            onHandleDown={(event, end) => startHandleDrag(event, measurement.id, end)}
            onHandleMove={moveHandle}
            onHandleUp={endHandleDrag}
            onDelete={() => deleteMeasurement(measurement.id)}
          />
        ))}
        {draft !== null ? (
          <CaliperShape
            id={null}
            colorIndex={measurements.length}
            a={draft.anchor}
            b={draft.current}
            scale={scale}
          />
        ) : null}
      </g>
    </g>
  );
};

/** 右侧栏「尺寸显示」：每项独立勾选 + 全部显示 / 全部隐藏 + 复位拖动过的标签 */
export const DimensionPanel = ({
  dimensions,
  hidden,
  onToggle,
  onShowAll,
  onHideAll,
  movedCount = 0,
  onResetLabels,
}: {
  readonly dimensions: readonly FootprintDimension[];
  readonly hidden: ReadonlySet<FootprintDimensionId>;
  readonly onToggle: (id: FootprintDimensionId, visible: boolean) => void;
  readonly onShowAll: () => void;
  readonly onHideAll: () => void;
  /** 被拖动过位置的标签数（>0 时显示「复位标注」） */
  readonly movedCount?: number;
  readonly onResetLabels?: () => void;
}): ReactElement => {
  if (dimensions.length === 0) {
    return <div className="layer-empty">当前封装没有可自动标注的尺寸</div>;
  }
  return (
    <>
      <div className="dim-actions">
        <button
          type="button"
          className="dim-action"
          onClick={onShowAll}
          title="显示全部尺寸标注"
          data-testid="dims-show-all"
        >
          <Eye size={13} />
          全部显示
        </button>
        <button
          type="button"
          className="dim-action"
          onClick={onHideAll}
          title="隐藏全部尺寸标注"
          data-testid="dims-hide-all"
        >
          <EyeOff size={13} />
          全部隐藏
        </button>
        {movedCount > 0 && onResetLabels !== undefined ? (
          <button
            type="button"
            className="dim-action"
            onClick={onResetLabels}
            title="把拖动过的尺寸文字移回默认位置"
            data-testid="dims-reset-labels"
          >
            <RotateCcw size={13} />
            复位标注
          </button>
        ) : null}
      </div>
      <div className="dim-list">
        {dimensions.map((dim) => (
          <label className="dim-row" key={dim.id}>
            <input
              type="checkbox"
              checked={!hidden.has(dim.id)}
              onChange={(event) => onToggle(dim.id, event.target.checked)}
              aria-label={`显示 ${dim.label}`}
              data-testid={`dim-${dim.id}`}
            />
            <span className="dim-name">
              {dim.label}
              <em>{dim.valueText}</em>
            </span>
          </label>
        ))}
      </div>
      <p className="dim-hint">画布上拖动尺寸文字可移到焊盘外，双击文字恢复默认位置。</p>
    </>
  );
};

/** PCB 画布左上工具条：全部显示 / 全部隐藏 / 卡尺 / 清除测量 */
export const PcbDimensionToolbar = ({
  caliperActive,
  measurementCount,
  onToggleCaliper,
  onClearMeasurements,
  onShowAll,
  onHideAll,
}: {
  readonly caliperActive: boolean;
  readonly measurementCount: number;
  readonly onToggleCaliper: () => void;
  readonly onClearMeasurements: () => void;
  readonly onShowAll: () => void;
  readonly onHideAll: () => void;
}): ReactElement => (
  <div className="symbol-toolbar pcb-toolbar" role="toolbar" aria-label="尺寸与测量">
    <button
      type="button"
      className="symbol-tool pcb-tool-button"
      onClick={onShowAll}
      title="显示全部尺寸标注"
      data-testid="toolbar-dims-show-all"
    >
      <Eye size={14} />
      全部显示
    </button>
    <button
      type="button"
      className="symbol-tool pcb-tool-button"
      onClick={onHideAll}
      title="隐藏全部尺寸标注"
      data-testid="toolbar-dims-hide-all"
    >
      <EyeOff size={14} />
      全部隐藏
    </button>
    <span className="toolbar-divider" aria-hidden="true" />
    <button
      type="button"
      className={`symbol-tool pcb-tool-button ${caliperActive ? "on" : ""}`}
      onClick={onToggleCaliper}
      aria-pressed={caliperActive}
      title="卡尺测量：按住鼠标拖出测量线（或单击定起点、再单击定终点），拖两端圆点调整；Esc 退出"
      data-testid="caliper-toggle"
    >
      <Ruler size={14} />
      卡尺
    </button>
    {measurementCount > 0 ? (
      <button
        type="button"
        className="symbol-tool pcb-tool-button"
        onClick={onClearMeasurements}
        title="清除当前器件的全部测量"
        data-testid="caliper-clear"
      >
        <Trash2 size={14} />
        清除测量
      </button>
    ) : null}
  </div>
);
