# 03 · Terminal components, information architecture and wireframes

**[V]** marks observed code. **[I]** marks proposed behavior. See the [gap audit](01-code-and-spec-gap-audit.md) for stack source evidence and the [terminal tokens](02-tui-visual-system-and-tokens.md) for styles.

## [I] Layout and priority

Use one full-width status region, a flexible Thread, a one-line divider, a bottom-docked Composer and a one-line key-hint row. Keep input and a pending gate accessible if the transcript gets short. Use Ratatui `Layout` with explicit `Length` rows and `Min` for the transcript. Resolve rectangles from the current terminal size on every draw. Use stateful list selection/offset for menus and per-item stable IDs for the transcript. Capture stable identity and local offset before resize or split changes, then restore after measuring.

| Class | Entry | Header | Thread and inspector | Composer |
|---|---|---|---|---|
| Wide | ≥140 columns and ≥30 rows, reference 140×45 | One row with full access label | Thread capped at 100 display cells, optional 38-column inspector plus one divider cell | 1–5 visible input rows |
| Standard | ≥100 columns and 24 rows, outside wide | One row, two when critical fields would clip | Single Thread. Inspector opens as a focus-trapped overlay in Thread region | 1–4 rows |
| Narrow | ≥64 columns and 16 rows, outside other classes, reference 80×24 | Up to two rows. Workspace/model may middle-truncate. Context value and short mode remain when known | Single Thread. Inspector and other overlays reuse its region. Retain one-line pending gate jump | 1–3 rows |
| Too small | <64 columns or <16 rows | Resize/help message within bounds | No hidden active decisions. Keep live state, draft, selection and scroll in memory. Ctrl+C still requests Stop. Escape closes an open view without altering a pending gate | No submission |

Preserve actual height constraints when an overlay opens. Modal search occupies a dedicated row; remaining list height scrolls the selection into view. Inspect diff and selected child data are independent read-only views of the same run/session anchors. A requested inspector remains open as an overlay during a downsize and returns to split when eligible. No automatic inspector on launch. The feed is always readable with the inspector shut.

## Component contracts

