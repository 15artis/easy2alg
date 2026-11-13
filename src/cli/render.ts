import type {
  NormalizedSymbol,
  NormalizedSymbolPin,
  NormalizedSymbolSection,
  NormalizedSymbolShape,
} from "../shared/schemas";
import {
  SYMBOL_LABEL_HALF,
  SYMBOL_LABEL_OFFSET,
  SYMBOL_PIN_CHAR_WIDTH,
  SYMBOL_PIN_FONT,
  bodyBoxOf,
  boxesOverlap,
  commentTextBox,
  pinLabelShown,
  pinLabelWidth,
  pinNameBox,
  pinNumberBox,
  pinSideOf,
  symbolCapHeight,
  symbolFontHeight,
  symbolTextLines,
  type SymbolBox,
} from "../shared/symbol-labels";

/**
 * 符号渲染器 —— 给「改符号」这件事提供**可视证据**。
 *
 * 为什么要有它：Capture 不会因为标签重叠、引脚落在半格上而报错，它只是把图
 * 画歪。等用户打开 .olb 才发现时，库已经写进去了。所以把「画一遍」变成命令：
 * 写库前先出图，写库后再出图，两张图 + 一份检查清单才是可验收的闭环。
 *
 * 坐标系与 Capture 完全一致（1 单位 = 10 mil，y 轴向下），不做任何缩放换算 ——
 * 图上量到的间距就是 .olb 里的间距。字号、字宽、标签落点全部复用
 * `shared/symbol-labels.ts` 的那一套实测口径，因此「图上没重叠」≈「Capture 里没重叠」。
 *
 * 唯一的视觉偏差：SVG 用 Consolas 画，Capture 用内部 stroke 字体。两者字宽都是
 * 等宽的 0.55 em 量级，这里用 letter-spacing 把 Consolas 的 0.5498 em 压到
 * `SYMBOL_PIN_CHAR_WIDTH`（4.5/字符），让预览宽度与 `pinLabelWidth` 的估算对齐。
 */

export type CheckKind =
  | "overlap"
  | "off-grid"
  | "duplicate"
  | "overflow"
  | "geometry"
  | "label-empty";

export type CheckIssue = {
  readonly kind: CheckKind;
  /** true = 一定会让 Capture 里的图出错，必须修 */
  readonly fatal: boolean;
  readonly detail: string;
};

export type RenderOptions = {
  /** 画辅助网格的步长（世界单位），0 = 不画。默认 10（100 mil） */
  readonly gridStep?: number;
  /** 叠加检查层（重叠红框、未落格红点）。默认开 */
  readonly checks?: boolean;
  /** 图注附加文字（例如 "pre-write / spec.json"） */
  readonly caption?: string;
  /** PNG 倍率：1 世界单位 = scale 像素。默认 3 */
  readonly scale?: number;
  /** 四周留白（世界单位）。默认 24 */
  readonly margin?: number;
};

export type RenderResult = {
  readonly svg: string;
  readonly issues: readonly CheckIssue[];
  /** SVG 的世界坐标尺寸（与 viewBox 同单位） */
  readonly width: number;
  readonly height: number;
};

const COLOR = {
  paper: "#ffffff",
  body: "#1b3f6e",
  pin: "#9d2f1c",
  name: "#1b1b1b",
  number: "#9d2f1c",
  note: "#3a3a3a",
  grid: "#e8eef5",
  gridMajor: "#cddbe9",
  caption: "#24425f",
  fatal: "#d81b1b",
  warn: "#c8791c",
} as const;

/** Consolas 的字符步进（em）。用来把预览字宽压到 Capture 的 4.5/字符。 */
const CONSOLAS_ADVANCE = 0.5498;

const num = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
};

const escapeXml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** 引脚文字的字距补偿：Consolas 0.5498em → Capture 0.5em（4.5 / 9）。 */
const pinLetterSpacing = (fontSize: number): number =>
  (SYMBOL_PIN_CHAR_WIDTH / fontSize - CONSOLAS_ADVANCE) * fontSize;

/**
 * 文本宽度估算：中日韩/全角按 1 em，其余按 Consolas 的 0.55 em。
 *
 * 只用于给标题留够画布宽度 —— 标题被裁掉半句话，图就失去"看一眼就知道改了什么"
 * 的作用。
 */
const estimateTextWidth = (text: string, fontSize: number): number => {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const wide = code >= 0x2e80 && code <= 0x9fff;
    width += (wide ? 1 : CONSOLAS_ADVANCE * 1.02) * fontSize;
  }
  return width;
};

