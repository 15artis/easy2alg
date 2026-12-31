// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { act, useState, type ReactElement } from "react";
import {
  DimensionPanel,
  FootprintAnnotations,
  PcbDimensionToolbar,
} from "../src/renderer/src/FootprintAnnotations";
import {
  footprintDimensions,
  type FootprintDimensionId,
} from "../src/shared/footprint-dimensions";
import type { CaliperMeasurement } from "../src/shared/footprint-measure";
import { getDemoFootprint } from "../src/shared/demo-fixtures";
import type { NormalizedFootprint } from "../src/shared/schemas";

/**
 * PCB 标注层交互（用户 2026-12-31）：
 *  - 自动尺寸默认全部显示、可按隐藏集逐项隐藏；
 *  - 卡尺：按住拖动实时读数落线；单击定起点→移动实时读数→再单击定终点；
 *  - 拖动端点实时改距离；Delete / × 删除；面板与工具条的按键回调。
 *
 * jsdom 没有 getScreenCTM：桩成恒等映射 → clientX/Y 直接当世界坐标（mm, y 向上）。
 */

// React 18+ 的 act() 需要这个全局开关（本仓没有统一 setupFiles，就地声明）
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const footprint: NormalizedFootprint = getDemoFootprint("C7593")!;
const dimensions = footprintDimensions(footprint);
const SCALE = 60;
const VIEW = { tx: 0, ty: 0, width: 900, height: 600, scale: SCALE };

const firePointer = (
  element: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  x: number,
  y: number,
  options: { readonly button?: number; readonly buttons?: number; readonly pointerId?: number } = {},
): void => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: options.button ?? 0,
    buttons: options.buttons ?? 1,
  });
  Object.defineProperty(event, "pointerId", { value: options.pointerId ?? 7 });
  // 必须包一层 act：React 18+ 的状态更新在原生 dispatchEvent 之外不会同步冲刷
  act(() => {
    element.dispatchEvent(event);
  });
};

const textOf = (root: ParentNode, testId: string): string | null =>
  root.querySelector(`[data-testid="${testId}"]`)?.textContent ?? null;

afterEach(cleanup);

beforeEach(() => {
  Element.prototype.setPointerCapture = () => undefined;
  Element.prototype.releasePointerCapture = () => undefined;
  Element.prototype.hasPointerCapture = () => false;
  (SVGElement.prototype as unknown as { getScreenCTM: () => unknown }).getScreenCTM = () => ({
    inverse: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  });
});

/** 带本状态的卡尺宿：onChange 回调保留每次结果，同时驱动重渲染 */
const Harness = ({
  caliperActive,
  hidden = new Set<FootprintDimensionId>(),
  onChange,
}: {
  readonly caliperActive: boolean;
  readonly hidden?: ReadonlySet<FootprintDimensionId>;
  readonly onChange?: (next: readonly CaliperMeasurement[]) => void;
}): ReactElement => {
  const [measurements, setMeasurements] = useState<readonly CaliperMeasurement[]>([]);
  return (
    <svg>
      <g transform="scale(1 -1)">
        <FootprintAnnotations
          footprint={footprint}
          dimensions={dimensions}
          hiddenDimensions={hidden}
          scale={SCALE}
          view={VIEW}
          caliperActive={caliperActive}
          measurements={measurements}
          onChangeMeasurements={(next) => {
            onChange?.(next);
            setMeasurements(next);
          }}
        />
      </g>
    </svg>
  );
};

