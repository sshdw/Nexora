# 02 · Terminal visual system and tokens

**[V]** marks inspected behavior or an upstream reference. **[I]** marks the proposed Nexora terminal design. The CLI brief's October 15 override and Stage 13 establish neutral backgrounds, readable active states, and semantic-only accent colors. The stack currently resolves color as a boolean and applies a small set of neutral styles. [CLI brief](../NEXORA-CLI-DESIGN-BRIEF.md) · [Stage 13](../ROADMAP.md#stage-13--design-system-information-architecture--uiux-overhaul) · [Stack renderer](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/render.rs#L20)

## [I] Roles and color translation

TrueColor uses a dark or light token set selected by explicit theme or a trusted host preference. An unknown host theme uses terminal-default foreground/background with weight, rules and labels. Avoid palette queries on startup. Numeric 256 values are xterm indices. The ANSI column names logical terminal colors, which users can remap.

| Role | TrueColor dark | TrueColor light | 256 dark / light | ANSI 16 treatment | Unstyled cue |
|---|---|---|---|---|---|
| Canvas | `#141414` | `#FAFAFA` | 233 / 255 | Default background | whitespace |
| Surface 1 · user block | `#1C1C1C` | `#F3F3F3` | 234 / 255 | Default background | left marker + inset |
| Surface 2 · inspector | `#242424` | `#EBEBEB` | 235 / 254 | Default background | pane label + vertical divider |
| Elevated · popup | `#2C2C2C` | `#E3E3E3` | 236 / 254 | Default background | bounding rule and title |
| Modal · confirmation | `#343434` | `#DBDBDB` | 237 / 253 | Default background | bounding rule, title and action row |
| Primary | `#F5F5F5` | `#171717` | 255 / 233 | Default foreground, bold for headings | alignment and text |
| Secondary | `#D0D0D0` | `#353535` | 252 / 236 | Default foreground | shorter supporting lines |
| Metadata | `#B0B0B0` | `#515151` | 249 / 239 | Default foreground | distinct label or column |
| Border | `#828282` | `#737373` | 245 / 243 | Default foreground | one-cell rule |
| Focus | Primary + bold | Primary + bold | Primary + bold | Default foreground + bold/reverse on the selected item | `>` and persistent position |
| Done / Connected | `#A4DAB1` | `#245B37` | 151 / 22 | Green + label | `[ok] Done` |
| Approval / Full access | `#F1CB80` | `#674800` | 222 / 58 | Yellow + label | `[!] Approval` |
| Error / Denied | `#FFB3B2` | `#84282A` | 217 / 88 | Red + label | `[x] Denied` |

[I] Apply the strong text roles to the meaning of the text. Only the state label/mark uses semantic color. Brand, link, selection, heading, syntax categories and progress remain neutral. In diffs, addition/removal markers and counts carry meaning. A line deletion is not an error state. Use underlining for eligible links and neutral weights for syntax when styles are enabled. Markdown prose stays full legibility on all surfaces. Design targets are at least 4.5:1 for text on its assigned fixed background and 3:1 for meaningful boundary marks. The weakest fixed-palette metadata or semantic text pair is approximately 4.81:1 (256 light warning on modal). The weakest fixed-palette border pair is approximately 3.24:1 (TrueColor dark border on modal). Test these pairs again if any token changes. When ANSI palette contrast is unknown, keep the whole status readable in default foreground and put the optional color on its marker. Do not use terminal dim for text that conveys a value or action.

## [I] Terminal capability policy

Apply the first matching hard output rule, then resolve independent glyph, style, hyperlink, mouse/paste and motion capabilities.

| Condition | Screen path | Style, glyph and motion |
|---|---|---|
| `run --format json\|jsonl` | Machine writer on stdout | Schema data only. No decorative bytes, terminal hyperlinks, TTY queries or interactive prompt. |
| Bare with any stream redirected | Existing usage/error path | No raw mode, alternate screen or escape output. |
| `TERM=dumb` | Plain line flow or guidance for a bare invocation | ASCII UI chrome, no SGR/OSC/cursor control, no animation. |
| `--plain` | Explicit plain text flow | ASCII UI chrome, no SGR/OSC/cursor control, no animation. Bare `nexora --plain` prints plain command guidance. |
| Supported TTY and nonempty `NO_COLOR` or explicit no-color | Fullscreen if other capabilities permit it | No color or style SGR in strict monochrome fallback. Labels/rules carry state. Unicode independent of color. OSC-8 disabled in this fallback. Cursor navigation remains part of fullscreen drawing. |
| Supported TTY with no hard fallback | Fullscreen | Explicit or reliably detected TrueColor → 256 → ANSI16. Unknown features use the smaller capability set. |