/** 标题太长时按比例缩字号（下限 6），保证整句能放进画布。 */
const fitFontSize = (text: string, available: number, preferred: number, minimum = 6): number => {
  const natural = estimateTextWidth(text, preferred);
  if (natural <= available || natural === 0) {
    return preferred;
  }
  return Math.max(minimum, Math.floor((preferred * available) / natural));
};

const isOnGrid = (value: number, step: number): boolean =>
  Math.abs(value - Math.round(value / step) * step) < 1e-6;

const boxText = (box: SymbolBox): string =>
  `(${num(box.minX)},${num(box.minY)})-(${num(box.maxX)},${num(box.maxY)})`;

/**
 * 检查清单 —— CLI 的 `check` 与图上的红色叠加层共用同一份判定。
 *
 * 只报**能靠几何判定**的问题；"名字不好看""分组不合理"这类留给眼睛看图片。
 */
export const checkSymbol = (symbol: NormalizedSymbol, gridStep = 10): CheckIssue[] => {
  const issues: CheckIssue[] = [];
  const seenNumbers = new Map<string, number>();

  for (const section of symbol.sections) {
    const body = bodyBoxOf(section);
    const labels: { readonly key: string; readonly box: SymbolBox }[] = [];
    const verticalCount = section.pins.filter((pin) => {
      const side = pinSideOf(pin);
      return side === "top" || side === "bottom";
    }).length;

    section.pins.forEach((pin, index) => {
      const side = pinSideOf(pin);

      const previous = seenNumbers.get(pin.number);
      if (previous === undefined) {
        seenNumbers.set(pin.number, 1);
      } else {
        seenNumbers.set(pin.number, previous + 1);
      }

      // ① 两端必须落在 100 mil 网格：落在半格的引脚在 Capture 原理图里接不上线
      for (const [label, point] of [
        ["连接端", pin.connection],
        ["本体端", pin.body],
      ] as const) {
        if (!isOnGrid(point.x, gridStep) || !isOnGrid(point.y, gridStep)) {
          issues.push({
            kind: "off-grid",
            fatal: true,
            detail: `${section.name} pin ${pin.number}（${pin.name}）${label} (${num(point.x)},${num(point.y)}) 不在 ${gridStep} 单位网格上`,
          });
        }
      }

      // ② 本体端要贴在本体边上，否则引脚是"飘"的
      if (
        body.maxX > body.minX &&
        pin.body.x > body.minX + 1 &&
        pin.body.x < body.maxX - 1 &&
        pin.body.y > body.minY + 1 &&
        pin.body.y < body.maxY - 1
      ) {
        issues.push({
          kind: "geometry",
          fatal: true,
          detail: `${section.name} pin ${pin.number}（${pin.name}）本体端落在本体内部 (${num(pin.body.x)},${num(pin.body.y)})，未贴边`,
        });
      }

      // ③ 名字放不进本体：一侧最长名字 + 两侧留白 > 本体宽
      if (pinLabelShown(section, index, "name")) {
        const nameWidth = pinLabelWidth(pin.name);
        const available = body.maxX - body.minX - 2 * SYMBOL_LABEL_OFFSET;
        if (nameWidth > available) {
          issues.push({
            kind: "overflow",
            fatal: false,
            detail: `${section.name} pin ${pin.number} 的名字 "${pin.name}" 宽 ${num(nameWidth)} 单位，本体内部只有 ${num(available)} 单位`,
          });
        }
        labels.push({ key: `#${pin.number} name "${pin.name}"`, box: pinNameBox(pin, body) });
      }
      if (pinLabelShown(section, index, "number")) {
        labels.push({ key: `#${pin.number} number`, box: pinNumberBox(pin, body) });
      }
    });

    // ④ 标签重叠（同侧相邻引脚挤在一起 / 名字压脚号）
    for (let i = 0; i < labels.length; i += 1) {
      for (let j = i + 1; j < labels.length; j += 1) {
        const a = labels[i];
        const b = labels[j];
        if (!boxesOverlap(a.box, b.box)) {
          continue;
        }
        issues.push({
          kind: "overlap",
          fatal: true,
          detail: `${section.name} 标签重叠：${a.key} ${boxText(a.box)} 与 ${b.key} ${boxText(b.box)}`,
        });
      }
    }

    // ⑤ 注释文本压到引脚标签上
    const textShapes = section.shapes.filter((shape) => shape.kind === "text");
    for (const shape of textShapes) {
      const box = commentTextBox(shape as { at: { x: number; y: number }; height: number; text: string; rotation?: number });
      for (const label of labels) {
        if (!boxesOverlap(box, label.box)) {
          continue;
        }
        issues.push({
          kind: "overlap",
          fatal: false,
          detail: `${section.name} 注释文本压住 ${label.key}`,
        });
      }
    }

    // ⑥ 竖排引脚存在时，整段必须开 IsPinNamesRotated，否则名字会被横着画
    if (verticalCount > 0) {
      issues.push({
        kind: "geometry",
        fatal: false,
        detail: `${section.name} 有 ${verticalCount} 个上/下引脚，写库时 IsPinNamesRotated 必须为 1（buildCaptureLibraryXml 已自动处理）`,
      });
    }

    if (!section.shapes.some((shape) => shape.kind === "rect")) {
      issues.push({
        kind: "geometry",
        fatal: false,
        detail: `${section.name} 没有矩形本体，标签避让不会加宽本体`,
      });
    }
  }

  for (const [number, count] of seenNumbers) {
    if (count > 1) {
      issues.push({ kind: "duplicate", fatal: true, detail: `脚号 ${number} 出现 ${count} 次` });
    }
  }

  return issues;
};