| Component | [V] Stack seam | [I] State, behavior and empty/error handling |
|---|---|---|
| Header / status | `StatusSnapshot`, `render_status` | `NEXORA`, workspace display name, branch and verified dirty `*`, provider/model, access marker and mode, real run state, context percent. Keep plain short labels `Ask`, `Auto-safe`, `Full!` at narrow widths, with full labels in Access Picker and Status details. Source git and context data asynchronously. No star when dirtiness is unknown. Detached HEAD has short SHA, non-Git has no branch. Context is used/usable from the same current thread and model; render `Ctx --` for missing/stale stats. Status details show provenance and errors without blocking the main screen. |
| Thread / user block | `TimelineEntry`, frame projection | Visually distinguish user prompt with left marker, inset and optional neutral surface, then render agent prose unboxed. No repeated author/model headings. Terminal outcome, retryable failure and approval denial have text. Render welcome only for an empty thread with a clear first action. Loading sessions keeps old transcript and labels Loading until selection succeeds. |
| AgentRunSteps | `RenderRow`, grouped tool rows | Group consecutive steps by `run_id` and operation Read/Search/Edit/Run, only where a typed event supports that label. Collapse at three completed consecutive steps. Summarize counts, stable status and paths, e.g. `> Read 3 files [ok]`. Active steps and gates remain individually reachable. Expand with Enter. Preserve group expansion through resize; never fold away a failure, denial or pending decision. |
| Markdown | Raw timeline text | Maintain a per-message parser input and committed blocks. Display a bounded unfinished tail and revise only blocks affected by the next chunk. Final parse normalizes the streamed view to the completed document. Render headings as weight/spacing, lists with depth and continuing numbers, quotes with rules, aligned tables if minimum columns fit or row-wise key/value otherwise, and fenced code with neutral syntax treatment and language tag if available. Keep code copy exact. Offer horizontal scrolling in focused code/Diff, with visible overflow cues and a wrap toggle in the palette. |
| Scroll and unread output | `scroll_held`, `output_frozen`, `held_at_len` | Store `isAtBottom` and an anchor `(message_or_step_id, block_id, source_offset)` plus local row position. Tail-follow only when the pre-update viewport was within one rendered row of the end and no explicit freeze is active. Manual scrolling away holds immediately. While held, preserve the top anchor through appends, submit, asynchronous reads and width changes. Show `New output ↓` with optional count of new content items; a stream append in the current item still sets the indicator. End or the Jump to latest command re-enables follow and clears it. An explicit gate jump preserves a return anchor and doesn't auto-submit a decision. |
| Inline Approval | `ApprovalRequest`, registry resolution boolean | A bounded block at the transcript position, with tool/action, redacted arguments, risk, target/cwd or host and reason. Keep an inline pending indicator when off-screen. Bind actions to current run/call identity and policy-provided scopes. Show sending until runtime receipt, leave pending on failure and disable repeat during submission. Inspect opens read-only full details. Escape returns focus and leaves gate parked. |
| Inline Question | `question_requested` currently loads approval | Render typed prompt(s), labels/descriptions, single or multi-select according to schema, and free-text control only when allowed. Number question positions only when multiple. Validation is inline, and submit contains selected IDs/text for the active request. Show waiting/error on transport failure and retain draft answers. Unsupported schema renders a readable problem and a Stop path. |
| Composer | Multiline `Composer`, host accept/reject | One `›`, wrap by grapheme, clamp visible height, follow cursor, preserve per-session draft with undo via palette. A confirmed submit moves draft to thread exactly once; rejection restores it with focus. No implicit queue. During a run draft remains editable and Stop is visible; pending approval/question inhibits submit for its run. Bracketed paste inserts one literal event with CRLF/CR normalization, byte cap and no popup activation or implicit submit. For unverified hosts, Enter adds a line and F5/Send submits; activate Enter-to-send only for a verified bracketed-paste path. |
| Slash and mention | Clap catalog + UI actions | At start of input, `/` shows filtered local actions with availability. `@` at a token boundary shows workspace-scoped file/context mentions. Popups use composer width, open upward and preserve text/cursor. Enter inserts or opens the selected result as explicitly labeled. Tab accepts completion, Esc closes. Pasted text stays literal. Respect exclusions and the current workspace identity, bound async search and discard stale results. |
| Model Picker | Provider/model catalog commands | Search cloud and Local Models grouped by connection with stable IDs, provider/model match, connection states and optional context facts. No Effort slider. Ready, Unavailable and discovery error are distinct. Selecting a model updates the next-turn draft only, while the running turn keeps its resolved model. Show stale/default compatibility diagnostics. Exclude Desktop-only subscription and hidden provider entries. |
| Access Picker | Older modes plus CLI run overrides | Exactly **Ask permissions**, **Auto-approve safe**, **Full access**. Show Plan as independent, read-only run intent. Full access opens risk acknowledgement with explicit personal scope, safe default focus and a confirm step. Show effective mode after runtime validation. No project-level elevation, and no mode change for an in-flight call. |
| Diff / Subagents | Real workspace Diff, no typed TUI child inspector | Diff provides file and hunk list, metadata, +/- lines, keyboard scrolling, next/previous hunk and Copy. Label workspace versus run scope accurately. Subagents shows live or persisted redacted children by stable ID, status and parent/child relationship. Inspect child action transcript read-only. Preserve selection and scroll on tab or layout switch. Empty shows No changes / No subagents. Error affords retry. |
| Sessions | DB rows/FTS with selection-only open | Search title and matching messages. Render time/status, active tick, and supports exact ID via palette. Selection loads genuine thread by ID and restores its draft/anchor. Open/read-only and Resume are different actions. Disable unavailable mutations with an explicit reason. |
| Command Palette and Help | Clap command catalog and local shortcuts | Ctrl+K opens one searchable command catalog, with F2 and a reachable chrome action fallback. Rank exact names/IDs then prefix then word match, recently used breaks ties. Show key shortcuts and unavailable reasons. Require a separate confirmation for destructive or persistent actions. Generate F1 Help from the same normalized key/action registry. |

