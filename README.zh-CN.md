# pi-open-tui

[English](./README.md) | **简体中文**

为 [Pi](https://pi.dev) 打造的终端界面扩展，让状态信息、工具输出和日常交互更清晰顺手。

![pi-open-tui 预览](https://raw.githubusercontent.com/OldSuns/pi-open-tui/main/assets/preview_dashboard_1.png)

## 功能一览

- **Pi 顶部信息栏**：一眼看到当前模型、思考等级、工作目录和常用斜杠命令提示
- **自适应双行底栏**：集中展示目录、Git 状态、运行环境、计时器、上下文用量、Token、费用与扩展状态，窄屏自动精简排版
- **圆角边框输入框**：支持块、常亮或闪烁竖线、常亮或闪烁下划线光标，并兼容其他扩展提供的自定义编辑器
- **项目与 Git 感知**：自动识别 50+ 种运行环境，细粒度展示 ahead/behind、已暂存、已修改、未跟踪、stash 与分离 HEAD 状态
- **运行遥测**：任务结束后自动汇总 TPS、首字延迟（TTFT）、总耗时、停顿、Token 明细和综合费率
- **思考预览**：在隐藏思考模式下，模型推理时实时滚动预览最新 1～2 行思考内容
- **精简与极简工具视图**：将工具调用收拢为易读的摘要行并附带编辑/写入语法高亮预览；支持可选的**极简**模式把正文之间的连续中间过程折叠为单行摘要，并可扩展到第三方扩展与 MCP 工具
- **全屏一键复制**：在全屏模式下为代码块、用户消息和输入草稿加上可点击的 `[Copy]` 按钮
- **交互式设置面板**：输入 `/open-tui` 即可实时调整配置，支持中英文界面

## 快速开始

### 环境要求

- Pi **1.6.1** 及以上
- Node.js **22.19.0** 及以上（Pi 的最低要求）
- 支持 UTF-8 和彩色的终端
- 安装 [Nerd Font](https://www.nerdfonts.com/font-downloads) 以获得完整图标体验*（可选，也内置了 Unicode 和 ASCII 模式）*

### 安装

```bash
pi install npm:pi-open-tui
```

如果只想先试用一次：

```bash
pi -e npm:pi-open-tui
```

### 配色主题

在 `/open-tui` 的**外观 → 全局主题**中，「插件主题」提供 Catppuccin Mocha、Catppuccin Latte、Tokyo Night、Nord、Gruvbox Dark、Dracula、Rosé Pine Moon、Everforest Dark、GitHub Light、GitHub Dark 和 One Dark。按 `/` 打开搜索框并按名称筛选，输入时会保留结果列表。按 Enter 浏览筛选结果，再用 ↑/↓ 和 Enter 预览主题。搜索框清空后会自动退出搜索模式。也可以选择其他已安装的 Pi 主题。Esc 会恢复完整列表，再按一次可关闭选择器。确认页默认选中「取消」。**确认应用后会更改整个 Pi 的配色，并替换原有的深浅色自动配对。**

### 字体与图标

想要显示完整的图标，先安装一款 [Nerd Font](https://www.nerdfonts.com/font-downloads)，然后在终端配置里选中它并重启终端。注意，VS Code、Windows Terminal 等终端必须在各自的配置文件里指定字体，仅在系统中安装是不够的。

你可以随时在 `/open-tui` 的 **外观 → 图标** 中切换模式（`auto`、`nerd`、`unicode`、`ascii`）。默认的 `auto` 模式只根据终端环境判断，不会检测本机实际安装了什么字体——如果图标变成方框，切到 `unicode` 即可；如果终端（包括 SSH 客户端）已经配好 Nerd Font，可以直接强制选 `nerd`。

图标风格可独立切换，默认使用「经典」。「极简」在 Nerd 模式下使用 Octicons，在 Unicode 和 ASCII 模式下减少装饰符号。切换时可在设置窗口预览效果。自动识别规则和 Kitty 图标间距调整详见[图标检测与间距](./docs/configuration.md#图标)。

## 配置方式

运行 `/open-tui` 打开交互式设置窗口，涵盖**常规**、**外观**、**底栏**、**运行统计**四个分页，支持中英文切换，并会自动适配终端窗口大小。

- `Tab` / `Shift+Tab` 或 `←` / `→`：切换分页
- `↑` / `↓`：上下移动选项
- `Enter` / `Space`：切换开关或枚举值
- `Esc` / `q`：关闭窗口

配置保存在 Pi 的 agent 目录下的 `open-tui.json` 中（默认 `~/.pi/agent`，设置了 `PI_CODING_AGENT_DIR` 时以环境变量为准）。如果写入磁盘失败，界面会给出提示，且本次改动仅在当前会话生效。若文件无法读取或无法解析为 JSON 对象，扩展会保留原文件。修复后执行 `/reload` 即可。

| 设置项 | `/open-tui` 中的位置 | 默认值 |
| --- | --- | --- |
| 顶栏与界面语言 | 常规 → 界面 | 开启顶栏、English |
| 思考预览 | 常规 → 消息与工具 | 单行 |
| 复制按钮（全屏） | 常规 → 消息与工具 | 开启（仅全屏模式） |
| 工具显示样式 | 常规 → 消息与工具 | 原生 |
| 底栏嵌入边框 | 常规 → 底栏 | 关闭 |
| 主题、图标与光标 | 外观 | 当前主题、自动图标 + 经典、方块光标 |
| 补全位置 | 外观 → 输入框 | 下方（默认） |
| 底栏字段与运行统计 | 底栏 / 运行统计 | 支持逐项开关 |

把**工具显示样式**切到**精简**或**极简**后，下方会出现子开关**包含扩展与 MCP 工具**；切回**原生**时该选项自动隐藏，但原有设置会被保留。完整的 JSON 默认值、全部字段说明及工具排除列表见[配置参考](./docs/configuration.md#简体中文)。

## 核心特性

### 顶栏、底栏与输入框

**顶栏**展示当前模型、项目信息和常用命令提示；对话下方的**双行底栏**汇总了目录、Git 状态、运行环境、工作计时、上下文进度条、模型详情、Token 和费用，所有字段都支持单独开关。

- **窄屏自适应**：空间充裕时完整显示相对主目录路径和 Git 分支名；窗口变窄时，会先收缩路径、缩短分支名，并在 Git 片段中优先保留改动计数，最后才按优先级隐藏次要字段。如果想固定显示目录名或完整绝对路径，可在 `open-tui.json` 中配置 `footerCwdFormat`（见[底栏选项](./docs/configuration.md#底栏选项)）。
- **订阅额度进度条（OAuth）**：当当前模型使用 OAuth 登录的 Anthropic（`anthropic`）或 OpenAI Codex（`openai-codex`）账号时，第 2 行右下角（Token 与费用前）会展示 5 小时与 7 天已用额度及重置倒计时；空间紧张时先收起 `(U + R)` 输入明细，再逐级降级额度；使用 API Key、其他服务商或无数据时自动隐藏。可在 **底栏 → 用量 → 订阅额度** 中开关。
- **Git 状态及时刷新**：工具执行后（包括在当前分支提交）都会刷新状态；连续高频执行工具时自动合并刷新，任务结束时立即补刷未完成的更新。
- **开箱即用的 Python 环境识别**：在 Pi 已信任的项目中，会优先读取 `.venv/pyvenv.cfg` 中的 Python 版本（使用 `uv` 时无需激活环境，也不必执行解释器），其次检查 `VIRTUAL_ENV`，都未命中时才回退到 `PATH` 中的 `python3 --version`。未信任项目或无法识别版本时仅显示 Python 图标；切换环境后重载 Pi 即可更新。
- **完整的用量统计**：底栏 Token 和费用涵盖助手回复、工具上报用量、压缩与分支摘要以及缓存预热；缓存命中率反映最近一条助手回复的表现。
- **底栏嵌入边框**：开启**底栏嵌入边框**后，两条主底栏会直接融入输入框的上下边框（除非同时开启 **底栏 → 其他 → 显示在模型旁**，否则扩展状态行继续留在下方）。兼容的自定义编辑器会完整保留输入行为、补全和灰字建议；无法加框的编辑器则自动回退到独立底栏。
- **面向扩展开放**：其他扩展既可以占独立状态行（或通过**显示在模型旁**将短 `ctx.ui.setStatus()` 状态并入第 2 行模型后），也可以[直接向主底栏注入片段](./docs/footer-segments.md)。

全屏模式下，在 `/open-tui` 的**外观 → 输入框**中将**补全位置**切为**上方**，命令（`/`）和文件（`@`）候选就会贴着输入框顶边向上展开。候选数量变化时，输入框和底栏保持原位。普通模式、布局不兼容或上方放不下完整菜单时，候选仍在输入框下方显示。

关于编辑器兼容边界和排版规则，详见[编辑器与布局](./docs/implementation.md#编辑器与布局)。

### 运行遥测

每次 Agent 任务完成后，`pi-open-tui` 会合并本轮中的所有助手回复，输出一条临时的性能汇总：

```text
> TPS 42.5 tok/s | ~ TTFT 1.2s | + 29.7s | ↑ 567 | ↓ 1.2k | ! stall 1x / 4.3s | $3.60/M
```

- **TPS**：按服务商上报的输出 Token 除以生成耗时（包含等待和停顿，不含轮次间的工具执行时间）。流式输出期间，底栏计时器旁还会实时估算速度，如 `~54 tok/s`。
- **`$ / M`**：本次运行每百万 Token 的综合费率，方便和底栏的会话累计费用对照查看。

可在 **运行统计 → 统计项** 中自由开关通知字段，或在 **底栏 → 运行状态 → 实时速度（TPS）** 中开关实时速度。详细计算口径见[用量与遥测](./docs/implementation.md#用量与遥测)。

### 思考预览

当你开启 Pi 的 **Hide thinking** 时，`pi-open-tui` 会把原本静止的 `Thinking...` 替换为模型当前推理内容的实时滚动尾行：

```text
~ think ⠋ 上一条思考
          最新一条思考
```

在 **常规 → 消息与工具 → 思考预览** 中可选择**关闭**、**单行**或**双行**。预览仅在模型输出推理时出现，正文开始后切换为对勾，任务结束后恢复 Pi 原生标签；它会即时响应 Hide thinking 开关，并按可用宽度自动截断。

### 精简工具视图

默认保持**原生**渲染。在 **常规 → 消息与工具 → 工具显示样式** 中切换为**精简**后，Pi 的内置工具（`read`、`bash`、`powershell`、`edit`、`write`、`grep`、`find`、`ls`，以及可选启用的 `codemode` 和 `tool_search`）会以简洁的调用 + 摘要行呈现：

```text
● Read(extensions/open-tui/footer.ts:1-120)
  └  120 lines
● Edit(extensions/open-tui/footer.ts)
  └  +2 −1
● Bash(npm test)
  └  Done · 131 lines · 6.4s
● Codemode(const results = await Promise.allSettled([ … (+3 lines))
  ├  ✓ Read(src/config.ts) · 12ms
  ├  ✓ Find(*test.ts) · 18ms
  ├  ✓ Bash(npm test) · 2.6s
  └  Done · 3 calls · 2.7s
     42 tests passed
● Tool Search(browser screenshot)
  └  Loaded 3 tools · 24ms
     browser_snapshot · browser_click · browser_screenshot
```

- **编辑与写入预览**：成功的 `edit` 和 `write` 调用会附带最多 16 行的语法高亮预览，更长的变更会给出展开提示。
- **Shell 实时反馈**：命令运行中展示近期输出与耗时，报错时保留错误摘要。
- **内置支持 `codemode` 与 `tool_search`**：`codemode` 会展示最近最多三条子调用、总调用数、耗时以及一行输出或报错；`tool_search` 会列出已加载工具数与前三个工具名。两者在精简模式下直接生效，无需额外开启**包含扩展与 MCP 工具**。
- **按需展开**：点击任意一行即可展开原生卡片，按 `Ctrl+O` 一键展开全部。底层工具调用、参数、结果以及模型可见内容均不受影响。
- **扩展与 MCP 工具**：开启**包含扩展与 MCP 工具**即可统一收纳扩展和 MCP 工具（对 `@ff-labs/pi-fff` 提供专门的搜索摘要）。若希望某些工具保持原生样式，把工具名写入 `open-tui.json` 的 `toolView.exclude` 即可。
- **极简模式**：选择**极简**（`toolView.mode: "minimal"`）后，可见正文之间连续的工具调用与隐藏思考占位会合并成组。实时窗口优先保留运行中的调用，再按排队顺序选取等待中的调用。若不足 3 条，则用会话中靠后的已完成调用补足。并发运行时最多展示 5 条。全组共享最多 3 行实时 Shell 输出。进入正文或任务结束后自动折叠为单行摘要，如 `▸ Worked · 2 reads · 1 search · 1 shell · 1 edit (+12 −3) · 4.2s`。失败或带警告的工具调用同样收拢在组内并在组头标出失败/警告计数，展开后显示对应的精简错误行。点击摘要行可就地展开为精简列表（保留编辑/写入预览，且组内展开思考内容保持在组头下方不错位），按 `Ctrl+O` 全局展开原生详情；内联图片、已展开组外的全局可见思考块以及被排除的工具保持原位显示。
- **作用范围**：在**精简**与**极简**之间切换会即时重排已有的精简行；原本已按**原生**渲染的行则保持原样，执行 `/reload` 或新开会话后按新样式重建整段历史。

更多预览规则与渲染器兼容细节见[工具渲染](./docs/implementation.md#工具渲染)。

### 全屏复制按钮

在全屏模式（Pi 的 `tuiMode: "fullscreen"`）下，只要宽度足够，已完成的代码块会在圆角边框右上角显示可点击的 `[Copy]` 按钮，用户消息气泡也会带上复制标签。点击即可复制原文，并弹出短暂的 `Copied!` 提示。

```text
╭─ sh ─────────────── [Copy] ╮
│ pi install npm:pi-open-tui │
╰────────────────────────────╯
```

- **纯净复制**：代码块复制不含围栏标记，完整保留缩进和制表符；用户消息复制原始输入。流式输出的代码块会在结束后自动出现按钮，非全屏模式和思考块则保留 Pi 原生样式。（如需复制整条助手回复，直接使用 Pi 内置的 `/copy` 命令。）
- **输入草稿也能复制**：兼容输入框中有未发送内容时，边框空余处也会出现 `[Copy]`（优先下边框，空间不足时回退到上边框）。点击会复制完整草稿（包含已展开的折叠粘贴内容），不会移动光标或抢占焦点；若上下边框空间都不足则自动隐藏。

可在 **常规 → 消息与工具 → 复制按钮（全屏）** 中开关此功能。宽度阈值与渲染细节见[复制按钮行为](./docs/implementation.md#复制按钮行为)。

## 延伸文档

- [配置参考](./docs/configuration.md#简体中文) — 完整默认值、所有配置项与图标识别规则
- [实现与兼容性](./docs/implementation.md#简体中文) — 指标公式、排版规则、渲染机制与生命周期
- [扩展底栏接口（英文）](./docs/footer-segments.md) — 面向扩展开发者的公开事件与接入示例
- [更新日志](./CHANGELOG.md) — 已发布与待发布的版本变更

## 本地开发

```bash
npm install
npm test
npm run typecheck
pi -e .
```

CI 会在 Linux 上基于 Node.js 22.19.0 与 24 全量验证 Pi 1.6.1 及最新版本，在 Windows 上验证 Node.js 22.19.0 + Pi 1.6.1 与 Node.js 24 + Pi 最新版本，并在 macOS ARM64 上验证 Node.js 24 + Pi 最新版本（本地复现时请保持所有 Pi 相关包版本一致）。使用 `pi -e .` 可以直接交互式检查终端字体、鼠标点击和光标表现。

## 致谢

本项目借鉴和延续了多位 Pi 社区作者的优秀实践：

- **[pi-haiku](https://github.com/nnocte/pi-haiku)** — 双行底栏结构与工作计时器
- **[pi-claude-code-tui](https://github.com/Phoobobo/pi-claude-code-tui)** — Pi Logo 图案与圆角编辑器边框方案
- **[pi-zentui](https://github.com/lmilojevicc/pi-zentui)** — Starship 风格底栏、运行环境检测、会话生命周期与设置界面模式
- **[pi-tps](https://github.com/monotykamary/pi-tps)** — 单轮计时、停顿检测与保守的 TPS 算法
- **[pi-polish](https://github.com/Pringled/pi-extensions/blob/main/packages/pi-polish)** — 紧凑工具行与带语法高亮的编辑 diff

Logo 图案源自 Pi 官方安装脚本（`pi.dev/install.sh`）；运行环境检测与 Git porcelain 解析借鉴了 `pi-zentui` 的结构。

特别感谢 **[LINUX DO](https://linux.do)** 社区的支持。

## 许可证

[MIT](./LICENSE)