type Placed = {
  readonly section: NormalizedSymbolSection;
  readonly dx: number;
  readonly dy: number;
  readonly body: SymbolBox;
};

/** 多段并排：段与段之间留 80 单位，便于一眼分清。 */
const placeSections = (symbol: NormalizedSymbol, gap: number): Placed[] => {
  const placed: Placed[] = [];
  let cursor = 0;
  for (const section of symbol.sections) {
    const body = bodyBoxOf(section);
    placed.push({ section, dx: cursor - body.minX, dy: 0, body });
    cursor += body.maxX - body.minX + gap;
  }
  return placed;
};

const shapeToSvg = (shape: NormalizedSymbolShape, dx: number, dy: number): string => {
  if (shape.hidden === true) {
    return "";
  }
  if (shape.kind === "rect") {
    const x = Math.min(shape.min.x, shape.max.x) + dx;
    const y = Math.min(shape.min.y, shape.max.y) + dy;
    const w = Math.abs(shape.max.x - shape.min.x);
    const h = Math.abs(shape.max.y - shape.min.y);
    const rx = shape.cornerRadius > 0 ? num(Math.min(shape.cornerRadius, w / 2, h / 2)) : undefined;
    return `<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}"${rx === undefined ? "" : ` rx="${rx}"`} fill="${shape.filled ? "#eef3fa" : "none"}" stroke="${COLOR.body}" stroke-width="1"/>`;
  }
  if (shape.kind === "polyline") {
    const points = shape.points.map((point) => `${num(point.x + dx)},${num(point.y + dy)}`).join(" ");
    const tag = shape.closed ? "polygon" : "polyline";
    return `<${tag} points="${points}" fill="${shape.closed && shape.body === true ? "#eef3fa" : "none"}" stroke="${COLOR.body}" stroke-width="1"/>`;
  }
  const height = symbolFontHeight(shape.height);
  const cap = symbolCapHeight(height);
  const lines = symbolTextLines(shape.text);
  const step = Math.round(height * 1.556);
  const quarter = Math.round(shape.rotation / 90) % 4;
  const weight = shape.bold === true ? "bold" : "normal";
  const style = shape.italic === true ? "italic" : "normal";
  const body = lines
    .map((line, index) => {
      const at = { x: shape.at.x + dx, y: shape.at.y + dy + index * step };
      // 与 commentTextBox 同口径：at 是基线左端；多行沿 +y 叠
      if (quarter === 1) {
        return `<text x="0" y="0" transform="translate(${num(at.x - cap)},${num(at.y)}) rotate(-90)" font-size="${num(height)}" font-weight="${weight}" font-style="${style}" fill="${COLOR.note}">${escapeXml(line)}</text>`;
      }
      if (quarter === 3) {
        return `<text x="0" y="0" transform="translate(${num(at.x)},${num(at.y + cap)}) rotate(90)" font-size="${num(height)}" font-weight="${weight}" font-style="${style}" fill="${COLOR.note}">${escapeXml(line)}</text>`;
      }
      if (quarter === 2) {
        return `<text x="0" y="0" transform="translate(${num(at.x)},${num(at.y)}) rotate(180)" font-size="${num(height)}" font-weight="${weight}" font-style="${style}" fill="${COLOR.note}">${escapeXml(line)}</text>`;
      }
      // 横排：基线在 at.y，字高向上占 cap
      return `<text x="${num(at.x)}" y="${num(at.y)}" font-size="${num(height)}" font-weight="${weight}" font-style="${style}" fill="${COLOR.note}">${escapeXml(line)}</text>`;
    })
    .join("");
  return body;
};

