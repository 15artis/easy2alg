---
name: easy2alg-symbol
description: 不打开 Cadence Capture，用命令行读取、修改、新建 .olb 原理图符号（引脚名 / 脚号 / 位置 / 本体 / 标签可见性）。先出图再写库，写完回读再出图比对，用两张 PNG 作为验收依据。适用于「符号只有脚号没有名字」「名字被截断」「引脚不在网格上接不上线」「批量重建连接器符号」这类需求。
---

# easy2alg 符号命令行

改原理图符号不需要开 Capture。整条链路是 `引脚表 → spec.json → .olb`，两端各出一张 PNG。

本文件内嵌在 `symcli` 里，随时可以取回。两种入口等价，**装在 exe 里时不需要 Node**：

| 场景 | 调用方式 |
|---|---|
| 开发仓库 | `node out/cli/symcli.mjs <命令>` |
| 安装版 | `"<安装目录>\Easy2ALG.exe" --symcli <命令>`（内部用 exe 自身作 Node 运行时） |

```bash
symcli skill                      # 打印本文件
symcli skill list                 # 列出全部篇目
symcli skill references/capture-rules.md   # 打印某一篇
symcli skill --out ./rules        # 落成 SKILL.md + references/
```

所以换电脑只需带 exe（或一个 `symcli.mjs`），规则不用另找。

## 硬规则（违反会产出打不开或画歪的库）

1. **写库前必须出图并看图**。Capture 不会因为标签重叠、引脚落半格而报错，它只是默默画歪。
2. **写库后必须回读再出图**。`verify` 会把 .olb 导回来重新解析，与 spec 逐脚比对，并画 `post` 图。前图与后图应逐像素一致（仅有标题 `pre`/`post` 的差别）。
3. **不改 .olb 二进制，也不手改导出的 XML**。改 CSV 或 spec.json，让 CLI 生成 XML。
4. **坐标 1 单位 = 10 mil**，引脚两端必须落在 10 单位网格上，否则 Capture 原理图里接不上线。
5. **写库前确认 Capture 没开着这个库**。有锁文件且 `Capture.exe` 在跑时 CLI 会拒写；`--force` 只能在明确知道后果时用（写后要在 Capture 里重新载入）。

## 命令

CLI 位置：开发仓库是 `<repo>/out/cli/symcli.mjs`（未构建先跑 `npm run cli:build`）；
安装版在 `<安装目录>/resources/cli/symcli.mjs`，由 `Easy2ALG.exe --symcli` 直接调用。

```bash
# 一键闭环（推荐）：表 → 检查 → pre 图 → 写库 → 回读 → post 图 → 逐脚比对
node out/cli/symcli.mjs all pins.csv --name M2_NGFF_B_KEY --ref J \
     --fp "M2-NGFF-B-67P" --olb D:/lib/TEST.OLB --out ./build

# 分步
node out/cli/symcli.mjs table pins.csv --name X --ref U -o spec.json   # 表 → spec
node out/cli/symcli.mjs check spec.json                                # 栅格/重叠/超宽/重号
node out/cli/symcli.mjs render spec.json --out . --stage pre --scale 3 # 出 PNG+SVG
node out/cli/symcli.mjs write spec.json --olb lib.OLB [--force]        # 写库（自动 .bak）
node out/cli/symcli.mjs dump lib.OLB --part X -o dumped.json           # 库 → spec
node out/cli/symcli.mjs verify spec.json --olb lib.OLB --out .         # 回读+diff+post 图
node out/cli/symcli.mjs skill [名称] [--out 目录]                       # 取规则文本
```

常用可选参数：`--left N` 固定左列脚数、`--skip 12-19` 跳过缺口、`--legend legend.txt` 加本体注释块。

退出码：`0` 通过，`1` 有致命问题 / 写入失败 / 回读有差异，`2` 参数或环境问题。
**看到 `1` 就不要继续往下写库**。

## 第一次在一台新电脑上用

**只用安装版时只需要一样：`Easy2ALG.exe`。** 规则与 Node 运行时都在 exe 里，
`--symcli` 会把自己当 Node 跑 `resources/cli/symcli.mjs`。

从源码跑才需要下面三样：

| 依赖 | 检查方式 | 缺失时 |
|---|---|---|
| Node ≥ 18 | `node -v` | 装 Node LTS（或用安装版 `--symcli`） |
| CLI 构建产物 | `out/cli/symcli.mjs` 是否存在 | `npm install && npm run cli:build` |
| Cadence `tools/bin` | 内有 `tclsh.exe` + `orDb_Dll_Tcl64.dll` | 用 `--bin "D:/.../tools/bin"` 指定 |

CLI 会自己扫各盘符下的 `Cadence` / `cadence` / `Program Files/Cadence` 找 `SPB_17.4` 一类目录；
装到非标准位置时一律显式给 `--bin`，不要去改代码。

`out/` 被 `.gitignore` 忽略，所以 **clone 下来必须先 `npm run cli:build`**。

## 引脚表格式

CSV，首行表头，列名可以是英文或中文：