[I] `--color always` selects a supported style tier only within the last row. An empty `NO_COLOR` has no effect. The owner approved replacing the stack's current precedence in CLI-PR 0. Prefer `LC_ALL` → `LC_CTYPE` → `LANG` for glyph auto detection, distinguishing `C.UTF-8` from plain `C`. `--ascii` forces ASCII chrome and preserves legitimate Unicode in user prose, paths and code. Machine JSON always preserves Unicode values. `TERM=dumb` can render guidance with a plain suggestion such as `nexora run --plain …`. [NO_COLOR convention](https://no-color.org/) · [Crossterm event API](https://docs.rs/crossterm/latest/crossterm/event/index.html)

## [I] Glyph and measurement contract

| Purpose | Unicode | ASCII |
|---|---|---|
| Rule, divider | `─`, `│` | `-`, `|` |
| Popup or modal corners | `╭╮╰╯` or `┌┐└┘` as a complete set | `++++` |
| Inline separator; bullet | `·`; `•` | `/`; `-` |
| Composer; focus | `›`; `›` | `>`; `>` |
| Success; warning; error | `✓`; `!`; `×` | `[ok]`; `[!]`; `[x]` |
| Attention; fold | `↓`; `▸` / `▾` | `v`; `>` / `v` |
| Truncation | `…` | `...` |
| Git modified | `*` | `*` |

[I] Use a single glyph registry for chrome. No Nerd Font, emoji glyph or ambiguous-width symbol is required for navigation. Measure width in display cells with upstream width rules and split only at grapheme boundaries. Avoid allocating borders across full-width characters. Keep unbroken file-path suffixes or selected model IDs available in details. Clip only at cell boundaries and render an explicit truncation marker when content is omitted. Keep source text for copy, regardless of visual wrapping. Test combining marks, CJK, zero-width joiner sequences and malformed/unsupported terminal controls. Tabs have a fixed logical tab stop per code block and never depend on emulator tab settings. Control bytes in tool output, prompts and Markdown become visible escaped text or are removed by a shared sanitization policy before painting.

## [I] Motion, redraw and settling

| Trigger | Quiet | None |
|---|---|---|
| Typing, cursor, focus, scroll, popup/overlay, selection, resize | 0ms transition. Apply in the next input-driven frame. | Same. |
| Active run with no new activity for 350ms | One cell next to stable `Working` label, 90ms frame cadence, fixed width. Braille where verified or `-`, `/`, `|`, backslash. | Static label only. |
| Approval/question waiting, paused, idle or terminal result | Stop spinner on that event. Preserve waiting/error text until resolved. | Same. |
| Running text arrives quickly | Coalesce stream mutations to at most one content repaint per ~16ms. Process input before the next paint opportunity. | Same batching and streaming. |
| Idle or unchanged layout | No animation ticks or unconditional redraw. | Same. |

[I] Use fixed regions and Ratatui's buffer diffing. Repaint coherent state and avoid unnecessary full-screen clears, scrolling regions and resize flicker. Track a monotonic spinner deadline independent of input polling. Spinner uses real run activity state and never signals coverage, percentage or another invented phase. Measure latency from event delivery to queued render, with a proposed p95 input-to-paint target below 33ms on a reference PTY. Zero milliseconds specifies transition duration. The runtime never waits on a spinner or accessibility mode.

## Evidence and design translations

- [V] Codex's bottom pane has dedicated composer, command popup, approval and user-input components. Its status widget and snapshots cover disabled animations and layout variants. [Composer](https://github.com/openai/codex/blob/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/bottom_pane/chat_composer.rs) · [Status widget](https://github.com/openai/codex/blob/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/status_indicator_widget.rs)
- [V] Ratatui documents constraint allocation and TestBackend testing. Its render buffer accounts for cell widths. [Layout](https://ratatui.rs/concepts/layout/) · [Tests](https://ratatui.rs/recipes/testing/) · [Buffer](https://github.com/ratatui/ratatui/blob/9ecdde77b658b899a447c076c264f9011df2d8a6/ratatui-core/src/buffer/buffer.rs)
- [I] Apply `emil-design-eng` and `animate` frequency guidance by making every keyboard transition instant. Apply `review-animations` by checking purpose, interruption and reduced-motion behavior for the single pending indicator. [Emil design skills](https://github.com/emilkowalski/skills/tree/cdc447ac47ade70daa931b5134a56f9ba0b26e95/skills)
- [I] Apply `ui-ux-pro-max` contrast and hierarchy checks to cell colors, critical labels and focus marks. Apply `web-design-guidelines` focus visibility, long-content and unobstructed input rules to clipping, bracketed paste and popups. [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/b9f48bb1bfda323a5fc64a9f0fdcb9870183be88/.claude/skills/ui-ux-pro-max/SKILL.md) · [Web interface guidelines skill](https://github.com/vercel-labs/agent-skills/tree/5a37a6329fbad3666c3207392a6a7c0110e92efb/skills/web-design-guidelines)
