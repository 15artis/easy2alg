import type {
  ConversionCheck,
  ConversionPlan,
  NormalizedFootprint,
  NormalizedPad,
} from "../../shared/schemas";
import { ConversionPlanSchema } from "../../shared/schemas";
import { FootprintValidationError } from "../../shared/errors";
import { derivePadstackName } from "./naming";

const duplicatePadNumbers = (pads: readonly NormalizedPad[]): readonly string[] => {
  const counts = new Map<string, number>();
  pads.forEach((pad) => counts.set(pad.number, (counts.get(pad.number) ?? 0) + 1));
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([number]) => number)
    .sort();
};

const hasLargePastePad = (pads: readonly NormalizedPad[]): boolean =>
  pads.some((pad) => pad.holeWidth === 0 && pad.width * pad.height > 16);

/**
 * 引脚编号是否为纯数字。
 *
 * 为什么值得单独检查：Allegro 的 netrev 是**按引脚号字符串**把封装的 pin 与网表
 * 逐一对应的，任何一侧多出或少掉都会中断 Import Logic（SPMHNI-195/196）。
 * 2026-11-12 RK3568 工程实测两类事故都出在这里：
 *  - `S1`~`S7` 与 `1`~`22` 混排（源封装用 SATA 真实焊盘号），与手工符号的连续
 *    编号整体错位，16 条 extra/missing pin；
 *  - 无编号焊盘被自动命名成 `M1`，凭空多出一个电气引脚。
 * 两者都不该由工具静默决定，必须在转换前告诉使用者"这个封装要人工核对符号"。
 */
const padNumbering = (
  pads: readonly NormalizedPad[],
): {
  readonly mixed: boolean;
  readonly placeholders: readonly string[];
  readonly samples: readonly string[];
} => {
  const nonNumeric = pads.filter((pad) => !/^\d+$/.test(pad.number.trim()));
  const placeholders = nonNumeric
    .filter((pad) => /^M\d+$/i.test(pad.number.trim()))
    .map((pad) => pad.number.trim());
  return {
    mixed: nonNumeric.length > 0 && nonNumeric.length < pads.length,
    placeholders,
    samples: [...new Set(nonNumeric.map((pad) => pad.number.trim()))].sort().slice(0, 6),
  };
};

const check = (
  id: string,
  label: string,
  detail: string,
  severity: ConversionCheck["severity"],
): ConversionCheck => ({ id, label, detail, severity });

