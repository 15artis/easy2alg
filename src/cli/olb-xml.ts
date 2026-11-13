import type {
  NormalizedSymbol,
  NormalizedSymbolPin,
  NormalizedSymbolSection,
  NormalizedSymbolShape,
  Point,
  SymbolPinType,
} from "../shared/schemas";

/**
 * `.olb` 导出的 XML → `NormalizedSymbol`（反解析）。
 *
 * 存在的意义只有一个：**证明磁盘上的库真的被改成了想要的样子**。
 * 只比对"我发出的 XML"是自证；把 .olb 导回来重新解析、再画一张图，才是闭环。
 *
 * 不引 XML 库：Cadence 导出的结构极其规整（元素单层嵌套、属性全双引号），
 * 用「按标签切块 + 精确属性正则」比拉一个 DOM 解析器更省依赖，也更容易在
 * 出错时定位到具体元素。
 */

const PIN_TYPE_BY_CODE: Readonly<Record<number, SymbolPinType>> = {
  0: "input",
  1: "bidirectional",
  2: "output",
  3: "openCollector",
  4: "passive",
  5: "tristate",
  6: "openEmitter",
  7: "power",
};

/**
 * 取一个块内的所有 `<tag ...>`，**同时支持自闭合**。
 *
 * Cadence 导出的属性元素绝大多数是 `<Defn .../>` 自闭合（Package 的 Defn、
 * Rect 的 Defn、PinNumber 的 Defn 全都是），只按 `</tag>` 找会一个都取不到 ——
 * 最初就是踩在这里：整个库解析出 0 个 Package。这里先看标签自己的 `>` 前
 * 是不是 `/`，是就直接收下这一段。
 */
const blocks = (source: string, tag: string): string[] => {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const result: string[] = [];
  let cursor = 0;
  for (;;) {
    const start = source.indexOf(open, cursor);
    if (start < 0) {
      return result;
    }
    // 防止 `<Package` 命中 `<PackageFoo`
    const boundary = source[start + open.length];
    if (boundary !== undefined && !"> \t\r\n/".includes(boundary)) {
      cursor = start + open.length;
      continue;
    }
    const tagEnd = source.indexOf(">", start);
    if (tagEnd < 0) {
      return result;
    }
    if (source[tagEnd - 1] === "/") {
      result.push(source.slice(start, tagEnd + 1));
      cursor = tagEnd + 1;
      continue;
    }
    const end = source.indexOf(close, tagEnd);
    if (end < 0) {
      return result;
    }
    result.push(source.slice(start, end + close.length));
    cursor = end + close.length;
  }
};

/** 精确属性读取：`name="x"` 不会误命中 `CellName="x"` 或 `PropName=`。 */
const attr = (block: string, name: string): string | null => {
  const match = new RegExp(`(?:^|[\\s<])${name}="([^"]*)"`).exec(block);
  return match === null ? null : match[1];
};

