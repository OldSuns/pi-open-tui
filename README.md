# pi-open-tui

**English** | [简体中文](./README.zh-CN.md)

A cleaner, more informative terminal UI for the [Pi](https://pi.dev) coding agent.

![pi-open-tui preview](https://raw.githubusercontent.com/OldSuns/pi-open-tui/main/assets/preview_dashboard_1.png)

## What you get

- **Branded Pi header** — model, thinking level, working directory, and quick slash-command hints at a glance
- **Responsive two-row footer** — directory, Git state, detected runtime, live timer, context usage, tokens, cost, and extension status, gracefully adapting to narrow terminals
- **Framed editor** — block, steady or blinking bar, and steady or blinking underline cursor styles, built to play nicely with compatible custom editors from other extensions
- **Project & Git awareness** — detects 50+ runtimes and tracks detailed Git state (ahead/behind, staged, modified, untracked, stash, and detached HEAD)
- **Turn telemetry** — end-of-run summary with TPS, TTFT, duration, stalls, token breakdown, and effective cost rate
- **Thinking peek** — live 1- or 2-line preview of hidden reasoning while the model is thinking
- **Compact & minimal tool views** — scannable call summaries with syntax-highlighted edit/write previews, an optional minimal mode that folds intermediate activity into one-line summaries between replies, and optional support for extension and MCP tools
- **Fullscreen Copy buttons** — one-click `[Copy]` for code blocks, user messages, and input drafts
- **Interactive settings** — configure everything live in English or Simplified Chinese with `/open-tui`

## Quick start

### Requirements

- Pi **1.6.1** or later
- Node.js **22.19.0** or later (Pi's minimum)
- A terminal with UTF-8 and color support
- A [Nerd Font](https://www.nerdfonts.com/font-downloads) for the full icon set *(optional — Unicode and ASCII modes are built in)*

### Install

```bash
pi install npm:pi-open-tui
```

Want to try it for a single session first?

```bash
pi -e npm:pi-open-tui
```

### Themes

Open **Appearance → Global theme** in `/open-tui`. Plugin themes include Catppuccin Mocha, Catppuccin Latte, Tokyo Night, Nord, Gruvbox Dark, Dracula, Rosé Pine Moon, Everforest Dark, GitHub Light, GitHub Dark and One Dark. Press `/` to open the search box and filter the list by name. The results stay visible while you type. Press Enter to browse the filtered list, then use ↑/↓ and Enter to preview a theme. An empty search exits search mode automatically. You can also choose any other installed Pi theme. Esc restores the full list or closes the picker. The confirmation defaults to **Cancel**. **Confirming applies the theme across Pi and replaces any automatic light/dark pair.**

### Fonts and icons

To get the full icon set, install a [Nerd Font](https://www.nerdfonts.com/font-downloads), select it in your terminal's font settings, and restart the terminal. Note that apps like VS Code and Windows Terminal require configuring the font in their own profiles—installing it in the OS alone isn't enough.

Under **Appearance → Icons**, choose the icon mode (`auto`, `nerd`, `unicode`, `ascii`) and style independently. **Classic** is the default. **Minimal** uses Octicons in Nerd mode and fewer symbols in Unicode and ASCII. The sample updates as you switch. If Auto shows missing glyphs, choose Unicode. Select Nerd explicitly when your SSH client uses a Nerd Font.

For automatic detection rules and Kitty spacing tweaks, see [icon detection and spacing](./docs/configuration.md#icons).

## Configuration

Run `/open-tui` to open the interactive settings dialog. It organizes options into **General**, **Appearance**, **Footer**, and **Run stats** tabs, supports both English and Simplified Chinese, and adapts to your terminal size.

- `Tab` / `Shift+Tab` or `←` / `→` — switch tabs
- `↑` / `↓` — move between options
- `Enter` / `Space` — toggle or cycle value
- `Esc` / `q` — close

Settings are saved to `open-tui.json` in Pi's agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR` when set). If writing to disk fails, a warning lets you know your changes apply to the current session only. If the file can't be read as a JSON object, Open TUI leaves it unchanged. Fix it, then run `/reload`.

| Setting | Location in `/open-tui` | Default |
| --- | --- | --- |
| Header & settings language | General → Interface | Header on, English |
| Thinking peek | General → Messages & tools | 1 line |
| Copy buttons (fullscreen) | General → Messages & tools | On (fullscreen only) |
| Tool style | General → Messages & tools | Native |
| Embed footer in border | General → Footer | Off |
| Theme, icons & cursor | Appearance | Current theme, Auto + Classic, block cursor |
| Completion position | Appearance → Editor | Below (default) |
| Footer fields & run stats | Footer / Run stats | Individually toggleable |

Switching **Tool style** to **Compact** or **Minimal** reveals **Extension & MCP tools** underneath it; switching back to **Native** hides the child toggle without forgetting its saved value. For the full JSON schema, defaults, and tool exclusions, see the [configuration reference](./docs/configuration.md#english).

## Features

### Header, footer, and editor

The **header** surfaces your active model, project context, and useful command hints right at the top. Below the conversation, the **two-row footer** keeps your directory, Git state, detected runtime, running timer, context bar, model details, tokens, and session cost visible—and every field can be toggled on or off.

- **Smart width handling** — When there's room, the footer shows the full `~`-relative path and Git branch. As the window narrows, it compacts paths and shortens branches first, keeping Git status counts visible before dropping lower-priority fields. Prefer a fixed basename or absolute path? Set `footerCwdFormat` in `open-tui.json` (see [footer options](./docs/configuration.md#footer-options)).
- **Subscription quota (OAuth)** — When the active model uses an OAuth-authenticated Anthropic (`anthropic`) or OpenAI Codex (`openai-codex`) account, row 2 shows the 5-hour and 7-day used-percentage bars and reset countdowns before session tokens and cost (omitting the `(U + R)` input breakdown first when space is tight, then degrading quota smoothly), hiding automatically for API keys, other providers, or unavailable data. Toggle under **Footer → Usage → Subscription quota**.
- **Live Git updates** — Git status refreshes after tool runs (including commits on the current branch), batching rapid bursts and flushing any pending update as soon as the agent finishes.
- **Zero-activation Python detection** — In trusted projects, the footer reads the Python version from `.venv/pyvenv.cfg` first (so `uv` environments work without activation or spawning Python), falls back to `VIRTUAL_ENV`, and finally checks `python3 --version` on `PATH`. Untrusted projects or unavailable versions show only the Python icon. Reload Pi after switching environments to refresh.
- **Complete usage accounting** — Footer token and cost totals include assistant replies, tool-reported usage, compaction and branch summaries, and cache warming. The cache-hit percentage reflects the latest assistant response.
- **Embed footer in border** — Turn on **Embed footer in border** to embed the two main footer rows directly into the editor's top and bottom borders (extension status rows stay below unless **Footer → Other → Show beside model** is enabled). Compatible editors keep their normal input handling, completion, and ghost text; editors that can't be framed automatically stay on the separate footer.
- **Extension-friendly** — Other extensions can render their own status rows (or fold short `ctx.ui.setStatus()` items into the model row via **Show beside model**), or [publish segments directly into the main footer](./docs/footer-segments.md).

In fullscreen mode, switch **Appearance → Editor → Completion position** to **Above** in `/open-tui` to show command (`/`) and file (`@`) suggestions above the input. The list shares the editor's top border and changes height without moving the input or footer. Pi keeps suggestions below the input in regular mode, in unsupported layouts, or when the full menu would not fit above.

See [editor compatibility and layout](./docs/implementation.md#editor-and-layout) for integration details.

### Turn telemetry

After each completed agent run, `pi-open-tui` displays a single transient summary across its assistant turns:

```text
> TPS 42.5 tok/s | ~ TTFT 1.2s | + 29.7s | ↑ 567 | ↓ 1.2k | ! stall 1x / 4.3s | $3.60/M
```

- **TPS** divides provider-reported output tokens by generation time (including wait and stalls, excluding tool execution between turns). While streaming, the footer timer also shows a live speed estimate like `~54 tok/s`.
- **`$ / M`** shows the effective rate per million tokens for that run, whereas the footer tracks cumulative session spend.

Toggle individual notification fields under **Run stats → Metrics**, or live speed under **Footer → Live status → Live speed (TPS)**. Exact formulas and timing boundaries are documented in [usage and telemetry](./docs/implementation.md#usage-and-telemetry).

### Thinking peek

When Pi's **Hide thinking** is enabled, `pi-open-tui` replaces the static `Thinking...` placeholder with a live tail of the model's current reasoning:

```text
~ think ⠋ previous thought
          latest thought
```

Choose **Off**, **1 line**, or **2 lines** under **General → Messages & tools → Thinking peek**. The preview only appears while reasoning streams, ticks to a checkmark once the answer begins, and returns to Pi's native label after the run settles. It follows Pi's Hide thinking toggle immediately and clips cleanly to fit the available width.

### Compact tool view

Tool rendering defaults to **Native**. Switch **General → Messages & tools → Tool style** to **Compact** to turn Pi's built-in tools (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`, plus the opt-in `codemode` and `tool_search`) into clean call-and-summary rows:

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

- **Edit & write previews** — Successful `edit` and `write` calls display syntax-highlighted previews of up to 16 rows, with a hint to expand longer changes.
- **Live shell feedback** — Running shell commands show recent output and elapsed time; failures keep their error summary.
- **Built-in `codemode` & `tool_search`** — `codemode` surfaces up to three recent nested calls along with total counts, elapsed time, and a one-line output or error summary; `tool_search` shows how many tools loaded and previews up to three names. Both work automatically in Compact mode without enabling **Extension & MCP tools**.
- **Expand on demand** — Click any row to open its native card, or press `Ctrl+O` to expand everything. Underlying tool calls, results, and model-visible content are never altered.
- **Extension & MCP tools** — Enable **Extension & MCP tools** to include extension and MCP tools (with dedicated search summaries for `@ff-labs/pi-fff`). Add specific tool names to `toolView.exclude` in `open-tui.json` if you want them to stay native.
- **Minimal mode** — Choose **Minimal** (`toolView.mode: "minimal"`) to fold consecutive intermediate tool calls (and hidden thinking placeholders) between visible assistant replies into a single quiet summary line once settled—e.g. `▸ Worked · 2 reads · 1 search · 1 shell · 1 edit (+12 −3) · 4.2s`. The live tree prioritizes running calls. It fills the remaining slots in the three-call window with the next queued calls, then with completed calls from the end of the transcript. It can show up to 5 concurrent calls. The group shares up to 3 lines of live shell output. Failed or warning calls stay inside the group with error/warning counts on the summary line (and reveal their compact error row when expanded). Click the summary line to expand that group in place into compact rows (including edit/write previews and in-place thinking expansion), or press `Ctrl+O` to expand everything. Inline images, globally visible thinking blocks on folded groups, and excluded tools stay visible in place.
- **Applies to new rows** — Switching between **Compact** and **Minimal** updates existing compact rows immediately, while rows already rendered in **Native** mode keep their layout until `/reload` or a new session.

See [tool rendering details](./docs/implementation.md#tool-rendering) for preview limits, extension summaries, and renderer compatibility.

### Copy buttons

In fullscreen mode (`tuiMode: "fullscreen"`), completed code blocks get a rounded frame with a clickable `[Copy]` button whenever there's enough width, and user messages get one too. Click to copy the source text—Pi flashes `Copied!` to confirm.

```text
╭─ sh ─────────────── [Copy] ╮
│ pi install npm:pi-open-tui │
╰────────────────────────────╯
```

- **Clean copies** — Code buttons copy raw code without markdown fences while preserving indentation and tabs; user-message buttons copy your original message. Streaming code blocks gain their button as soon as streaming finishes, while regular mode and thinking blocks keep Pi's native fences. (To copy an entire assistant reply, use Pi's `/copy` command.)
- **Input drafts** — Any nonempty draft in a compatible editor also gets a `[Copy]` button in an open gap along the bottom border (falling back to the top border if needed). It copies the full draft—including expanded folded pastes—without moving your cursor or stealing focus, and hides automatically when the border doesn't have enough room.

Toggle this feature under **General → Messages & tools → Copy buttons (fullscreen)**. Width thresholds and renderer details are covered in [copy-button behavior](./docs/implementation.md#copy-button-behavior).

## Documentation

- [Configuration reference](./docs/configuration.md#english) — complete defaults, all options, and icon selection rules
- [Implementation and compatibility](./docs/implementation.md#english) — telemetry formulas, layout rules, rendering details, and lifecycle
- [Extension footer segments](./docs/footer-segments.md) — public events and integration example for extension authors
- [Changelog](./CHANGELOG.md) — released and upcoming changes

## Local development

```bash
npm install
npm test
npm run typecheck
pi -e .
```

CI verifies Pi 1.6.1 and the latest release on Node.js 22.19.0 and 24 on Linux, along with Node.js 22.19.0 / Pi 1.6.1 and Node.js 24 / Pi latest on Windows and Node.js 24 / Pi latest on macOS ARM64 (keep all Pi packages on the same version when testing locally). Run `pi -e .` to test fonts, mouse interactions, and cursor styles interactively.

## Acknowledgements

`pi-open-tui` builds on ideas and patterns from several great Pi community packages:

- **[pi-haiku](https://github.com/nnocte/pi-haiku)** — two-line footer layout and working timer
- **[pi-claude-code-tui](https://github.com/Phoobobo/pi-claude-code-tui)** — Pi logo artwork and rounded editor border technique
- **[pi-zentui](https://github.com/lmilojevicc/pi-zentui)** — Starship-style footer segments, runtime detection, session lifecycle, and settings dialog pattern
- **[pi-tps](https://github.com/monotykamary/pi-tps)** — turn timing, stall detection, and conservative TPS measurement
- **[pi-polish](https://github.com/Pringled/pi-extensions/blob/main/packages/pi-polish)** — compact tool-call rows and syntax-highlighted edit diffs

The logo artwork is derived from Pi's official install script (`pi.dev/install.sh`), and runtime detection and Git porcelain parsing borrow structure from `pi-zentui`.

Special thanks to the **[LINUX DO](https://linux.do)** community for its support.

## License

[MIT](./LICENSE)