const pinToSvg = (
  section: NormalizedSymbolSection,
  pin: NormalizedSymbolPin,
  index: number,
  dx: number,
  dy: number,
  body: SymbolBox,
): string => {
  const parts: string[] = [];
  const x1 = pin.connection.x + dx;
  const y1 = pin.connection.y + dy;
  const x2 = pin.body.x + dx;
  const y2 = pin.body.y + dy;
  parts.push(
    `<line x1="${num(x1)}" y1="${num(y1)}" x2="${num(x2)}" y2="${num(y2)}" stroke="${COLOR.pin}" stroke-width="1"/>`,
  );
  // 连接端小圆点：便于看清引脚端点是否落在网格交点上
  parts.push(`<circle cx="${num(x1)}" cy="${num(y1)}" r="1.6" fill="${COLOR.pin}"/>`);

  const spacing = num(pinLetterSpacing(SYMBOL_PIN_FONT));
  const side = pinSideOf(pin);
  const half = SYMBOL_LABEL_HALF;

  if (pinLabelShown(section, index, "number")) {
    const box = pinNumberBox(pin, body);
    const cx = (box.minX + box.maxX) / 2 + dx;
    if (side === "left" || side === "right") {
      // 脚号画在引脚线**上方**：基线取 body.y - 2，字墨占 [y-11, y-2]，
      // 正好落在两条引脚线之间的空档里（间距 10 时相邻脚号不互相压）
      parts.push(
        `<text x="${num(cx)}" y="${num(pin.body.y + dy - 2)}" font-size="${SYMBOL_PIN_FONT}" text-anchor="middle" letter-spacing="${spacing}" fill="${COLOR.number}">${escapeXml(pin.number)}</text>`,
      );
    } else {
      parts.push(
        `<text x="0" y="0" transform="translate(${num(pin.body.x + dx + 3)},${num((box.minY + box.maxY) / 2 + dy)}) rotate(-90)" font-size="${SYMBOL_PIN_FONT}" text-anchor="middle" letter-spacing="${spacing}" fill="${COLOR.number}">${escapeXml(pin.number)}</text>`,
      );
    }
  }

  if (pinLabelShown(section, index, "name")) {
    const box = pinNameBox(pin, body);
    if (side === "left") {
      parts.push(
        `<text x="${num(box.minX + dx)}" y="${num(pin.body.y + dy + 3)}" font-size="${SYMBOL_PIN_FONT}" letter-spacing="${spacing}" fill="${COLOR.name}">${escapeXml(pin.name)}</text>`,
      );
    } else if (side === "right") {
      parts.push(
        `<text x="${num(box.maxX + dx)}" y="${num(pin.body.y + dy + 3)}" font-size="${SYMBOL_PIN_FONT}" text-anchor="end" letter-spacing="${spacing}" fill="${COLOR.name}">${escapeXml(pin.name)}</text>`,
      );
    } else if (side === "bottom") {
      // 从本体下边往内（向上）长
      parts.push(
        `<text x="0" y="0" transform="translate(${num(pin.body.x + dx + 3)},${num(box.maxY + dy)}) rotate(-90)" font-size="${SYMBOL_PIN_FONT}" letter-spacing="${spacing}" fill="${COLOR.name}">${escapeXml(pin.name)}</text>`,
      );
    } else {
      parts.push(
        `<text x="0" y="0" transform="translate(${num(pin.body.x + dx + 3)},${num(box.minY + dy)}) rotate(-90)" font-size="${SYMBOL_PIN_FONT}" text-anchor="end" letter-spacing="${spacing}" fill="${COLOR.name}">${escapeXml(pin.name)}</text>`,
      );
    }
  }
  // 竖直引脚的名字是旋转的，`half` 只用于占位盒，这里不额外画
  void half;
  return parts.join("");
};

