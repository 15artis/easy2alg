# Capture 符号的实测口径

这些数字不是猜的：来自把本机 `EASY2ALG.OLB` 反复导出、改、导回、再导入 Capture 截图比对。
改 `src/cli/render.ts` / `src/cli/table.ts` / `src/shared/symbol-labels.ts` 之前先读这一页。

## 坐标

| 项 | 值 | 备注 |
|---|---|---|
| 单位 | 1 = 10 mil | `.olb` 里坐标是整数，即 10 mil 的倍数 |
| 引脚网格 | 10 单位 | 两端都必须落格，否则原理图里抓不到线 |
| 本体边长 | 取 10 的倍数 | 边落半格同样要手动补 |

写库出口会再走一遍 `alignPinEndsToGrid` + `alignBodyToGrid`（见 `capture-olb.ts`），
所以 spec 里的小数会被吸附 —— 但**吸附是整排平移**，可能把相邻脚挤到一起。
在 spec 里就把坐标写成 10 的倍数，别指望出口兜底。

## 引脚

| 项 | 值 |
|---|---|
| 长度 | 20 / 30（10 的倍数） |
| 本体端 | `body`，必须贴在本体边上（落在边内侧 >1 单位会被 `check` 判 geometry） |
| 连接端 | `connection`，Capture 的 hotpt |
| 名字位置 | 本体内侧，从边内缩 5 单位起排 |
| 脚号位置 | 本体外侧，紧贴边（内缩 5 单位） |
| 字宽 | 4.5 单位/字符（等宽，`SYMBOL_PIN_CHAR_WIDTH`） |
| 字号 | 9（`SYMBOL_PIN_FONT`） |

`pinSideOf` 判方向：比较 `body - connection` 的 dx/dy，取绝对值大的那轴；
dx ≥ 0 为 `left`，否则 `right`；dy ≥ 0 为 `top`，否则 `bottom`。

## 电气类型（`SymbolPinScalar` 的 `type`）

| 值 | Capture 类型 | 隐式命名 | 用途 |
|---|---|---|---|
| 4 | Passive | 否 | **电源、地、固定脚一律用这个** |
| 3 | Power | **是**，引脚名直接成为网络别名 | 不要用，会触发 ORCAP-1589 |

`power` 型引脚在 Capture 里等价于一个全局网络：引脚叫什么，连到它的网络就多一个同名别名。
接上 `GND` 电源符号后同一网络出现 `GND_77` + `GND` 两个名字，DRC 就报
`WARNING(ORCAP-1589): Net has two or more aliases`。

符号外观与 `passive` 完全一致，差别只在网络命名与 ERC 行为，所以没有任何理由用 `power`。

## 标签显示规则

- `name` 与 `number` **完全相同**时，只画一个（`pinLabelVisible`）—— 否则每个脚画两遍
- 整段所有脚都 `name === number` 时，写库会用 `<IsPinNamesVisible val="0"/>` 整段关名字
  （逐脚的 `IsNumberVisible=0` 在这台 Capture 上不生效）
- 段内有上/下引脚时 `IsPinNamesRotated` 必须为 1，否则竖排名字被横着画、糊成一片
- 竖排名字从本体上/下边**向本体内侧**长，占的空间是 `名字宽 × 8` 的竖向长条

## 注释文本（CommentText）

- `at` = 基线左端；`locX/locY` 必须写**框的最小角**（否则竖排会被按横排重算，丢旋转）
- 字墨高 = `round(字高 × 0.64)`，框高 = `round(字高 × 1.556)`
- 旋转靠 `TextFont.escapement`（0.1°，900 = 90°），不是 `orientation`

## 写库语义（XMATIC_XML2OLB）

| mode | 目标存在 | 行为 |
|---|---|---|
| 0 | 否 | 按给定路径新建 |
| 0 | 是 | **静默改名**（`t.OLB` → `t1.OLB`） |
| 1 | 是 | 打开并覆盖同名器件，自动留 `<器件>_0.OBK` |

- 根节点 `<Defn name="..."/>` 必须是目标 .olb 的**绝对路径**，导入器按它定位
- `<Package>` 的 `alphabeticNumbering`：多段 = 1，单段 = 2
- 多段时 `LibPart` 的 `CellName` 是 `<Package名><A|B|C…>`，单段时两者相同
- 引脚号在 `<PhysicalPart>/<PinNumber>`，`position` 是 `NormalView` 里的数组下标 ——
  **必须先 `sortPinsByNumber` 再写**，否则名字与脚号整体错位

## 工具链

`tclsh.exe` + `orDb_Dll_Tcl<nn>.dll`（17.4 是 Tcl64，新版本可能换号），都在
`<安装根>/tools/bin`。定位优先级：`--bin` > `E2A_CADENCE_BIN` > 已知布局。
不需要拉起 Capture GUI。