| pin | name | side | type | note |
|---|---|---|---|---|
| 1 | CONFIG_3 | | passive | 模块侧编码接口类型 |
| 41 | SATA_B+ | | bidirectional | 主机 RX+ |
| 76 | GND | right | passive | 座子固定脚 |

- `pin` / `引脚` / `脚号`：脚号，任意字符串（`1`、`G1`、`A5`）
- `name` / `符号名` / `引脚名`：**画在符号里的名字**，必须 ASCII（Capture 不画中文）
- `side` / `位置`（可选）：`left` / `right` / `top` / `bottom`，留空自动左右均分
- `type` / `类型`（可选）：`input` `output` `bidirectional` `passive` `power` `openCollector` `openEmitter` `tristate`，也认中文「电源/地/双向/输入/输出」

  **电源脚和地脚一律写 `passive`，不要写 `power`。** Capture 会把 `power` 类型引脚的**引脚名当成隐式全局网络名**，接上 GND/VCC 电源符号后同一网络就有了两个别名，DRC 直接报：

  ```
  WARNING(ORCAP-1589): Net has two or more aliases that might lead to a short.
  J1704,GND_77 GND_77 GND
  ```

  改成 `passive` 后引脚只参与连线、不参与隐式命名，网络上只剩电源符号给的一个名字。符号外观完全不变（Capture 不为这两种类型画不同形状），受影响的只有 DRC 和网络命名。
- `note` / `功能`（可选）：只进 `sourceJson` 留档，不进球

**重名引脚自动拼脚号**：表里可以放心把 11 个脚都写成 `GND`、5 个都写成 `3V3`，
`table` 会输出 `GND_3 / GND_5 / GND_11 …`、`3V3_2 / 3V3_4 …`（与 easy2alg GUI 的
`dedupePinNames` 同一条规则）。**不要自己在表里编名字**，否则重复时会被二次拼号。

排布规则（自动，不要手填坐标）：

- 按脚号自然序（1、2、10、75、G1），左右各一半，间距固定 10 单位
- 引脚长 30，两端都落 10 网格
- 本体宽 = 左右最长名字（4.5 单位/字符）+ 各 5 单位留白 + 20 中缝，向上取 20 的倍数
- 本体高 = 较长一侧脚数 × 10 + 上下各 10
- **脚号缺口**（如 M.2 Key B 的 12–19 物理不存在）直接不出现在表里，或用 `--skip 12-19`

## 本体注释块（`--legend`）

符号里要放"哪个协议用哪几个脚"这类说明时，用 `--legend legend.txt`，每行一条，ASCII：

```bash
node out/cli/symcli.mjs table pins.csv --name X --ref J --legend legend.txt -o spec.json
```

- 文本写进 OLB 的 `CommentText`，随符号一起显示在原理图上；区域在**本体中缝**，左右引脚名各占一边，互不重叠。
- 中缝放不下时会自动加宽本体（宽 = 左名宽 + 注释宽 + 右名宽 + 两道 20 中缝，向上取 20 的倍数）。
- 字号 6、行距 12，比引脚名小一号；文本会垂直居中。
- **注释不要超过 20 行、单行不要超过 26 字符**，否则本体宽高比会明显失衡。
- 中文不行（Capture 的 stroke 字体画不了），只能 `A-Z 0-9 _ + - # / ( ) =` 和空格。

## AI 最容易做错的六件事

1. **把上下引脚（`side: bottom`）和左右列混用**。竖排名字是从本体内侧往上长的，会撞上最后一行横排名字。连接器的机械脚（M.2 座子的 76/77）直接给 `right`，不要给 `bottom`。
2. **本体太窄导致名字溢出**。一个字符占 4.5 单位，`W_DISABLE1#`（11 字符）= 49.5 单位；本体宽 40 放不下任何长名字。`check` 会报 `overflow`。
3. **名字写成中文或带空格**。Capture 用的是它自己的 stroke 字体，中文会变成 `?`。名字只用 `A-Z 0-9 _ + - # /`。
4. **手改 spec.json 里的坐标去微调**。可以改，但**改完必须重跑 check + render**；坐标不是 10 的倍数就是一颗定时炸弹。要批量改就改 CSV 重新 `table`。
5. **以为改了 spec 就改了库**。`render`/`check` 只读 spec，不碰库；只有 `write` 会写盘。写盘前会留 `<库>.<时间戳>.bak`，另有 XMATIC 自己的 `.OBK`（只保留一版）。
6. **把电源/地脚写成 `power` 型**。会触发 `ORCAP-1589 网络有两个以上别名`。全部用 `passive`，见「引脚表格式」那节。

## 出图怎么读

- 蓝框 = 本体，红线 = 引脚，深红小字 = 脚号，黑字 = 引脚名
- 红框 = 标签重叠（致命），红圈 = 引脚端点不在网格（致命），橙虚线 = 名字超出本体
- 标题给出：符号名 / 位号 / 段数 / 脚数 / 检查结论 / `pre`|`post`
- **`pre` 与 `post` 必须一致**。不一致就是写库或回读出了问题，先查 `verify` 的 diff 列表。

## 参考

- `references/capture-rules.md` —— 坐标、引脚、标签落点的实测口径（改渲染或布局前必读）
- `references/troubleshooting.md` —— 写库失败的常见原因与判定顺序