describe("自动尺寸标注渲染", () => {
  it("默认渲染全部尺寸（总宽/总高/间距/排距/焊盘）", () => {
    const { container } = render(<Harness caliperActive={false} />);
    expect(textOf(container, "dim-text-width")).toBe("总宽 6.95 mm");
    expect(textOf(container, "dim-text-height")).toBe("总高 4.43 mm");
    expect(textOf(container, "dim-text-pitch")).toBe("间距 1.27 mm");
    expect(textOf(container, "dim-text-rowGap")).toBe("排距 5.40 mm");
    expect(textOf(container, "dim-text-padSize")).toBe("焊盘 1.55×0.62 mm");
    expect(container.querySelector('[data-testid="dim-mark-width"]')).not.toBeNull();
  });

  it("隐藏集中的尺寸不渲染，其余照常显示", () => {
    const { container } = render(
      <Harness caliperActive={false} hidden={new Set<FootprintDimensionId>(["pitch", "padSize"])} />,
    );
    expect(container.querySelector('[data-testid="dim-mark-pitch"]')).toBeNull();
    expect(container.querySelector('[data-testid="dim-mark-padSize"]')).toBeNull();
    expect(textOf(container, "dim-text-width")).toBe("总宽 6.95 mm");
    expect(textOf(container, "dim-text-rowGap")).toBe("排距 5.40 mm");
  });

  it("未激活卡尺时没有测量捕获层", () => {
    const { container } = render(<Harness caliperActive={false} />);
    expect(container.querySelector('[data-testid="caliper-capture"]')).toBeNull();
  });
});

describe("卡尺：按住拖动测距", () => {
  it("拖动过程实时显示距离，松手落下测量线并保留两端手柄", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    expect(capture).not.toBeNull();

    firePointer(capture, "pointerdown", 20, 8);
    // 草稿不接收指针事件（否则"点两下"模式下鼠标移到草稿标签上就收不到跟随移动）
    expect(container.querySelector('[data-testid="caliper-draft"]')?.getAttribute("pointer-events")).toBe("none");
    firePointer(capture, "pointermove", 22.5, 8);
    // 拖动中：草稿读数实时更新（20 → 22.5 = 2.50 mm）
    expect(textOf(container, "caliper-draft-distance")).toBe("2.50 mm");
    expect(textOf(container, "caliper-draft-delta")).toBe("ΔX 2.50  ΔY 0.00");
    expect(onChange).not.toHaveBeenCalled();

    firePointer(capture, "pointerup", 22.5, 8);
    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0][0] as readonly CaliperMeasurement[];
    expect(saved).toHaveLength(1);
    expect(saved[0].a).toEqual({ x: 20, y: 8 });
    expect(saved[0].b).toEqual({ x: 22.5, y: 8 });
    // 草稿消失，正式测量线显示读数与手柄
    expect(container.querySelector('[data-testid="caliper-draft-distance"]')).toBeNull();
    expect(textOf(container, `caliper-${saved[0].id}-distance`)).toBe("2.50 mm");
    expect(container.querySelector(`[data-testid="caliper-${saved[0].id}-handle-a-hit"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="caliper-${saved[0].id}-handle-b-hit"]`)).not.toBeNull();
  });

  it("拖动端点实时改变距离（端点可独立调整）", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    firePointer(capture, "pointerdown", 20, 8);
    firePointer(capture, "pointermove", 22.5, 8);
    firePointer(capture, "pointerup", 22.5, 8);
    const id = (onChange.mock.calls[0][0] as readonly CaliperMeasurement[])[0].id;

    // 拖终点：22.5 → 30（距离 10.00）
    const endHandle = container.querySelector(`[data-testid="caliper-${id}-handle-b-hit"]`)!;
    firePointer(endHandle, "pointerdown", 22.5, 8);
    firePointer(endHandle, "pointermove", 30, 8);
    expect(textOf(container, `caliper-${id}-distance`)).toBe("10.00 mm");
    firePointer(endHandle, "pointerup", 30, 8);
    expect((onChange.mock.calls.at(-1)![0] as readonly CaliperMeasurement[])[0].b).toEqual({
      x: 30,
      y: 8,
    });

    // 拖起点：20 → 25（距离 5.00）
    const startHandle = container.querySelector(`[data-testid="caliper-${id}-handle-a-hit"]`)!;
    firePointer(startHandle, "pointerdown", 20, 8);
    firePointer(startHandle, "pointermove", 25, 8);
    expect(textOf(container, `caliper-${id}-distance`)).toBe("5.00 mm");
    firePointer(startHandle, "pointerup", 25, 8);
    const last = onChange.mock.calls.at(-1)![0] as readonly CaliperMeasurement[];
    expect(last[0].a).toEqual({ x: 25, y: 8 });
    expect(last[0].b).toEqual({ x: 30, y: 8 });
  });

  it("端点吸附焊盘中心：离焊盘中心足够近时精确落在中心上", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    // 左列最下脚中心 (-2.7, -1.905)；给一点偏差，应吸附回中心
    firePointer(capture, "pointerdown", -2.68, -1.9);
    firePointer(capture, "pointermove", 2.69, 1.9);
    firePointer(capture, "pointerup", 2.69, 1.9);
    const saved = onChange.mock.calls[0][0] as readonly CaliperMeasurement[];
    expect(saved[0].a).toEqual({ x: -2.7, y: -1.905 });
    // 右列最上脚中心 (2.7, 1.905) —— 吸附容差 12px/60 = 0.2mm
    expect(saved[0].b).toEqual({ x: 2.7, y: 1.905 });
  });
});