export const validateFootprint = (footprint: NormalizedFootprint): readonly ConversionCheck[] => {
  const duplicates = duplicatePadNumbers(footprint.pads);
  const invalidPads = footprint.pads.filter(
    (pad) =>
      pad.width <= 0 ||
      pad.height <= 0 ||
      pad.holeWidth < 0 ||
      pad.holeHeight < 0 ||
      !Number.isFinite(pad.center.x) ||
      !Number.isFinite(pad.center.y),
  );
  const missingNumbers = footprint.pads.filter((pad) => pad.number.trim().length === 0);
  const polygonIssues = footprint.pads.filter(
    (pad) => pad.shape === "polygon" && pad.polygon.length < 3,
  );
  const slotPads = footprint.pads.filter(
    (pad) => pad.holeWidth > 0 && pad.holeHeight > pad.holeWidth + 0.001,
  );
  const numbering = padNumbering(footprint.pads);
  const holeDiameters = [
    ...new Set(footprint.holes.map((hole) => hole.diameter.toFixed(2))),
  ].join(" / ");
  const checks: ConversionCheck[] = [
    check(
      "pin-count",
      footprint.holes.length === 0
        ? `${footprint.pads.length} 个引脚`
        : `${footprint.pads.length} 个引脚，另有 ${footprint.holes.length} 个机械孔`,
      footprint.holes.length === 0
        ? "源数据中的引脚和机械焊盘均已识别"
        : "机械孔不作为引脚（Allegro 的 pad 即 pin，多一个就会让 netrev 报 extra pin），只在 BOARD GEOMETRY/OUTLINE 画圆保留孔位",
      footprint.pads.length > 0 ? "pass" : "error",
    ),
    check(
      "pin-numbering",
      numbering.mixed
        ? "引脚号混用了字母与数字"
        : numbering.placeholders.length > 0
          ? "存在自动编号的焊盘"
          : "引脚编号格式一致",
      numbering.mixed
        ? `${numbering.samples.join(", ")} 与纯数字编号并存；Allegro 按引脚号逐一对齐，原理图符号必须与之完全一致，否则 netrev 报 extra pin / missing pin`
        : numbering.placeholders.length > 0
          ? `${numbering.placeholders.slice(0, 6).join(", ")} 来自无编号焊盘；这类焊盘通常不是电气引脚，若原理图没有同号引脚，netrev 会报 extra pin`
          : "全部为数字编号，与常规符号编号习惯一致",
      numbering.mixed || numbering.placeholders.length > 0 ? "warning" : "pass",
    ),
    check(
      "pin-numbers",
      "引脚编号无重复",
      duplicates.length === 0 ? "编号唯一" : `重复编号：${duplicates.join(", ")}`,
      duplicates.length === 0 ? "pass" : "error",
    ),
    check(
      "pad-dimensions",
      "焊盘尺寸有效",
      invalidPads.length === 0 ? "未发现零尺寸、负尺寸或无效坐标" : "存在无效焊盘尺寸",
      invalidPads.length === 0 ? "pass" : "error",
    ),
    check(
      "solder-mask",
      "阻焊开窗有效",
      "按铜焊盘外扩 0.05 mm 生成，通孔双面开窗",
      "pass",
    ),
    check(
      "paste-mask",
      "钢网开口有效",
      hasLargePastePad(footprint.pads)
        ? "大面积焊盘采用 70% 开口率，投产前建议结合钢网厚度确认"
        : "普通贴片焊盘采用 100% 开口率",
      hasLargePastePad(footprint.pads) ? "warning" : "pass",
    ),
    check(
      "polygon",
      "异形焊盘可转换",
      polygonIssues.length === 0 ? "异形焊盘轮廓完整" : "存在不完整的异形焊盘轮廓",
      polygonIssues.length === 0 ? "pass" : "error",
    ),
    check(
      "slot",
      slotPads.length > 0 ? "槽孔需生产确认" : "孔定义有效",
      slotPads.length > 0
        ? `已保留 ${slotPads.length} 个槽孔的尺寸和方向`
        : "圆孔和镀铜属性有效",
      slotPads.length > 0 ? "warning" : "pass",
    ),
    check(
      "mechanical-hole",
      footprint.holes.length === 0 ? "无机械孔" : `${footprint.holes.length} 个机械孔保留孔位`,
      footprint.holes.length === 0
        ? "源数据中没有无编号机械孔"
        : `孔径 ${holeDiameters} mm；已在 BOARD GEOMETRY/OUTLINE 画圆保留孔位（可机械定位），未生成引脚。坐标见库目录 MECHANICAL-HOLES.txt`,
      footprint.holes.length === 0 ? "pass" : "warning",
    ),
  ];

  const errors: string[] = [];
  if (missingNumbers.length > 0) {
    errors.push("one or more pads have no number");
  }
  if (duplicates.length > 0) {
    errors.push(`duplicate pad numbers: ${duplicates.join(", ")}`);
  }
  if (invalidPads.length > 0) {
    errors.push("one or more pads have invalid geometry");
  }
  if (polygonIssues.length > 0) {
    errors.push("one or more polygon pads have fewer than three points");
  }
  if (errors.length > 0) {
    throw new FootprintValidationError(footprint.info.lcscId, errors);
  }
  return checks;
};

export const createConversionPlan = (footprint: NormalizedFootprint): ConversionPlan => {
  const checks = validateFootprint(footprint);
  const padstackNames = new Set(footprint.pads.map((pad) => derivePadstackName(pad)));
  return ConversionPlanSchema.parse({
    footprint,
    checks,
    padstackCount: padstackNames.size,
    solderMaskExpansionMm: 0.05,
    pasteAreaRatio: hasLargePastePad(footprint.pads) ? 0.7 : 1,
  });
};
