# Changelog

## [0.5.4] - 2027-01-02

### Added

- Add an OAuth subscription quota indicator to footer row 2 showing 5-hour and 7-day usage and reset countdowns for Anthropic and OpenAI Codex accounts, configurable via **Footer → Usage → Subscription quota** (`footerSegments.quota`) and hidden automatically for API keys or unavailable data (#145).

### Changed

- Refine compact tool view colors for nested and collapsed Codemode calls, highlighting successful, running, and hidden failed call statuses while keeping completed details dimmed (#146).

### Removed

- Remove the bundled themes and embedded **Global theme** picker from `/open-tui`, keeping the Classic and Minimal icon styles and live preview (#144).

## [0.5.3] - 2026-12-30

### Added

- Bundle 11 themes and add a searchable theme picker with previews under **Appearance → Global theme** in `/open-tui` (#139).
- Choose between Classic and Minimal icon styles independently of the icon mode, with a live preview (#139).

### Fixed

- Show session costs to four decimal places, distinguish tiny charges from zero, and keep amounts intact in narrow footers (#137).
- Remove the duplicate currency symbol from footer costs and run summaries (#137).

## [0.5.2] - 2026-12-28

### Added

- Add an opt-in fullscreen floating autocomplete popup (**Completion position** / `floatingAutocomplete`) that docks above the framed editor without shifting the layout, with automatic inline fallback (#136).

### Changed

- Optimize Git status, project runtime detection, and footer/editor rendering hot paths, using a single `git status --porcelain=v2` query with automatic `v1` fallback (#135).

### Fixed

- Render Markdown and separate independent thinking blocks in thinking peek while preserving ANSI styles across clipped tails (#134).
- Reserve thinking-peek rows beneath live minimal tool groups to prevent UI jumps while streaming (#133).
- Stop `/open-tui` from replacing an `open-tui.json` that could not be read or parsed with default settings (#127).
- Load an `open-tui.json` that starts with a byte order mark, and treat an empty file as no overrides (#127).

## [0.5.1] - 2026-12-22

### Added

- Add a minimal tool view that folds consecutive tool calls and hidden thinking placeholders between assistant replies into a single summary line (#124).
- Add a **Show beside model** option to display extension statuses next to the model name, including in the inline footer (#122).
- Add blinking bar and underline cursor styles for the editor (#121).

### Changed

- Clarify settings menu labels and descriptions in English and Chinese (#123).

### Fixed

- Filter terminal control sequences from header, footer, and tool output while preserving supported status colors (#125).
- Handle malformed tool output blocks and avoid slow trimming of long runs of trailing line breaks (#125).

## [0.4.10] - 2026-12-08

### Changed

- Cache footer context usage across renders per session, leaf, and non-virtual model instead of rebuilding session projections on every frame (#112).

### Fixed

- Reuse `pi-tui`'s per-block syntax highlight cache when rendering framed code blocks with Copy buttons, avoiding repeated re-highlighting on re-renders (#113).
- Skip thinking-peek label updates when the Open TUI editor is disabled or not mounted, preventing errors in hosts that stub `setEditorComponent` (#115).

## [0.4.9] - 2026-12-03

### Added

- Add a JSON-only `footerCwdFormat` option for automatic, directory-name, or absolute-path display (#109).

### Changed

- Adapt working-directory paths and Git branch names to available width in both footer layouts, keeping full text when space allows and prioritizing Git status counts as space narrows (#109).

### Fixed

- Align footer thinking-level colors with Pi's theme, including the `max` level and custom-theme fallbacks (#111).

## [0.4.8] - 2026-12-01

### Breaking Changes

- Require Pi 1.6.1 or later and use its read-only component render results.

### Fixed

- Read Python versions from virtual environment metadata without activation or launching the environment's interpreter (#105). When no virtual environment is present, query `python3` from the OS temporary directory.
- Skip runtime detection while the extension or its runtime segment is disabled, and refresh when re-enabled.
- Preserve Pi's shared render arrays when adding Copy buttons so disabling them clears cached labels.

## [0.4.7] - 2026-11-20

### Fixed

- Use `└` instead of `⎿` for the tool result glyph so code-mode alignment stays correct (#104).

## [0.4.6] - 2026-11-14

### Added

- Add a clickable Copy button to nonempty input drafts in fullscreen mode, including the full text of folded pastes (#103).

### Fixed

- Refresh footer Git status after tool execution so branch and working-tree changes appear during agent turns (#101).

## [0.4.5] - 2026-11-11

### Fixed

- Render built-in `codemode` and `tool_search` calls in compact tool view, preserving nested-call status, output previews, image counts, truncation hints, and full results on expansion (#98).

## [0.4.4] - 2026-11-06

### Added

- Add `footerSegments.contextBar` to hide the context progress bar and its icon while keeping the percentage and token usage.

### Fixed

- Restore fullscreen Copy clicks when Pi exposes the active renderer through its stable TUI reference, including after switching display modes (#93).

## [0.4.3] - 2026-11-05

### New Features

- Let extensions contribute text to either main footer row through the public `open-tui:footer:*` events, with placement, width priorities, lifecycle cleanup, and a separate visibility setting.
- Add opt-in compact rows for extension, MCP, and replacement tools through `toolView.extensionTools`, with generic summaries and native rendering on expansion.
- Add search-specific compact summaries for recognized `@ff-labs/pi-fff` installations, including page match counts, matching file totals, and pagination and fallback hints.
- Allow selected tools, such as `edit`, to keep their native rendering in compact mode through `toolView.exclude`.

### Breaking Changes

- Require Pi 1.5.0 or later.

### Changed

- Group `/open-tui` settings into sections in English and Simplified Chinese, with non-selectable headings and scrolling that includes heading rows.
- Keep feature introductions and usage examples in both READMEs, and move complete configuration and implementation details into bilingual reference documents in `docs/`.

### Fixed

- Show code-block Copy labels as soon as streaming ends, without requiring a terminal resize, and hide them when streaming resumes.
- Preserve each Copy button's code and click region across Markdown block reuse, repeated identical blocks, and mixed cached and new blocks; restore source tabs using the current block occurrence.
- Cancel pending Copy clicks when buttons are disabled, and suppress clipboard notifications from cleaned-up installations.
- Make changed-word highlighting for short edit-preview lines independent of scheduling delays, while keeping matching limits for larger diffs.

## [0.4.2] - 2026-11-03

### Changed

- Cache completed compact tool rows and Copy button labels so scrolling reuses rendered lines instead of rebuilding them.

### Fixed

- Cancel an in-progress Copy click when rendering moves, removes, or changes its Copy target, so a stale press cannot copy different content.

## [0.4.1] - 2026-11-02

### New Features

- Add clickable Copy buttons to fenced code blocks and user messages in fullscreen mode, configurable through `/open-tui`.
- Add syntax-highlighted previews for successful edits and writes in compact tool view, limited to 16 rows with a hint to expand longer output.

### Changed

- Preserve compatible editors installed by other extensions, including runtime replacements, while applying open-tui framing and retaining their input behavior.
- Refine compact tool status indicators with dimmed completed rows, animated running dots, and clearer error and truncation summaries.

### Fixed

- Include tool-reported usage, compaction and branch summaries, and cache warming in footer token and cost totals; show the cache-hit percentage for the latest assistant response.
- Respect `PI_CODING_AGENT_DIR` for settings storage and warn when settings cannot be saved.
- Improve Scala project detection and Git status handling for renamed-then-deleted files.