const numAttr = (block: string, name: string, fallback = 0): number => {
  const raw = attr(block, name);
  if (raw === null || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

/** `<Defn val="1"/>` 这类单值子元素。 */
const defnVal = (block: string, tag: string): string | null => {
  const inner = blocks(block, tag)[0];
  return inner === undefined ? null : attr(inner, "val");
};

type Segment = { readonly a: Point; readonly b: Point; readonly closed: boolean };

const samePoint = (left: Point, right: Point): boolean =>
  Math.abs(left.x - right.x) < 1e-6 && Math.abs(left.y - right.y) < 1e-6;

/**
 * 把首尾相接的 `<Line>` 串成折线。
 *
 * 写库时一条折线被展开成一串 Line（OLB 没有 polyline 图元），原样反解析会得到
 * 几十条 2 点线段 —— 几何一样，但 dump 出来的 spec 与输入差得远，diff 就没法看了。
 * 这里按端点连通性贪心拼接，闭合成环的标记 `closed`。
 */
const joinSegments = (segments: readonly Segment[]): NormalizedSymbolShape[] => {
  const unused = segments.map((segment) => ({ ...segment, a: { ...segment.a }, b: { ...segment.b } }));
  const result: NormalizedSymbolShape[] = [];

  const take = (point: Point): { index: number; reversed: boolean } | null => {
    for (let index = 0; index < unused.length; index += 1) {
      if (samePoint(unused[index].a, point)) {
        return { index, reversed: false };
      }
      if (samePoint(unused[index].b, point)) {
        return { index, reversed: true };
      }
    }
    return null;
  };

  while (unused.length > 0) {
    const seed = unused.shift();
    if (seed === undefined) {
      break;
    }
    const points: Point[] = [{ ...seed.a }, { ...seed.b }];
    let closed = false;
    for (;;) {
      const tail = points[points.length - 1];
      const next = take(tail);
      if (next === null) {
        break;
      }
      const [segment] = unused.splice(next.index, 1);
      const end = next.reversed ? segment.a : segment.b;
      if (samePoint(end, points[0]) && points.length >= 3) {
        closed = true;
        break;
      }
      points.push({ ...end });
    }
    result.push(points.length === 2 ? { kind: "polyline", points, closed: false } : { kind: "polyline", points, closed });
  }
  return result;
};

/** CommentText 的 `x1/y1` 是**框的最小角**；`at` 是基线左端，按写库时的同一套规则反推。 */
const commentAt = (
  box: { readonly x1: number; readonly x2: number; readonly y1: number; readonly y2: number },
  rotation: number,
  height: number,
): Point => {
  const cap = Math.round(height * 0.64);
  const quarter = ((Math.round(rotation / 90) % 4) + 4) % 4;
  if (quarter === 1) {
    return { x: box.x1 + cap, y: box.y2 };
  }
  if (quarter === 2) {
    return { x: box.x2, y: box.y1 };
  }
  if (quarter === 3) {
    return { x: box.x1, y: box.y1 };
  }
  return { x: box.x1, y: box.y1 + cap };
};

const parseSection = (libPart: string, name: string, numbersByPosition: readonly string[]): NormalizedSymbolSection => {
  const view = blocks(libPart, "NormalView")[0] ?? "";
  const shapes: NormalizedSymbolShape[] = [];
  const lines: Segment[] = [];

  for (const rect of blocks(view, "Rect")) {
    const defn = blocks(rect, "Defn")[0] ?? "";
    const x1 = numAttr(defn, "x1");
    const x2 = numAttr(defn, "x2");
    const y1 = numAttr(defn, "y1");
    const y2 = numAttr(defn, "y2");
    const fillStyle = numAttr(defn, "fillStyle", 0);
    shapes.push({
      kind: "rect",
      min: { x: Math.min(x1, x2), y: Math.min(y1, y2) },
      max: { x: Math.max(x1, x2), y: Math.max(y1, y2) },
      cornerRadius: 0,
      filled: fillStyle !== 0,
      lineStyle: numAttr(defn, "lineStyle", 0),
      lineWidth: numAttr(defn, "lineWidth", 0),
    });
  }

  for (const line of blocks(view, "Line")) {
    const defn = blocks(line, "Defn")[0] ?? "";
    const a = { x: numAttr(defn, "x1"), y: numAttr(defn, "y1") };
    const b = { x: numAttr(defn, "x2"), y: numAttr(defn, "y2") };
    if (samePoint(a, b)) {
      continue;
    }
    lines.push({ a, b, closed: false });
  }

  for (const comment of blocks(view, "CommentText")) {
    const defn = blocks(comment, "Defn")[0] ?? "";
    const text = attr(defn, "name") ?? "";
    const font = blocks(comment, "TextFont")[0] ?? "";
    const fontDefn = blocks(font, "Defn")[0] ?? "";
    const escapement = numAttr(fontDefn, "escapement", 0);
    const orientation = numAttr(fontDefn, "orientation", 0);
    const rotation = escapement !== 0 ? escapement / 10 : orientation;
    const height = Math.abs(numAttr(fontDefn, "height", 8)) || 8;
    const weight = numAttr(fontDefn, "weight", 400);
    const italic = numAttr(fontDefn, "italic", 0) !== 0;
    const box = {
      x1: numAttr(defn, "x1"),
      x2: numAttr(defn, "x2"),
      y1: numAttr(defn, "y1"),
      y2: numAttr(defn, "y2"),
    };
    shapes.push({
      kind: "text",
      text,
      at: commentAt(box, rotation, height),
      rotation,
      height,
      ...(weight >= 700 ? { bold: true } : {}),
      ...(italic ? { italic: true } : {}),
    });
  }

  shapes.push(...joinSegments(lines));

  const pins: NormalizedSymbolPin[] = [];
  for (const pinBlock of blocks(view, "SymbolPinScalar")) {
    const defn = blocks(pinBlock, "Defn")[0] ?? "";
    const position = numAttr(defn, "position", 0);
    const number = numbersByPosition[position] ?? String(position + 1);
    const typeCode = numAttr(defn, "type", 4);
    pins.push({
      name: attr(defn, "name") ?? "",
      number,
      connection: { x: numAttr(defn, "hotptX"), y: numAttr(defn, "hotptY") },
      body: { x: numAttr(defn, "startX"), y: numAttr(defn, "startY") },
      length: Math.hypot(
        numAttr(defn, "hotptX") - numAttr(defn, "startX"),
        numAttr(defn, "hotptY") - numAttr(defn, "startY"),
      ),
      type: PIN_TYPE_BY_CODE[typeCode] ?? "passive",
      visible: defnVal(pinBlock, "IsNumberVisible") !== "0",
    });
  }

  const bounds = pins.reduce(
    (box, pin) => ({
      minX: Math.min(box.minX, pin.connection.x, pin.body.x),
      minY: Math.min(box.minY, pin.connection.y, pin.body.y),
      maxX: Math.max(box.maxX, pin.connection.x, pin.body.x),
      maxY: Math.max(box.maxY, pin.connection.y, pin.body.y),
    }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
  );
  const bodyBox = shapes.reduce(
    (box, shape) => {
      if (shape.kind === "rect") {
        return {
          minX: Math.min(box.minX, shape.min.x, shape.max.x),
          minY: Math.min(box.minY, shape.min.y, shape.max.y),
          maxX: Math.max(box.maxX, shape.min.x, shape.max.x),
          maxY: Math.max(box.maxY, shape.min.y, shape.max.y),
        };
      }
      if (shape.kind === "polyline") {
        return shape.points.reduce(
          (inner, point) => ({
            minX: Math.min(inner.minX, point.x),
            minY: Math.min(inner.minY, point.y),
            maxX: Math.max(inner.maxX, point.x),
            maxY: Math.max(inner.maxY, point.y),
          }),
          box,
        );
      }
      return box;
    },
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
  );

  return {
    name,
    bounds: {
      minX: Number.isFinite(bounds.minX) ? bounds.minX : 0,
      minY: Number.isFinite(bounds.minY) ? bounds.minY : 0,
      maxX: Number.isFinite(bounds.maxX) ? bounds.maxX : 0,
      maxY: Number.isFinite(bounds.maxY) ? bounds.maxY : 0,
    },
    pins,
    shapes,
  };
};

export type ParsedLibrary = {
  readonly packages: NormalizedSymbol[];
};

/** 解析整个库 XML，返回所有 Package。 */
export const parseLibraryXml = (xml: string): ParsedLibrary => {
  const packages: NormalizedSymbol[] = [];
  for (const packageBlock of blocks(xml, "Package")) {
    const defn = blocks(packageBlock, "Defn")[0] ?? "";
    const name = attr(defn, "name") ?? "";
    if (name === "") {
      continue;
    }
    const multiSection = numAttr(defn, "isHomogeneous", 1) === 0;
    const sections: NormalizedSymbolSection[] = [];
    for (const libPart of blocks(packageBlock, "LibPart")) {
      const cellDefn = blocks(libPart, "Defn")[0] ?? "";
      const cellName = attr(cellDefn, "CellName") ?? name;
      const numbers = blocks(libPart, "PinNumber")
        .map((block) => {
          const inner = blocks(block, "Defn")[0] ?? "";
          const position = numAttr(inner, "position", -1);
          return { position, number: attr(inner, "number") ?? "" };
        })
        .filter((entry) => entry.position >= 0)
        .sort((left, right) => left.position - right.position)
        .map((entry) => entry.number);
      sections.push(parseSection(libPart, multiSection ? cellName : name, numbers));
    }
    packages.push({
      name,
      refdesPrefix: attr(blocks(packageBlock, "Reference")[0] ?? "", "name") ?? "U",
      pcbFootprint: attr(defn, "pcbFootprint") ?? "",
      sections: sections.length > 0 ? sections : [],
      sourceJson: JSON.stringify({ from: "olb-dump", packages: packages.length + 1 }),
    });
  }
  return { packages };
};

/**
 * 两次 spec 的**几何差异**摘要。
 *
 * 不比 JSON 字符串：dump 回读的图元顺序、折线拆分必然与输入不同，字符串 diff
 * 只会满屏噪音。这里比的是"人真正在意的东西"：每段的脚数、每个脚的号/名/两端坐标。
 */
export type DiffEntry = {
  readonly kind: "pin-missing" | "pin-extra" | "pin-changed" | "count";
  readonly detail: string;
};

export const diffSymbols = (expected: NormalizedSymbol, actual: NormalizedSymbol): DiffEntry[] => {
  const entries: DiffEntry[] = [];
  if (expected.sections.length !== actual.sections.length) {
    entries.push({
      kind: "count",
      detail: `段数：期望 ${expected.sections.length}，实际 ${actual.sections.length}`,
    });
  }
  const count = Math.min(expected.sections.length, actual.sections.length);
  for (let index = 0; index < count; index += 1) {
    const left = expected.sections[index];
    const right = actual.sections[index];
    const key = (pin: NormalizedSymbolPin): string => pin.number;
    const leftMap = new Map(left.pins.map((pin) => [key(pin), pin]));
    const rightMap = new Map(right.pins.map((pin) => [key(pin), pin]));
    if (left.pins.length !== right.pins.length) {
      entries.push({
        kind: "count",
        detail: `${left.name}：脚数 期望 ${left.pins.length}，实际 ${right.pins.length}`,
      });
    }
    for (const [number, pin] of leftMap) {
      const other = rightMap.get(number);
      if (other === undefined) {
        entries.push({ kind: "pin-missing", detail: `${left.name} pin ${number}（${pin.name}）在回读结果里不存在` });
        continue;
      }
      const deltas: string[] = [];
      if (pin.name !== other.name) {
        deltas.push(`名字 "${pin.name}" → "${other.name}"`);
      }
      if (pin.connection.x !== other.connection.x || pin.connection.y !== other.connection.y) {
        deltas.push(
          `连接端 (${pin.connection.x},${pin.connection.y}) → (${other.connection.x},${other.connection.y})`,
        );
      }
      if (pin.body.x !== other.body.x || pin.body.y !== other.body.y) {
        deltas.push(`本体端 (${pin.body.x},${pin.body.y}) → (${other.body.x},${other.body.y})`);
      }
      if (deltas.length > 0) {
        entries.push({ kind: "pin-changed", detail: `${left.name} pin ${number}：${deltas.join("；")}` });
      }
    }
    for (const [number, pin] of rightMap) {
      if (!leftMap.has(number)) {
        entries.push({ kind: "pin-extra", detail: `${left.name} pin ${number}（${pin.name}）是回读后多出来的` });
      }
    }
  }
  return entries;
};