### [I] Approval and Question details

```text
[!] Approval | execute_command
Target: workspace / Reason: shell command
[A] Allow once  [S] Scopes  [D] Deny  [I] Inspect  [Esc] Defer

[!] Approval | Web Fetch
Host: docs.example.org / Reason: external read
[A] Allow once  [D] Deny  [I] Inspect  [Esc] Defer

Question | Choose a target
> ( ) CLI only
  ( ) CLI and Desktop
[Tab] Next control  [Enter] Select  [F5] Submit  [Esc] Defer
```

Show `[S] Session/Always` or the exact eligible scope labels only if the runtime allows those scopes. The scope picker expands their consequences and binds the choice to the live approval. If core supports only current run, call it This run. Under Ask/Auto-safe, ExternalWebRead has per-call host-bound consent with no S control. An injection-pause request stays explicit in every mode. Incoming gates announce in the footer without taking focus from a draft. An active, focused gate alone consumes its letter keys. On resolution, restore saved focus and scroll unless the user has moved on. Old cards and replayed events are read-only.

### [I] Picker and inspector content

These are content rows inside the existing overlay or split rectangle. The active control always keeps its `>` marker when styles are off. Provider names below illustrate layout with fixture data.

```text
Model Picker                  Access Picker
> model query                 > Ask permissions
  Cloud / Connected             Auto-approve safe
  > openai/gpt-5                Full access [!]
  Local Models / Ollama
    local-model / Ready       Plan: off
  Local Models / LM Studio    Next turn only
    Unavailable / Retry       Enter select / Esc back

Sessions                      Subagents
> CLI research                > Review docs   Working
  * CLI audit / Running         Inspect diff  Done [ok]
    Release notes / Done      Enter inspect / Esc back
Enter open / Esc back

/ actions                     @ workspace
> /models                     > docs/ROADMAP.md
  /status                       docs/SRS.md
Enter open / Tab complete     Enter insert / Esc back
```

### [I] Terminal hyperlinks