export const renderSymbolSvg = (
  symbol: NormalizedSymbol,
  options: RenderOptions = {},
): RenderResult => {
  const gridStep = options.gridStep ?? 10;
  const withChecks = options.checks !== false;
  const margin = options.margin ?? 24;
  const issues = checkSymbol(symbol, gridStep === 0 ? 10 : gridStep);

  const placed = placeSections(symbol, 80);
  // 世界坐标包围盒：本体 + 引脚 + 注释文本
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const item of placed) {
    const box = item.body;
    minX = Math.min(minX, box.minX + item.dx);
    minY = Math.min(minY, box.minY);
    maxX = Math.max(maxX, box.maxX + item.dx);
    maxY = Math.max(maxY, box.maxY);
    for (const pin of item.section.pins) {
      minX = Math.min(minX, pin.connection.x + item.dx, pin.body.x + item.dx);
      maxX = Math.max(maxX, pin.connection.x + item.dx, pin.body.x + item.dx);
      minY = Math.min(minY, pin.connection.y, pin.body.y);
      maxY = Math.max(maxY, pin.connection.y, pin.body.y);
      const nameBox = pinNameBox(pin, box);
      const numberBox = pinNumberBox(pin, box);
      minX = Math.min(minX, nameBox.minX + item.dx, numberBox.minX + item.dx);
      maxX = Math.max(maxX, nameBox.maxX + item.dx, numberBox.maxX + item.dx);
      minY = Math.min(minY, nameBox.minY, numberBox.minY);
      maxY = Math.max(maxY, nameBox.maxY, numberBox.maxY);
    }
    for (const shape of item.section.shapes) {
      if (shape.kind !== "text" || shape.hidden === true) {
        continue;
      }
      const box2 = commentTextBox(shape);
      minX = Math.min(minX, box2.minX + item.dx);
      maxX = Math.max(maxX, box2.maxX + item.dx);
      minY = Math.min(minY, box2.minY);
      maxY = Math.max(maxY, box2.maxY);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 100;
    maxY = 100;
  }

  const captionHeight = 30;
  const offsetX = margin - minX;
  const offsetY = margin + captionHeight - minY;
  const contentWidth = Math.ceil(maxX - minX + margin * 2);
  const height = Math.ceil(maxY - minY + margin * 2 + captionHeight);

  const fatalCount = issues.filter((issue) => issue.fatal).length;
  const warnCount = issues.length - fatalCount;
  const stats = `${symbol.sections.length} 段 / ${symbol.sections.reduce((sum, s) => sum + s.pins.length, 0)} 脚`;
  const caption = [
    symbol.name,
    symbol.refdesPrefix,
    stats,
    fatalCount > 0 ? `${fatalCount} 致命问题` : "检查通过",
    warnCount > 0 ? `${warnCount} 提示` : "",
    options.caption ?? "",
  ]
    .filter((part) => part !== "")
    .join("   ·   ");
  const legend = `1 单位 = 10 mil　网格 ${gridStep === 0 ? "关" : `${gridStep} 单位`}　红框 = 标签重叠　红圈 = 未落格　橙虚线 = 超出本体`;

  // 标题按画布宽度收字号：宁可小一号，也不要让"改了哪个符号"这句话被裁掉
  const available = contentWidth - margin * 2;
  const captionFont = fitFontSize(caption, available, 11);
  const legendFont = fitFontSize(legend, available, 8, 5);
  const width = Math.max(
    contentWidth,
    Math.ceil(
      Math.max(estimateTextWidth(caption, captionFont), estimateTextWidth(legend, legendFont)) +
        margin * 2,
    ),
  );

  const gridLines: string[] = [];
  if (gridStep > 0) {
    const startX = Math.floor(minX / gridStep) * gridStep;
    const startY = Math.floor(minY / gridStep) * gridStep;
    for (let x = startX; x <= maxX + gridStep; x += gridStep) {
      const major = Math.abs(x % (gridStep * 5)) < 1e-6;
      gridLines.push(
        `<line x1="${num(x + offsetX)}" y1="0" x2="${num(x + offsetX)}" y2="${num(height)}" stroke="${major ? COLOR.gridMajor : COLOR.grid}" stroke-width="${major ? 0.8 : 0.5}"/>`,
      );
    }
    for (let y = startY; y <= maxY + gridStep; y += gridStep) {
      const major = Math.abs(y % (gridStep * 5)) < 1e-6;
      gridLines.push(
        `<line x1="0" y1="${num(y + offsetY)}" x2="${num(width)}" y2="${num(y + offsetY)}" stroke="${major ? COLOR.gridMajor : COLOR.grid}" stroke-width="${major ? 0.8 : 0.5}"/>`,
      );
    }
  }

  const drawing: string[] = [];
  for (const item of placed) {
    const g = `translate(${num(item.dx + offsetX)},${num(offsetY)})`;
    const shapes = item.section.shapes.map((shape) => shapeToSvg(shape, 0, 0)).join("");
    const pins = item.section.pins
      .map((pin, index) => pinToSvg(item.section, pin, index, 0, 0, item.body))
      .join("");
    drawing.push(`<g transform="${g}">${shapes}${pins}</g>`);
  }

  const overlay: string[] = [];
  if (withChecks) {
    for (const item of placed) {
      const body = item.body;
      item.section.pins.forEach((pin, index) => {
        // 只标**名字**放不下本体的脚 —— 脚号本来就画在本体外侧，拿它判溢出等于给每个脚都画一个框
        if (pinLabelShown(item.section, index, "name")) {
          const box = pinNameBox(pin, body);
          const overflowsBody = box.maxX > body.maxX + 1 || box.minX < body.minX - 1;
          if (overflowsBody) {
            overlay.push(
              `<rect x="${num(box.minX + item.dx + offsetX)}" y="${num(box.minY + offsetY)}" width="${num(box.maxX - box.minX)}" height="${num(box.maxY - box.minY)}" fill="none" stroke="${COLOR.warn}" stroke-width="0.8" stroke-dasharray="3 2"/>`,
            );
          }
        }
        for (const point of [pin.connection, pin.body]) {
          if (isOnGrid(point.x, gridStep === 0 ? 10 : gridStep) && isOnGrid(point.y, gridStep === 0 ? 10 : gridStep)) {
            continue;
          }
          overlay.push(
            `<circle cx="${num(point.x + item.dx + offsetX)}" cy="${num(point.y + offsetY)}" r="3" fill="none" stroke="${COLOR.fatal}" stroke-width="1.2"/>`,
          );
        }
      });
      // 重叠的标签框逐个描红，图上直接指出"哪两个挤在一起"
      const labels = item.section.pins.flatMap((pin, index) => {
        const boxes: { readonly box: SymbolBox }[] = [];
        if (pinLabelShown(item.section, index, "name")) {
          boxes.push({ box: pinNameBox(pin, body) });
        }
        if (pinLabelShown(item.section, index, "number")) {
          boxes.push({ box: pinNumberBox(pin, body) });
        }
        return boxes;
      });
      for (let i = 0; i < labels.length; i += 1) {
        for (let j = i + 1; j < labels.length; j += 1) {
          const a = labels[i].box;
          const b = labels[j].box;
          if (!boxesOverlap(a, b)) {
            continue;
          }
          for (const box of [a, b]) {
            overlay.push(
              `<rect x="${num(box.minX + item.dx + offsetX)}" y="${num(box.minY + offsetY)}" width="${num(box.maxX - box.minX)}" height="${num(box.maxY - box.minY)}" fill="none" stroke="${COLOR.fatal}" stroke-width="1"/>`,
            );
          }
        }
      }
    }
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="Consolas, 'Courier New', monospace">`,
    `<rect width="${width}" height="${height}" fill="${COLOR.paper}"/>`,
    ...gridLines,
    ...drawing,
    ...overlay,
    `<text x="${num(margin)}" y="${num(margin + captionFont)}" font-size="${captionFont}" fill="${COLOR.caption}" font-weight="bold">${escapeXml(caption)}</text>`,
    `<text x="${num(margin)}" y="${num(margin + captionFont + legendFont + 6)}" font-size="${legendFont}" fill="#7b8a99">${escapeXml(legend)}</text>`,
    `</svg>`,
  ].join("\n");

  return { svg, issues, width, height };
};

/**
 * SVG → PNG。用工程里已有的 sharp（librsvg），不引入浏览器或系统工具。
 *
 * 为什么一定要 PNG：图标检查是**给人和给模型看**的同一份产物 —— 用户看预览面板，
 * 模型用图片识读，两者都吃位图；SVG 只作为可再渲染的中间件保留。
 */
export const svgToPng = async (
  svg: string,
  outPath: string,
  scale = 3,
): Promise<{ width: number; height: number }> => {
  const sharpModule = (await import("sharp")).default;
  // 用 density 而不是 resize：librsvg 按目标 DPI 直接光栅化，线条是矢量清晰的；
  // 先按 72 dpi 出来再放大只会得到一张糊图。
  const info = await sharpModule(Buffer.from(svg, "utf8"), { density: 72 * scale })
    .png()
    .toFile(outPath);
  return { width: info.width, height: info.height };
};