describe("卡尺：单击定起点、再单击定终点", () => {
  it("单击后跟随鼠标实时读数，第二次单击落线", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;

    firePointer(capture, "pointerdown", 10, 5);
    firePointer(capture, "pointerup", 10, 5);
    // 没有拖动 → 仍是草稿（等待第二个点）
    expect(onChange).not.toHaveBeenCalled();
    expect(textOf(container, "caliper-draft-distance")).toBe("0.00 mm");

    // 不按键移动鼠标：实时读数 hypot(4, 7.5) = 8.50
    firePointer(capture, "pointermove", 14, 12.5);
    expect(textOf(container, "caliper-draft-distance")).toBe("8.50 mm");
    expect(textOf(container, "caliper-draft-delta")).toBe("ΔX 4.00  ΔY 7.50");

    firePointer(capture, "pointerdown", 14, 12.5);
    firePointer(capture, "pointerup", 14, 12.5);
    expect(onChange).toHaveBeenCalledTimes(1);
    const saved = onChange.mock.calls[0][0] as readonly CaliperMeasurement[];
    expect(saved[0].a).toEqual({ x: 10, y: 5 });
    expect(saved[0].b).toEqual({ x: 14, y: 12.5 });
    expect(textOf(container, `caliper-${saved[0].id}-distance`)).toBe("8.50 mm");
    expect(container.querySelector('[data-testid="caliper-draft-distance"]')).toBeNull();
  });

  it("Esc 取消未完成的草稿（不留下零长度测量）", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    firePointer(capture, "pointerdown", 10, 5);
    firePointer(capture, "pointerup", 10, 5);
    firePointer(capture, "pointermove", 12, 6);
    expect(textOf(container, "caliper-draft-distance")).toBe("2.24 mm");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(container.querySelector('[data-testid="caliper-draft-distance"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("Esc 在没有草稿时请求退出卡尺工具", () => {
    const onExit = vi.fn();
    const { container } = render(
      <svg>
        <FootprintAnnotations
          footprint={footprint}
          dimensions={dimensions}
          hiddenDimensions={new Set<FootprintDimensionId>()}
          scale={SCALE}
          view={VIEW}
          caliperActive
          measurements={[]}
          onChangeMeasurements={() => undefined}
          onExitCaliper={onExit}
        />
      </svg>,
    );
    expect(container.querySelector('[data-testid="caliper-capture"]')).not.toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe("卡尺：删除测量", () => {
  it("× 删除钮只删掉对应那条测量", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    firePointer(capture, "pointerdown", 20, 8);
    firePointer(capture, "pointermove", 22.5, 8);
    firePointer(capture, "pointerup", 22.5, 8);
    firePointer(capture, "pointerdown", 30, 10);
    firePointer(capture, "pointermove", 33, 14);
    firePointer(capture, "pointerup", 33, 14);
    const both = onChange.mock.calls.at(-1)![0] as readonly CaliperMeasurement[];
    expect(both).toHaveLength(2);

    const deleteButton = container.querySelector(`[data-testid="caliper-${both[0].id}-delete"]`)!;
    firePointer(deleteButton, "pointerdown", 0, 0);
    const remaining = onChange.mock.calls.at(-1)![0] as readonly CaliperMeasurement[];
    expect(remaining.map((item) => item.id)).toEqual([both[1].id]);
    expect(container.querySelector(`[data-testid="caliper-${both[0].id}-distance"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="caliper-${both[1].id}-distance"]`)).not.toBeNull();
  });

  it("选中后按 Delete 删除；吸附到焊盘后读数仍保留 2 位小数", () => {
    const onChange = vi.fn();
    const { container } = render(<Harness caliperActive onChange={onChange} />);
    const capture = container.querySelector('[data-testid="caliper-capture"]')!;
    firePointer(capture, "pointerdown", -2.68, -1.9);
    firePointer(capture, "pointermove", 2.69, 1.9);
    firePointer(capture, "pointerup", 2.69, 1.9);
    const saved = onChange.mock.calls[0][0] as readonly CaliperMeasurement[];
    // 对角脚中心距 hypot(5.4, 3.81) = 6.608… → 6.61 mm
    expect(textOf(container, `caliper-${saved[0].id}-distance`)).toBe("6.61 mm");
    fireEvent.keyDown(window, { key: "Delete" });
    expect((onChange.mock.calls.at(-1)![0] as readonly CaliperMeasurement[]).length).toBe(0);
  });
});

describe("右侧「尺寸显示」面板", () => {
  it("逐项勾选反映隐藏集，改动回调 onToggle(id, visible)", () => {
    const onToggle = vi.fn();
    const onShowAll = vi.fn();
    const onHideAll = vi.fn();
    const { getByTestId } = render(
      <DimensionPanel
        dimensions={dimensions}
        hidden={new Set<FootprintDimensionId>(["pitch"])}
        onToggle={onToggle}
        onShowAll={onShowAll}
        onHideAll={onHideAll}
      />,
    );
    expect((getByTestId("dim-width") as HTMLInputElement).checked).toBe(true);
    expect((getByTestId("dim-pitch") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(getByTestId("dim-height"));
    expect(onToggle).toHaveBeenCalledWith("height", false);
    fireEvent.click(getByTestId("dim-pitch"));
    expect(onToggle).toHaveBeenLastCalledWith("pitch", true);
    fireEvent.click(getByTestId("dims-show-all"));
    expect(onShowAll).toHaveBeenCalledTimes(1);
    fireEvent.click(getByTestId("dims-hide-all"));
    expect(onHideAll).toHaveBeenCalledTimes(1);
  });

  it("面板列出每个尺寸的名称与数值", () => {
    const { getByTestId } = render(
      <DimensionPanel
        dimensions={dimensions}
        hidden={new Set<FootprintDimensionId>()}
        onToggle={() => undefined}
        onShowAll={() => undefined}
        onHideAll={() => undefined}
      />,
    );
    expect(getByTestId("dim-pitch").closest("label")?.textContent).toContain("间距");
    expect(getByTestId("dim-pitch").closest("label")?.textContent).toContain("1.27 mm");
  });
});

describe("画布工具条", () => {
  it("全部显示/全部隐藏/卡尺/清除测量 回调与激活态", () => {
    const onShowAll = vi.fn();
    const onHideAll = vi.fn();
    const onToggleCaliper = vi.fn();
    const onClear = vi.fn();
    const { getByTestId, queryByTestId, rerender } = render(
      <PcbDimensionToolbar
        caliperActive={false}
        measurementCount={0}
        onToggleCaliper={onToggleCaliper}
        onClearMeasurements={onClear}
        onShowAll={onShowAll}
        onHideAll={onHideAll}
      />,
    );
    fireEvent.click(getByTestId("toolbar-dims-show-all"));
    expect(onShowAll).toHaveBeenCalledTimes(1);
    fireEvent.click(getByTestId("toolbar-dims-hide-all"));
    expect(onHideAll).toHaveBeenCalledTimes(1);
    expect(getByTestId("caliper-toggle").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(getByTestId("caliper-toggle"));
    expect(onToggleCaliper).toHaveBeenCalledTimes(1);
    // 没有测量时不显示"清除测量"
    expect(queryByTestId("caliper-clear")).toBeNull();

    rerender(
      <PcbDimensionToolbar
        caliperActive
        measurementCount={2}
        onToggleCaliper={onToggleCaliper}
        onClearMeasurements={onClear}
        onShowAll={onShowAll}
        onHideAll={onHideAll}
      />,
    );
    expect(getByTestId("caliper-toggle").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(getByTestId("caliper-clear"));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
