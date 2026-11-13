# 故障判定顺序

按这个顺序查，能少走大半弯路。

## 1. `check` 报 duplicate 脚号

先看表里有没有同一个脚写了两遍，再看是不是 **`side: bottom/top` 的脚被算进了左右列**。
上下引脚由 `placeVertical` 单独摆，如果它同时出现在左右分列的池子里，就会摆两次。
当前 `table.ts` 已把 `top/bottom` 从左右池子里排除；自己改布局时别破坏这条。

## 2. `check` 报 overlap，且总在最后一两行

本体高度不够：竖排（bottom）名字从本体下边往内长，会压到最下面那个横排脚。
两条出路：本体加高，或者把机械脚挪到 `right`（**推荐**，连接器符号的惯例就是侧边）。

## 3. `check` 报 off-grid

坐标不是 10 的倍数。用 `table` 重新生成，不要手改 spec 里的零头。
手动微调后必须重跑 `check`；`write` 出口虽然会吸附，但整排平移可能把两个脚推到同一格。

## 4. `write` 报"库被 Capture 占用"

有 `<库名>lck` 且 `Capture.exe` 在跑。**先在 Capture 里关掉该库**。
残留锁（锁文件在但进程不在）CLI 会自动忽略，不会拦你。

## 5. `write` 成功但 `verify` 说"回读不到器件（0 个 Package）"

先看导出 XML 有没有内容：

```bash
ls -la <out>/<器件>.readback.xml
grep -c "<Package>" <out>/<器件>.readback.xml
```

- XML 是 0 字节 → `XMATIC_OLB2XML` 失败，通常是 `orDb_Dll_Tcl64.dll` 没加载（看 `--bin` 指对了没）
- XML 有内容但解析出 0 个 Package → 解析器问题。Cadence 导出的 `<Defn .../>` 绝大多数是
  **自闭合**，只按 `</Defn>` 找会一个都取不到。`olb-xml.ts` 的 `blocks()` 已处理自闭合，
  自己改解析逻辑时别退回成只匹配成对标签。

## 6. `verify` 的 diff 里全是坐标差异

说明写库出口的吸附改了坐标（`alignPinEndsToGrid`）。两种处理：

- 正常：spec 里本来就有半格坐标，吸附是预期的 —— 把 spec 也改成吸附后的值
- 异常：整段被平移了，通常是某个脚的余数与同排其他脚不一致，导致整段挪不动、逐排挪

## 7. 前图与后图不一样

可能有用的三种：

1. 本体填充：`filled: false` 写出后回读成 `fillStyle="1"`（Capture 默认填充）。`table` 现在直接给 `filled: true`
2. 折线：一条 polyline 写库时被拆成多条 `<Line>`，回读会按端点重新拼接；拼不上就变成多条短线
3. 注释文本：`loc` 不在框的最小角时，Capture 会按横排重算包围盒，竖排丢失

## 8. Capture 里打开符号，名字还是只有脚号

`<IsPinNamesVisible>` 在段上是 1，但每个脚的 `SymbolPinScalar.name` 为空 ——
名字存在 `name` 属性里，不是脚号。`table` 生成时已填；手写 spec 时注意 `name` 不能是空串
（空串会被 Capture 换成 `$PIN0`）。

## 附：两个写代码时踩过的坑

- **块注释里不能出现 `*/`**。`/** 找 tools/bin 与 */tools/bin … */` 会让注释提前结束，
  TS 报一堆莫名其妙的 `Module declaration names may only use quoted strings`。
- **模板字符串里写 Tcl，`$` 必须转义成 `\$`**。`$::e2aStatusPath` 直接是语法错误。