Keep a display label and normalized target separate from raw Markdown. Allow explicit HTTP/HTTPS links without userinfo, and resolve workspace-relative file links inside the canonical current workspace with optional validated line/column. Treat terminal controls in targets as invalid. OSC-8 is opt-in and capability-gated. Generate sequences at the backend boundary from validated spans, closing each link at each wrapped row/clip boundary before painting following text. Ratatui cells retain text/styles; verify that hyperlink invalidation participates in redraw even when same text changes target. Fallback is visible readable label plus Inspect/Copy target. Never open a link automatically. Plain/no-color/machine paths emit no OSC-8. [Codex hyperlink implementation and tests](https://github.com/openai/codex/blob/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/terminal_hyperlinks.rs) · [OSC-8 terminal support](https://github.com/Alhadis/OSC8-Adoption)

## [I] Key map

Dispatch priority is emergency Stop for an active run, focused dialog/widget, focused base panel, then global fallback. Compose/filter text never triggers another panel's letter actions. Resolve key press versus repeat once, only repeated navigation/editing is allowed. Use optional shortcuts only when normalized by the host. Keyboard equivalents in palette and focus traversal cover OS interception.

| Keys | Scope | Behavior and portability |
|---|---|---|
| Ctrl+C | Any focus during a live or waiting run | Request Stop once and show Cancel requested until runtime receipt. Repeats keep waiting. |
| Ctrl+C | Idle | Close transient focus first. From base view request exit confirmation, retaining any draft. Explicit confirmation quits with last run outcome. |
| Ctrl+D | Base, idle with empty draft and no gate | Quit; otherwise ignored. Palette Exit uses same confirmation if draft exists. |
| F1 | Base or focused view | Open Help and preserve return focus. In Help, F1/Esc closes. |
| Ctrl+K / F2 | Base and non-confirming views | Command Palette. Ctrl+K is intentionally reserved from editor line deletion. F2 and tab-reachable Commands target are fallback. |
| Tab / Shift+Tab | Base / overlay | Traverse Composer, Thread, Inspector if open, then Commands/status controls. Within modal, cycle locally. Within slash/mention popup, Tab accepts and Shift+Tab reverses selection where available. Escape always returns. |
| Esc | Popup / overlay / gate / base | Close the innermost view first, then defer focused gate. At base clears temporary selection, keeps draft and never confirms or exits. |
| Enter | Composer | Send only in verified Enter-to-send mode and when draft eligible. Add newline in legacy-safe mode. |
| Ctrl+J / Shift+Enter | Composer | Newline on distinguishable input. Hosts that conflate CR/LF or intercept Shift+Enter use the legacy-safe Enter/F5 path. |
| F5 | Composer or Question | Explicit Send / Submit answer. Other focused widgets ignore it. Reachable labeled Send action provides a fallback. |
| Arrow keys, Home, End | Composer | Grapheme movement and visual line start/end. Ctrl+Left/Right optionally move by word. |
| Backspace / Delete | Composer or filter | Remove adjacent grapheme. Undo available via local palette action. No Ctrl+Z binding on any platform. |
| /, @ | Composer at defined boundary | Open contextual selectors when typed. Else insert ordinary text. |
| Up/Down, Enter, Backspace | Popup, palette, picker, Sessions | Navigate, select, edit filter. In Sessions Enter opens selected transcript. Change filter resets selection to first match. |
| PageUp, PageDown, Home, End | Thread or scrollable list | Step viewport, jump first/last. Thread End jumps to latest and resumes follow. Lists keep selected item visible. |
| Up/Down, Enter | Thread | Select previous/next block. Enter expands group, inspects link/details or activates a focused affordance. |
| Ctrl+F | Base / Thread | Find in thread. Enter next, Shift+Enter previous where reliable, Up/Down portable alternative, Esc restore. |
| Ctrl+P / Ctrl+R | Base live run | Request Pause / Resume when real runtime action is available. Palette alternatives cover host interception. No pause/resume from query fields. |
| A/D/I, S | Focused Approval | Allow once, Deny, Inspect, eligible scope picker. Case-insensitive literal key input, with no default Enter approval. |
| Up/Down, Space, Enter | Focused Question | Select or toggle according to schema. In text fields Space/Enter are text editing per schema. F5 explicitly sends. |
| Left/Right, PageUp/PageDown, Up/Down | Diff | Previous/next file, previous/next hunk, previous/next line. Horizontal scroll in focused code uses Left/Right after Enter focuses the code, Esc returns. |
| Enter / Esc | Diff, Subagents | Enter drills into selected item. Esc returns from detail or closes inspector. Use palette or focused tab controls to switch views. |
| C | Focused copy-capable Thread/Diff detail | Copy selected raw text via verified OS sink, with a palette Copy action. Report copied only on success. No Ctrl+C copy conflict. |

Windows Terminal, VS Code terminals, PowerShell with ConPTY and macOS/Linux emulators all get the same action names. Test host key delivery separately. No required Alt chord, Shift+Enter, enhanced keyboard protocol, mouse, or Ctrl+Z. Paste events never resolve approvals or execute key shortcuts.

## Benchmark details

- [V] Codex separates bottom-pane composition/popups from conversation and approval UI. It has Markdown streaming commit snapshots, patch approval pager snapshots, transcript follow state, subagent navigation and disabled-motion status tests. [Bottom pane](https://github.com/openai/codex/tree/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/bottom_pane) · [Streaming](https://github.com/openai/codex/tree/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/streaming) · [Transcript follow](https://github.com/openai/codex/blob/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/transcript_view.rs#L703) · [Agent navigation](https://github.com/openai/codex/blob/33aab1f2c6d14a2caf30450a73e5f4cbbf2117ba/codex-rs/tui/src/app/agent_navigation.rs)
- [V] OpenCode has a searchable model dialog, typed command actions, session scroll-follow, a responsive session/sidebar arrangement, and a separate subagent view. Its inspected legacy key map uses Ctrl+P for commands and Ctrl+K for delete-to-line-end in text input. [Model dialog](https://github.com/anomalyco/opencode/blob/ec1c269ff43bee3a793bd156689318eb08d0a9d1/packages/tui/src/component/dialog-model.tsx) · [Session layout](https://github.com/anomalyco/opencode/blob/ec1c269ff43bee3a793bd156689318eb08d0a9d1/packages/tui/src/routes/session/index.tsx) · [Keymap](https://github.com/anomalyco/opencode/blob/ec1c269ff43bee3a793bd156689318eb08d0a9d1/packages/tui/src/config/v1/keybind.ts)
- [V] Ratatui `ListState` tracks offset and selected index. [Stateful list](https://github.com/ratatui/ratatui/blob/9ecdde77b658b899a447c076c264f9011df2d8a6/ratatui-widgets/src/list/state.rs)
- [I] Reuse the interaction principles in Nexora's layout and terminology. Keep Ctrl+K for its existing Nexora palette and let the modal or inspector preserve the same underlying transcript, selection and draft.

## [I] Exact ASCII reference frames

Each fenced block is the entire viewport. Blank rows are blank cells and trailing spaces are omitted in Markdown. The right edge is marked only where the layout calls for a border. The examples show a five-row composer allocation (divider, three draft-area rows, one hints row). The small screen is a full 48×12 fixture.

### Wide 140×45

```text
NEXORA  /  nexora  /  main*  /  openai/gpt-5  /  Ask permissions  /  WAITING APPROVAL  /  Ctx 32%
                                                                                                     |
> Inspect the CLI docs and explain the differences.                                                  | Diff / Subagents
                                                                                                     | -----------------------------------
  I found three policy changes and two terminal layout changes.                                      |
                                                                                                     | > docs/README.md              +2 -1
  > Read 3 files [ok]                                                                                |
    Search local history [ok]                                                                        | @@ -18,2 +18,3 @@
                                                                                                     | - Old interaction
  ## Access policy                                                                                   | + New interaction
  - Ask permissions requires consent for external reads.                                             | + Keep scroll position
  - Plan is a separate read-only intent.                                                             |
                                                                                                     |
                                                                                                     |
                                                                                                     |
  [!] Approval | Web Fetch                                                                           |
  Host: docs.example.org / Reason: external read                                                     |
  [A] Allow once  [D] Deny  [I] Inspect  [Esc] Defer                                                 |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     |
                                                                                                     | Left/Right file / PgUp/PgDn hunk
  [New output v] End to follow                                                                       |
                                                                                                     |
--------------------------------------------------------------------------------------------------------------------------------------------
> Summarize the approved changes


F1 Help / Ctrl+K Commands / Tab Focus / Ctrl+C Stop
```

### Standard 100×30

```text
NEXORA / nexora / main* / openai/gpt-5 / Auto-approve safe / WAITING FOR ANSWER / Ctx 32%

> Summarize the agent runs.

  Current run is checking local project documentation.

  > Read 3 files [ok]
    Search docs [ok]


  Question | Which detail should the final report include?
  > ( ) Summary only
    ( ) Summary and file list
  Enter select / F5 submit / Esc defer










  [New output v] End to follow
----------------------------------------------------------------------------------------------------
> Include the file list.


F1 Help / Ctrl+K Commands / Tab Focus / Ctrl+C Stop
```

### Narrow 80×24

```text
NEXORA / nexora / main* / openai/gpt-5
Ask / WAITING APPROVAL / Ctx 32%

  + Commands ---------------------------------------------------------------+
  | > model                                                                 |
  | > Model Picker                                                          |
  |   Status                                                                |
  |                                                                         |
  | Up/Down select / Enter open / Esc back                                   |
  +-------------------------------------------------------------------------+








  [!] Approval pending / Jump to approval in Commands
--------------------------------------------------------------------------------
> Compare the provider defaults.


F1 Help / F2 Commands / Tab Focus / Ctrl+C Stop
```

### Too small 48×12

```text
NEXORA

Terminal too small
Resize to at least 64 x 16.

Draft retained while resizing.
Approval pending.




Ctrl+C Stop
```
