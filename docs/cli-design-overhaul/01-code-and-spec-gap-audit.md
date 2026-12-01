# 01 · Nexora CLI code and specification gap audit

Review basis for Phase 1. **[V]** means inspected repository source, Git history, or a published specification at the cited revision. **[I]** means a proposed change or interpretation. The audit is static. Provider availability and current model IDs were not probed against live authenticated accounts.

## Baseline and stack

- [V] `main` is `e788be6b0afb124aa9b82dc3abc582791560fdad`, the stack tip is `dab030d818494231f0cc00308a6f57c488526fa3`, and their merge base is `bc7eae8fe4676cc1ca7b97209bd01e2147e55fc6`. The two sides have 35 and 17 unique commits respectively. The required `git diff main...origin/task/oci-cli-4b6b` reports 197 paths with Git's rename detection. Its reverse three-dot comparison reports 168. The direct tip-to-tip comparison reports 322. The appendix supplies the path ledger. [Branch comparison](https://github.com/sshdw/Nexora/compare/e788be6b0afb124aa9b82dc3abc582791560fdad...dab030d818494231f0cc00308a6f57c488526fa3)
- [V] The requested PR heads are all ancestors of #363. The numbered interval also includes Desktop work inherited through the common base. A PR number alone cannot determine replay order. [Stack tip](https://github.com/sshdw/Nexora/pull/363)
- [V] The public checkout does not track an `AGENTS.md` at the root or in the audited paths. The explicit exclusions and Desktop-only subscription boundary in the request apply. The old CLI brief cites a local theme spec. The tracked October 15 owner override, binding amendments, and checked-in Stage 13 roadmap are sufficient to resolve palette and access terminology. [CLI brief](../NEXORA-CLI-DESIGN-BRIEF.md#01-machine-contract-english--for-implementers) · [Roadmap](../ROADMAP.md#stage-13--design-system-information-architecture--uiux-overhaul)

| PR head | [V] Relation to the two baselines |
|---|---|
| [#351](https://github.com/sshdw/Nexora/pull/351) `bcc3db5` | Shared provider/model/config surface. |
| [#352](https://github.com/sshdw/Nexora/pull/352) `c261636` | Non-interactive foundation and machine frames. Its history includes the earlier shared-agent run. |
| [#353](https://github.com/sshdw/Nexora/pull/353) `0002b9a` | Interactive shell and follow-up comment corrections. |
| [#354](https://github.com/sshdw/Nexora/pull/354) `7829084` | Inherited sign-in fixes. |
| [#355](https://github.com/sshdw/Nexora/pull/355) `42672b6` | TUI depth scaffold, ASCII diff marker, fixture line-ending fix. |
| [#356](https://github.com/sshdw/Nexora/pull/356) `b0c7248` | Inherited Windows sandbox test fix. |
| [#357](https://github.com/sshdw/Nexora/pull/357) `029df73` | Inherited macOS sandbox startup and CI fixes. |
| [#358](https://github.com/sshdw/Nexora/pull/358) `ccb437f` | Inherited Desktop steps, Plan and approval UI. |
| [#359](https://github.com/sshdw/Nexora/pull/359) `adcc25d` | Provider host spawner and runtime extraction, plus Desktop catalog test path. |
| [#360](https://github.com/sshdw/Nexora/pull/360) `c6b79ab` | Inherited Desktop composer, skills discovery and motion. |
| [#361](https://github.com/sshdw/Nexora/pull/361) `d810a4f` | Inherited Desktop PTY panel. |
| [#362](https://github.com/sshdw/Nexora/pull/362) `59aa8db` | Inherited Desktop monochrome controls and OAuth fixes. |
| [#363](https://github.com/sshdw/Nexora/pull/363) `dab030d` | Real interactive and batch run wiring, live sources, clipboard license and approval-test fixes. |

## What the CLI stack actually delivers

| Surface | [V] Branch behavior | [I] Design or integration action |
|---|---|---|
| Entry points, storage and exits | `main.rs` opens fullscreen for bare `nexora` with stdin, stdout and stderr all TTYs. Redirected bare invocation exits 2 with guidance. Doctor, providers list, models list, config get/set, auth set and run are dispatched through Clap. Doctor is read-only. Main's CLI ships the original stub and doctor. [CLI entry](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/main.rs#L133) | Retain streams, flags, exit values and offline command behavior. A TUI action may advertise only a route it can execute. |
| Machine run | `CliAgentHost` resolves executor/credentials, creates a conversation and uses the runtime registry. Interactive and batch host modes differ at approval. Machine frames carry `schema_version`. Current JSON is one object for one frame and an array for multiple, while JSONL emits one object per line. The collector builds output from accumulated frames. [Run host](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/run.rs#L918) · [Renderer](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/run.rs#L1067) | Pin current wire behavior, including approved aliases only if Clap advertises them. Any incremental JSONL delivery or new envelope needs a separate compatibility decision. |
| Shared code and packaging | Stack moves application/infrastructure from Desktop into `nexora-runtime`, adds `AsyncSpawner`, typed error mapping and Desktop command adapters, and moves provider facts plus settings repo to core. CLI has a scoped Tokio HTTP reactor, while reducer and run/forwarder paths use std channels/threads. CI, both lockfiles and deny rules change. [Runtime extraction](https://github.com/sshdw/Nexora/pull/359) · [CLI dependencies](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/Cargo.toml) | Keep Desktop as an adapter to shared behavior. Consolidate provider facts after updating them. Keep network, credentials, host UI, and runtime ownership out of domain core. Reconcile the brief's absolute Tokio wording with the scoped exception documented in the manifest. |
| Header, render and capabilities | One-line status, capped 100-column feed, layouts at 120/80/40 columns and minimum 10 rows. Sessions, Diff, Palette and Help replace the timeline. The palette is largely neutral already. Colors are boolean, and explicit `--color always` can beat `NO_COLOR` and `TERM=dumb`. [Layout](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/layout.rs#L10) · [Capabilities](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/capabilities.rs#L60) | Add trustworthy git dirtiness, effective access, sourced context percentage, typed color tiers, strict plain precedence and a width/height-gated inspector. |
| Thread and steps | Frame-to-entry reducer, grouped/folded tool events, freeze/held scroll state and new entries. A submit acceptance currently calls `follow_tail`; gate frames load approvals. Rendering is timeline text, without a full Markdown block model, link spans or distinct structured questions. [Reducer](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/app.rs#L967) · [Renderer](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/render.rs#L195) | Anchor by content identity through reflow and streaming, preserve folds, and project typed agent prose, tool output and questions separately. |
| Approval and cancellation | Runtime source reads one live pending approval and derives display risk from shell/tool name. Timeline accepts A/D/I/Esc, with A/D resolved via the real registry. A question can land in the same waiting state as approval. Overlays consume input before the existing cancellation dispatch. [Sources](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/sources.rs#L485) · [Key routing](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/app.rs#L1119) | Drive labels and offered scopes from the live policy result. Distinguish question and approval identity. Preserve stop from every focus, and keep inspection/defer side-effect free. |
| Composer | Multiline editing, submit receipt/rejection, LF mapping and focus restoration exist. Crossterm paste is ignored and LF handling alone does not prove CR/Enter paste safety. No slash/mention selectors or provider/access picker in the overlay enum. [Events](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/events.rs#L91) · [Composer](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/composer.rs) | Add atomic bracketed paste and a verified legacy submission gesture. Index local slash and mention actions with a shared available-action policy. |
| Sessions | Persisted conversation/run rows and FTS search are real. No-run conversations are omitted. Enter reports a local selection and `LoopCmd::OpenSession` is ignored by the loop. Delete enters a confirm-looking state before reporting unavailable. The run host creates a fresh conversation per launch. [Sources](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/sources.rs#L315) · [Loop](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/mod.rs#L210) | Load a selected transcript by ID, preserve session drafts and wire explicit Continue via the shared service. Expose mutation actions as they become real. Historical approvals are display only. |
| Diff, palette and diagnostics | Read-only workspace diff over version control, file/hunk navigation, copy through an OS sink, Clap-derived action metadata and local runnable actions. `RunCommand` is a no-op in the UI loop. Help covers handled keys. [Sources](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/sources.rs#L390) · [Actions](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/tui/sources.rs#L645) | Label workspace snapshot scope, keep Diff read-only, add typed child inspection and honest disabled reasons. Real session-specific diffs need shared checkpoints or run provenance. |

## Stage 12 parity and merge ownership

| Stage | [V] Main versus stack | [I] Reconciliation and acceptance |
|---|---|---|
| 12.0 · contracts | Main amends SRS §19, architecture and persistence notes. DB stays v17. Stack diverges before this amendment. [SRS](../SRS.md#19-stage-12-runtime-stabilization-unified-3-mode-access-web-tools--local-models) · [Database](../DATABASE.md#stage-12-persistence-notes-no-schema-migration) | Integrate runtime relocation against the newest behavior. Use existing settings and persistence repositories, with no new schema for Stage 12 parity. |
| 12.1 · stabilization | Main adds streaming Markdown fixes, smart scroll, normalized `ask_user_question`, IPC formatting and PTY resize synchronization. Stack has a separate reducer and wire projection and predates those changes. [Stage 12 PR 1](https://github.com/sshdw/Nexora/pull/367) | Share typed run/question outcomes and error classification. Adapt 48px scroll semantics to terminal rows. Desktop has a PTY UI and IPC, while a terminal Shell view is outside this first TUI cut. |
| 12.2 · ChatGPT OAuth | Main updates dynamic client, plan-list fallback, client ID handling, 120s skew tolerance and missing scope. Stack extraction moved the older OAuth/provider files. [Stage 12 PR 2](https://github.com/sshdw/Nexora/pull/368) | Preserve fixes and compatibility for Desktop. Keep `chatgpt_subscription` absent from CLI lists, login, picker and accepted launch paths, including migrated defaults. |
| 12.3 · catalog and metadata | Stack catalog has `xkiro` in provider facts/tests. Main hides it from selectable providers and still resolves compatibility IDs internally. Main still lists `opencode_zen`. `ApiModelMetadata`, connection probing and capability cascade changed on main. [Catalog PR](https://github.com/sshdw/Nexora/pull/369) · [Provider registry](https://github.com/sshdw/Nexora/blob/e788be6/src-tauri/src/infrastructure/providers/registry.rs#L153) · [Metadata](https://github.com/sshdw/Nexora/blob/e788be6/src-tauri/src/infrastructure/providers/metadata.rs#L22) | Adopt main as the catalog baseline. Reconcile provider/model IDs, fallback, supported sets and rate keys together. Hide removed and deprecated IDs from discovery, defaults and new selection. Treat explicit old records as a migration diagnostic with a compatible read path. Allow deliberate custom IDs on eligible connections. Retain conditional Zen deprecation pending a current authorized probe. Resolve each field independently as ManualOverride → Live API → BuiltInCatalog/FamilyRules → Unknown, including `max_output_tokens`. Preserve secret-free connection diagnostics and unknown limits. |
| 12.4 · access | Stack accepts the three autonomy strings through `run.rs`, but still inherits the earlier separate read-only access profile and older run/preset glue. Main adds personal `agent.full_access_acknowledged`, legacy `read_only` compatibility and unified effective policy. [CLI options](https://github.com/sshdw/Nexora/blob/dab030d/apps/nexora-cli/src/run.rs#L122) · [Policy PR](https://github.com/sshdw/Nexora/pull/370) | Map to Ask permissions / Auto-approve safe / Full access. Model Plan separately. Show effective mode after workspace/parent ceilings. A run override never writes acknowledgement or elevates repository defaults. Keep deny-wins, checkpoint, audit, stop, boundary, timeout and redaction semantics owned by runtime. |
| 12.5–6 · Web | Main owns `application/web`, native `web_search`/`web_fetch`, `ExternalWebRead`, and settings integration. These paths and typed risk are missing from stack runtime. [Web foundation](https://github.com/sshdw/Nexora/pull/371) · [Tool governance](https://github.com/sshdw/Nexora/pull/372) | Move main's subsystem with tests. Respect default-off and Plan/offline visibility. Under Ask/Auto-safe offer host-bound once/deny only. Full access relies on the runtime's acknowledgement and injection-pause rules. Use keyless DDG or configured backends with existing keyring handling. Preserve bounded fetch, SSRF and sanitization behavior. |
| 12.7–8 · local runtimes | Main adds `local_models.rs`, provider adapters under `infrastructure/providers/local`, validated loopback keyless execution, caching, timeout and Desktop capabilities/picker plumbing. Stack provider path is static catalog plus credential resolution. [Foundation](https://github.com/sshdw/Nexora/pull/373) · [Wiring](https://github.com/sshdw/Nexora/pull/374) | Share discovery for Ollama, LM Studio, llama.cpp and local OpenAI-compatible. List only configured/eligible connections. Discover asynchronously, with retry and per-connection isolation, and keep discovered metadata in memory. Revalidate local identity and endpoint at execution. Do not coerce Unknown to unsupported/zero. |

[I] Produce a move map from each Desktop application/infrastructure module to its runtime counterpart before integration. For each relocated path, transfer main's behavioral changes and the stack's interface adaptations. Pay particular attention to access/dispatch/registry, observation sanitization, web definitions, credential resolution, metadata/cache invalidation, context stats, command errors, startup re-exports, dependencies, and Desktop front-end fixture paths. Conflicts that compile can still select old behavior, so require matching fixtures from both hosts.

### Provider shortlist changes by ID

[V] The two pinned snapshots disagree on which IDs appear in their static lists. IDs below are Git evidence, without a claim of live provider availability. [Main provider catalog](https://github.com/sshdw/Nexora/blob/e788be6/src-tauri/src/infrastructure/providers/catalog.rs) · [Stack provider catalog](https://github.com/sshdw/Nexora/blob/dab030d/crates/nexora-core/src/catalog.rs)

| Provider / list | Main only | Stack only |
|---|---|---|
| Anthropic | `claude-opus-4-20250514`, `claude-sonnet-4-20250514` | `claude-opus-4-8`, `claude-sonnet-5` |
| Gemini | `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.5-pro` | `gemini-3.1-flash-lite`, `gemini-3.1-pro-preview`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.6-flash` |
| Gemini Lite subset | `gemini-2.5-flash-lite` | `gemini-3.1-flash-lite`, `gemini-3.5-flash`, `gemini-3.5-flash-lite` |
| OpenAI | `gpt-4.1`, `gpt-4o`, `gpt-5`, `o3`, `o4-mini` | `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra` |
| DeepSeek | `deepseek-flash`, `deepseek-v4-pro` | `deepseek-chat`, `deepseek-reasoner` |
| Groq | `llama-3.1-8b-instant`, `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3-32b` | `deepseek-r1-distill-llama-70b`, `meta-llama/llama-4-scout-17b-16e-instruct`, `qwen-qwq-32b` |
| xAI | `grok-4.7` | `grok-2-vision-1212` |

[V] Static model-ID sets agree for MiniMax, Mistral, Moonshot, NVIDIA, OpenCode Zen, OpenRouter, Qwen, xKiro and Z.ai. This comparison covers list membership. xKiro visibility still differs. The older stack metadata struct has input/context, efforts, thinking, attachments and tools, but no output limit. Main adds `max_output_tokens` and typed probe errors. [Main metadata](https://github.com/sshdw/Nexora/blob/e788be6/src-tauri/src/infrastructure/providers/metadata.rs#L22) · [Stack metadata](https://github.com/sshdw/Nexora/blob/dab030d/crates/nexora-runtime/src/infrastructure/providers/metadata.rs#L20)

[I] In the parity PR, reconcile each shortlist against the official endpoint or current provider documentation with the intended connection class. Recheck exact IDs, visibility, default eligibility and rate provenance in one pass. Unsupported or unverified replacements stay out of new selections until confirmed. Preserve individually configured, eligible custom IDs and report actionable diagnostics when connection metadata is unavailable.

## CLI brief and Stage 13 reconciliation

- [V] CLI brief §0.1 and the October 15 override already supersede §4.3 and §19 decorative amber. §11.2 already lists three autonomy values. The fourth entry is the old runtime access profile, not an alternate binding CLI design. The final 2.0 brief §§13–16 contains useful micro-interactions alongside older color advice. Stage 13 specifies a neutral elevation ladder and instant frequent actions. [CLI brief](../NEXORA-CLI-DESIGN-BRIEF.md) · [2.0 brief](../NEXORA-DESIGN-BRIEF-2.0-FINAL.md)
- [I] Modernize §0.1/§§2–3 for the actual runtime boundary and provider-reactor exception. Retain shared storage/keyring and Desktop-only boundaries. Align §§4–5 and §19 on neutral text/elevation/focus with color reserved for state. Keep distinctions between branch name and verified dirty state. Map ContextRing to a compact text percentage and details.
- [I] Modernize §§5–8 for Composer, Thread, AgentRunSteps, Approval, Question, Command Palette, Model Picker, Access Picker, Sessions and inspector tabs. Carry forward scroll hold, tool folding, focus memory, approval return point, quiet copy, No-Op Honesty and Stable Streaming. Drop the fake delete confirmation. Leave unattested pause/resume, retry, checkpoint and budget actions unavailable until backed by a typed result.
- [I] Align §§9–10 on advertised Clap grammar, Win32-safe bindings, machine envelopes, stdin policy and explicit stop. Preserve exit codes and stdout/stderr. Keep §11 policy behavior sourced from SRS §19, §§12–14 grounded in terminal capabilities and verified restoration, and §§15–18 grounded in redaction, read-only diagnostics, fixture-backed stability and real host testing.
- [V] At the pinned main revision Stage 13 UI-PRs 0–3 have landed. UI-PRs 4–6 are described in the roadmap. The stack contains earlier Desktop steps/composer/PTY work through the common base. [Latest main merge](https://github.com/sshdw/Nexora/pull/378) · [Stage 13](../ROADMAP.md#stage-13--design-system-information-architecture--uiux-overhaul)
- [I] Translate Stage 13 by outcome. UI-PR 1 yields neutral terminal roles and instant focus. UI-PR 2 yields stable layout and Sessions. UI-PR 3 yields compact composer and pickers. UI-PR 4 yields structured transcript and interactions. UI-PR 5 yields an on-demand inspector in cells. UI-PR 6 yields consistent configuration and terminal dark/light smoke coverage. Desktop-only dock geometry, CSS motion, screenshot attachment and PTY parity are outside the initial terminal design.

[I] Review [tokens](02-tui-visual-system-and-tokens.md), [components](03-tui-component-ia-and-wireframes.md) and [integration/test gates](04-implementation-and-test-roadmap.md) as a package.

## Path ledger

[V] Git name-status from the pinned revisions. Each comparison is exhaustive at the path level. Rename rows report source and destination. The preceding tables classify semantic changes and integration ownership.

<details>
<summary>CLI changes since the fork</summary>

```text
M  .github/workflows/ci.yml
M  Cargo.lock
M  Cargo.toml
M  apps/nexora-cli/Cargo.toml
A  apps/nexora-cli/src/auth.rs
A  apps/nexora-cli/src/config.rs
A  apps/nexora-cli/src/error.rs
M  apps/nexora-cli/src/main.rs
A  apps/nexora-cli/src/models.rs
A  apps/nexora-cli/src/provider_reactor.rs
A  apps/nexora-cli/src/providers.rs
A  apps/nexora-cli/src/run.rs
A  apps/nexora-cli/src/store.rs
A  apps/nexora-cli/src/tui/app.rs
A  apps/nexora-cli/src/tui/capabilities.rs
A  apps/nexora-cli/src/tui/composer.rs
A  apps/nexora-cli/src/tui/events.rs
A  apps/nexora-cli/src/tui/glyphs.rs
A  apps/nexora-cli/src/tui/layout.rs
A  apps/nexora-cli/src/tui/mod.rs
A  apps/nexora-cli/src/tui/render.rs
A  apps/nexora-cli/src/tui/sources.rs
A  apps/nexora-cli/src/tui/terminal.rs
A  apps/nexora-cli/src/tui/tests.rs
A  apps/nexora-cli/tests/providers_config.rs
A  apps/nexora-cli/tests/run_contract.rs
A  apps/nexora-cli/tests/tui_contract.rs
A  crates/nexora-core/src/catalog.rs
M  crates/nexora-core/src/error.rs
M  crates/nexora-core/src/lib.rs
M  crates/nexora-core/src/storage/repository/mod.rs
A  crates/nexora-core/src/storage/repository/settings.rs
A  crates/nexora-runtime/Cargo.toml
R099  src-tauri/src/application/agent/access.rs  crates/nexora-runtime/src/application/agent/access.rs
R100  src-tauri/src/application/agent/action_memory.rs  crates/nexora-runtime/src/application/agent/action_memory.rs
R098  src-tauri/src/application/agent/activity.rs  crates/nexora-runtime/src/application/agent/activity.rs
R099  src-tauri/src/application/agent/approval.rs  crates/nexora-runtime/src/application/agent/approval.rs
R100  src-tauri/src/application/agent/assembly.rs  crates/nexora-runtime/src/application/agent/assembly.rs
R100  src-tauri/src/application/agent/budget.rs  crates/nexora-runtime/src/application/agent/budget.rs
R099  src-tauri/src/application/agent/checkpoints.rs  crates/nexora-runtime/src/application/agent/checkpoints.rs
R100  src-tauri/src/application/agent/compaction.rs  crates/nexora-runtime/src/application/agent/compaction.rs
R099  src-tauri/src/application/agent/control.rs  crates/nexora-runtime/src/application/agent/control.rs
R100  src-tauri/src/application/agent/dispatch.rs  crates/nexora-runtime/src/application/agent/dispatch.rs
R100  src-tauri/src/application/agent/dispatch/tests.rs  crates/nexora-runtime/src/application/agent/dispatch/tests.rs
R099  src-tauri/src/application/agent/e2e.rs  crates/nexora-runtime/src/application/agent/e2e.rs
R100  src-tauri/src/application/agent/errors.rs  crates/nexora-runtime/src/application/agent/errors.rs
R100  src-tauri/src/application/agent/governance.rs  crates/nexora-runtime/src/application/agent/governance.rs
R100  src-tauri/src/application/agent/history.rs  crates/nexora-runtime/src/application/agent/history.rs
R100  src-tauri/src/application/agent/injection.rs  crates/nexora-runtime/src/application/agent/injection.rs
R099  src-tauri/src/application/agent/inspect.rs  crates/nexora-runtime/src/application/agent/inspect.rs
R100  src-tauri/src/application/agent/lifecycle.rs  crates/nexora-runtime/src/application/agent/lifecycle.rs
R099  src-tauri/src/application/agent/mod.rs  crates/nexora-runtime/src/application/agent/mod.rs
R098  src-tauri/src/application/agent/permissions.rs  crates/nexora-runtime/src/application/agent/permissions.rs
R100  src-tauri/src/application/agent/persistence.rs  crates/nexora-runtime/src/application/agent/persistence.rs
R100  src-tauri/src/application/agent/pipeline.rs  crates/nexora-runtime/src/application/agent/pipeline.rs
R096  src-tauri/src/application/agent/plan.rs  crates/nexora-runtime/src/application/agent/plan.rs
R100  src-tauri/src/application/agent/pricing.rs  crates/nexora-runtime/src/application/agent/pricing.rs
R100  src-tauri/src/application/agent/prompts.rs  crates/nexora-runtime/src/application/agent/prompts.rs
R099  src-tauri/src/application/agent/question.rs  crates/nexora-runtime/src/application/agent/question.rs
R100  src-tauri/src/application/agent/redaction.rs  crates/nexora-runtime/src/application/agent/redaction.rs
R098  src-tauri/src/application/agent/registry.rs  crates/nexora-runtime/src/application/agent/registry.rs
R100  src-tauri/src/application/agent/resume.rs  crates/nexora-runtime/src/application/agent/resume.rs
R100  src-tauri/src/application/agent/roles.rs  crates/nexora-runtime/src/application/agent/roles.rs
R100  src-tauri/src/application/agent/runner.rs  crates/nexora-runtime/src/application/agent/runner.rs
R099  src-tauri/src/application/agent/sandbox.rs  crates/nexora-runtime/src/application/agent/sandbox.rs
R100  src-tauri/src/application/agent/self_audit.rs  crates/nexora-runtime/src/application/agent/self_audit.rs
R099  src-tauri/src/application/agent/service.rs  crates/nexora-runtime/src/application/agent/service.rs
R099  src-tauri/src/application/agent/shell_policy.rs  crates/nexora-runtime/src/application/agent/shell_policy.rs
R099  src-tauri/src/application/agent/shutdown.rs  crates/nexora-runtime/src/application/agent/shutdown.rs
R100  src-tauri/src/application/agent/snapshots.rs  crates/nexora-runtime/src/application/agent/snapshots.rs
R099  src-tauri/src/application/agent/spend.rs  crates/nexora-runtime/src/application/agent/spend.rs
R100  src-tauri/src/application/agent/stress.rs  crates/nexora-runtime/src/application/agent/stress.rs
R099  src-tauri/src/application/agent/subagents/mod.rs  crates/nexora-runtime/src/application/agent/subagents/mod.rs
R100  src-tauri/src/application/agent/subagents/tests.rs  crates/nexora-runtime/src/application/agent/subagents/tests.rs
R100  src-tauri/src/application/agent/subagents/worktree.rs  crates/nexora-runtime/src/application/agent/subagents/worktree.rs
R099  src-tauri/src/application/agent/tasks/mod.rs  crates/nexora-runtime/src/application/agent/tasks/mod.rs
R100  src-tauri/src/application/agent/tasks/prompts.rs  crates/nexora-runtime/src/application/agent/tasks/prompts.rs
R098  src-tauri/src/application/agent/tasks/registry.rs  crates/nexora-runtime/src/application/agent/tasks/registry.rs
R099  src-tauri/src/application/agent/tasks/run_loop.rs  crates/nexora-runtime/src/application/agent/tasks/run_loop.rs
R095  src-tauri/src/application/agent/tasks/service.rs  crates/nexora-runtime/src/application/agent/tasks/service.rs
R098  src-tauri/src/application/agent/tools.rs  crates/nexora-runtime/src/application/agent/tools.rs
R099  src-tauri/src/application/agent/tools/command.rs  crates/nexora-runtime/src/application/agent/tools/command.rs
R100  src-tauri/src/application/agent/tools/definitions.rs  crates/nexora-runtime/src/application/agent/tools/definitions.rs
R100  src-tauri/src/application/agent/tools/diagnostics.rs  crates/nexora-runtime/src/application/agent/tools/diagnostics.rs
R100  src-tauri/src/application/agent/tools/executor.rs  crates/nexora-runtime/src/application/agent/tools/executor.rs
R100  src-tauri/src/application/agent/tools/output.rs  crates/nexora-runtime/src/application/agent/tools/output.rs
R100  src-tauri/src/application/agent/tools/path_safety.rs  crates/nexora-runtime/src/application/agent/tools/path_safety.rs
R100  src-tauri/src/application/agent/tools/search.rs  crates/nexora-runtime/src/application/agent/tools/search.rs
R092  src-tauri/src/application/agent/work_queue.rs  crates/nexora-runtime/src/application/agent/work_queue.rs
R099  src-tauri/src/application/attachments.rs  crates/nexora-runtime/src/application/attachments.rs
R096  src-tauri/src/application/capabilities.rs  crates/nexora-runtime/src/application/capabilities.rs
R097  src-tauri/src/application/compat.rs  crates/nexora-runtime/src/application/compat.rs
R095  src-tauri/src/application/confirmations.rs  crates/nexora-runtime/src/application/confirmations.rs
R094  src-tauri/src/application/context_stats.rs  crates/nexora-runtime/src/application/context_stats.rs
R099  src-tauri/src/application/conversations.rs  crates/nexora-runtime/src/application/conversations.rs
R098  src-tauri/src/application/data_management.rs  crates/nexora-runtime/src/application/data_management.rs
R098  src-tauri/src/application/debt.rs  crates/nexora-runtime/src/application/debt.rs
R099  src-tauri/src/application/dep_inventory.rs  crates/nexora-runtime/src/application/dep_inventory.rs
R098  src-tauri/src/application/execution.rs  crates/nexora-runtime/src/application/execution.rs
R099  src-tauri/src/application/export.rs  crates/nexora-runtime/src/application/export.rs
R098  src-tauri/src/application/flags.rs  crates/nexora-runtime/src/application/flags.rs
R098  src-tauri/src/application/github.rs  crates/nexora-runtime/src/application/github.rs
R095  src-tauri/src/application/import/conversations.rs  crates/nexora-runtime/src/application/import/conversations.rs
R098  src-tauri/src/application/import/mod.rs  crates/nexora-runtime/src/application/import/mod.rs
R098  src-tauri/src/application/import/setup.rs  crates/nexora-runtime/src/application/import/setup.rs
R099  src-tauri/src/application/managed_attachments.rs  crates/nexora-runtime/src/application/managed_attachments.rs
R100  src-tauri/src/application/mcp/http.rs  crates/nexora-runtime/src/application/mcp/http.rs
R100  src-tauri/src/application/mcp/jsonrpc.rs  crates/nexora-runtime/src/application/mcp/jsonrpc.rs
R097  src-tauri/src/application/mcp/mod.rs  crates/nexora-runtime/src/application/mcp/mod.rs
R098  src-tauri/src/application/mcp/oauth.rs  crates/nexora-runtime/src/application/mcp/oauth.rs
R100  src-tauri/src/application/mcp/stdio.rs  crates/nexora-runtime/src/application/mcp/stdio.rs
R100  src-tauri/src/application/mcp/url_safety.rs  crates/nexora-runtime/src/application/mcp/url_safety.rs
R100  src-tauri/src/application/mod.rs  crates/nexora-runtime/src/application/mod.rs
R052  src-tauri/src/application/model_catalog.rs  crates/nexora-runtime/src/application/model_catalog.rs
R097  src-tauri/src/application/privacy.rs  crates/nexora-runtime/src/application/privacy.rs
R099  src-tauri/src/application/project_dir.rs  crates/nexora-runtime/src/application/project_dir.rs
R100  src-tauri/src/application/prompt_context/git.rs  crates/nexora-runtime/src/application/prompt_context/git.rs
R100  src-tauri/src/application/prompt_context/git/pack.rs  crates/nexora-runtime/src/application/prompt_context/git/pack.rs
R100  src-tauri/src/application/prompt_context/io.rs  crates/nexora-runtime/src/application/prompt_context/io.rs
R090  src-tauri/src/application/prompt_context/mod.rs  crates/nexora-runtime/src/application/prompt_context/mod.rs
R099  src-tauri/src/application/prompt_context/skills.rs  crates/nexora-runtime/src/application/prompt_context/skills.rs
R100  src-tauri/src/application/prompt_context/tests.rs  crates/nexora-runtime/src/application/prompt_context/tests.rs
R099  src-tauri/src/application/prompt_context/workspace.rs  crates/nexora-runtime/src/application/prompt_context/workspace.rs
R097  src-tauri/src/application/prompts.rs  crates/nexora-runtime/src/application/prompts.rs
R096  src-tauri/src/application/providers.rs  crates/nexora-runtime/src/application/providers.rs
R094  src-tauri/src/application/pty_terminal.rs  crates/nexora-runtime/src/application/pty_terminal.rs
R099  src-tauri/src/application/refactor_apply.rs  crates/nexora-runtime/src/application/refactor_apply.rs
R099  src-tauri/src/application/release.rs  crates/nexora-runtime/src/application/release.rs
R099  src-tauri/src/application/repo_audit.rs  crates/nexora-runtime/src/application/repo_audit.rs
R099  src-tauri/src/application/routing.rs  crates/nexora-runtime/src/application/routing.rs
R099  src-tauri/src/application/search.rs  crates/nexora-runtime/src/application/search.rs
R098  src-tauri/src/application/settings.rs  crates/nexora-runtime/src/application/settings.rs
R098  src-tauri/src/application/system.rs  crates/nexora-runtime/src/application/system.rs
R099  src-tauri/src/application/terminal.rs  crates/nexora-runtime/src/application/terminal.rs
R099  src-tauri/src/application/testgen.rs  crates/nexora-runtime/src/application/testgen.rs
R097  src-tauri/src/application/version_control/commit_message.rs  crates/nexora-runtime/src/application/version_control/commit_message.rs
R097  src-tauri/src/application/version_control/conflicts.rs  crates/nexora-runtime/src/application/version_control/conflicts.rs
R099  src-tauri/src/application/version_control/mod.rs  crates/nexora-runtime/src/application/version_control/mod.rs
R097  src-tauri/src/application/version_control/mutate.rs  crates/nexora-runtime/src/application/version_control/mutate.rs
R100  src-tauri/src/application/version_control/paths.rs  crates/nexora-runtime/src/application/version_control/paths.rs
R099  src-tauri/src/application/version_control/review.rs  crates/nexora-runtime/src/application/version_control/review.rs
R098  src-tauri/src/application/version_control/status.rs  crates/nexora-runtime/src/application/version_control/status.rs
R096  src-tauri/src/application/version_control/workflow.rs  crates/nexora-runtime/src/application/version_control/workflow.rs
R096  src-tauri/src/application/workspace.rs  crates/nexora-runtime/src/application/workspace.rs
A  crates/nexora-runtime/src/async_spawner.rs
A  crates/nexora-runtime/src/command_error_mapping.rs
R099  src-tauri/src/infrastructure/database.rs  crates/nexora-runtime/src/infrastructure/database.rs
R099  src-tauri/src/infrastructure/logging.rs  crates/nexora-runtime/src/infrastructure/logging.rs
R100  src-tauri/src/infrastructure/mod.rs  crates/nexora-runtime/src/infrastructure/mod.rs
R098  src-tauri/src/infrastructure/providers/anthropic.rs  crates/nexora-runtime/src/infrastructure/providers/anthropic.rs
A  crates/nexora-runtime/src/infrastructure/providers/catalog.rs
R099  src-tauri/src/infrastructure/providers/chatgpt_oauth.rs  crates/nexora-runtime/src/infrastructure/providers/chatgpt_oauth.rs
R097  src-tauri/src/infrastructure/providers/chatgpt_plan.rs  crates/nexora-runtime/src/infrastructure/providers/chatgpt_plan.rs
R098  src-tauri/src/infrastructure/providers/credentials.rs  crates/nexora-runtime/src/infrastructure/providers/credentials.rs
R098  src-tauri/src/infrastructure/providers/gemini.rs  crates/nexora-runtime/src/infrastructure/providers/gemini.rs
R099  src-tauri/src/infrastructure/providers/metadata.rs  crates/nexora-runtime/src/infrastructure/providers/metadata.rs
R063  src-tauri/src/infrastructure/providers/mod.rs  crates/nexora-runtime/src/infrastructure/providers/mod.rs
R098  src-tauri/src/infrastructure/providers/openai.rs  crates/nexora-runtime/src/infrastructure/providers/openai.rs
R081  src-tauri/src/infrastructure/providers/registry.rs  crates/nexora-runtime/src/infrastructure/providers/registry.rs
R097  src-tauri/src/infrastructure/providers/transport.rs  crates/nexora-runtime/src/infrastructure/providers/transport.rs
R100  src-tauri/src/infrastructure/repository/agent_runs.rs  crates/nexora-runtime/src/infrastructure/repository/agent_runs.rs
R082  src-tauri/src/infrastructure/repository/agent_tasks.rs  crates/nexora-runtime/src/infrastructure/repository/agent_tasks.rs
R099  src-tauri/src/infrastructure/repository/attachments.rs  crates/nexora-runtime/src/infrastructure/repository/attachments.rs
R098  src-tauri/src/infrastructure/repository/conversations.rs  crates/nexora-runtime/src/infrastructure/repository/conversations.rs
R099  src-tauri/src/infrastructure/repository/debt_items.rs  crates/nexora-runtime/src/infrastructure/repository/debt_items.rs
R054  src-tauri/src/infrastructure/repository/file_checkpoints.rs  crates/nexora-runtime/src/infrastructure/repository/file_checkpoints.rs
R098  src-tauri/src/infrastructure/repository/messages.rs  crates/nexora-runtime/src/infrastructure/repository/messages.rs
R100  src-tauri/src/infrastructure/repository/mod.rs  crates/nexora-runtime/src/infrastructure/repository/mod.rs
R099  src-tauri/src/infrastructure/repository/permission_rules.rs  crates/nexora-runtime/src/infrastructure/repository/permission_rules.rs
R099  src-tauri/src/infrastructure/repository/prompts.rs  crates/nexora-runtime/src/infrastructure/repository/prompts.rs
R099  src-tauri/src/infrastructure/repository/providers.rs  crates/nexora-runtime/src/infrastructure/repository/providers.rs
R055  src-tauri/src/infrastructure/repository/run_plans.rs  crates/nexora-runtime/src/infrastructure/repository/run_plans.rs
R055  src-tauri/src/infrastructure/repository/run_questions.rs  crates/nexora-runtime/src/infrastructure/repository/run_questions.rs
R100  src-tauri/src/infrastructure/repository/search.rs  crates/nexora-runtime/src/infrastructure/repository/search.rs
R100  src-tauri/src/infrastructure/repository/settings.rs  crates/nexora-runtime/src/infrastructure/repository/settings.rs
R055  src-tauri/src/infrastructure/repository/work_queue.rs  crates/nexora-runtime/src/infrastructure/repository/work_queue.rs
A  crates/nexora-runtime/src/lib.rs
M  deny.toml
M  src-tauri/Cargo.lock
M  src-tauri/Cargo.toml
A  src-tauri/src/async_spawner.rs
M  src-tauri/src/commands/agent.rs
M  src-tauri/src/commands/conversations.rs
M  src-tauri/src/commands/debt.rs
M  src-tauri/src/commands/error.rs
M  src-tauri/src/commands/flags.rs
M  src-tauri/src/commands/mod.rs
M  src-tauri/src/commands/prompt_context.rs
M  src-tauri/src/commands/providers.rs
M  src-tauri/src/commands/release.rs
M  src-tauri/src/commands/repo_audit.rs
M  src-tauri/src/commands/tasks.rs
M  src-tauri/src/commands/terminal.rs
M  src-tauri/src/commands/version_control.rs
D  src-tauri/src/infrastructure/providers/catalog.rs
M  src-tauri/src/lib.rs
M  src/components/Composer.test.tsx
```

</details>

<details>
<summary>Main changes since the fork</summary>

```text
M  crates/nexora-core/src/config.rs
M  docs/ARCHITECTURE.md
M  docs/DATABASE.md
M  docs/ROADMAP.md
M  docs/SRS.md
M  src-tauri/Cargo.lock
M  src-tauri/src/application/agent/access.rs
M  src-tauri/src/application/agent/approval.rs
M  src-tauri/src/application/agent/assembly.rs
M  src-tauri/src/application/agent/checkpoints.rs
M  src-tauri/src/application/agent/dispatch.rs
M  src-tauri/src/application/agent/dispatch/tests.rs
M  src-tauri/src/application/agent/e2e.rs
M  src-tauri/src/application/agent/governance.rs
M  src-tauri/src/application/agent/injection.rs
M  src-tauri/src/application/agent/permissions.rs
M  src-tauri/src/application/agent/persistence.rs
M  src-tauri/src/application/agent/pricing.rs
M  src-tauri/src/application/agent/roles.rs
M  src-tauri/src/application/agent/runner.rs
M  src-tauri/src/application/agent/self_audit.rs
M  src-tauri/src/application/agent/service.rs
M  src-tauri/src/application/agent/subagents/tests.rs
M  src-tauri/src/application/agent/tools.rs
M  src-tauri/src/application/agent/tools/definitions.rs
M  src-tauri/src/application/agent/tools/executor.rs
M  src-tauri/src/application/agent/tools/path_safety.rs
A  src-tauri/src/application/agent/tools/web.rs
M  src-tauri/src/application/attachments.rs
M  src-tauri/src/application/capabilities.rs
M  src-tauri/src/application/context_stats.rs
M  src-tauri/src/application/execution.rs
A  src-tauri/src/application/local_models.rs
M  src-tauri/src/application/mod.rs
M  src-tauri/src/application/settings.rs
A  src-tauri/src/application/web/extract.rs
A  src-tauri/src/application/web/fetch.rs
A  src-tauri/src/application/web/mod.rs
A  src-tauri/src/application/web/safety.rs
A  src-tauri/src/application/web/search/brave.rs
A  src-tauri/src/application/web/search/ddg.rs
A  src-tauri/src/application/web/search/exa.rs
A  src-tauri/src/application/web/search/mod.rs
A  src-tauri/src/application/web/search/searxng.rs
A  src-tauri/src/application/web/search/tavily.rs
M  src-tauri/src/commands/agent.rs
M  src-tauri/src/commands/attachments.rs
M  src-tauri/src/commands/error.rs
M  src-tauri/src/commands/mod.rs
M  src-tauri/src/commands/providers.rs
M  src-tauri/src/commands/settings.rs
A  src-tauri/src/commands/web.rs
M  src-tauri/src/infrastructure/providers/anthropic.rs
M  src-tauri/src/infrastructure/providers/catalog.rs
M  src-tauri/src/infrastructure/providers/chatgpt_oauth.rs
M  src-tauri/src/infrastructure/providers/chatgpt_plan.rs
M  src-tauri/src/infrastructure/providers/credentials.rs
M  src-tauri/src/infrastructure/providers/gemini.rs
A  src-tauri/src/infrastructure/providers/local/generic.rs
A  src-tauri/src/infrastructure/providers/local/llamacpp.rs
A  src-tauri/src/infrastructure/providers/local/lmstudio.rs
A  src-tauri/src/infrastructure/providers/local/mod.rs
A  src-tauri/src/infrastructure/providers/local/ollama.rs
M  src-tauri/src/infrastructure/providers/metadata.rs
M  src-tauri/src/infrastructure/providers/mod.rs
M  src-tauri/src/infrastructure/providers/openai.rs
M  src-tauri/src/infrastructure/providers/registry.rs
M  src-tauri/src/infrastructure/providers/transport.rs
M  src-tauri/src/lib.rs
M  src/App.test.tsx
M  src/App.tsx
M  src/components/AccessProfileControl.tsx
M  src/components/AgentRunSteps.test.tsx
M  src/components/Composer.test.tsx
M  src/components/Composer.tsx
M  src/components/ComposerAutonomyHint.tsx
M  src/components/ContextPanel.test.tsx
M  src/components/ContextPanel.tsx
M  src/components/ContextRing.test.tsx
M  src/components/ContextRing.tsx
M  src/components/ConversationItem.tsx
M  src/components/ConversationPane.tsx
M  src/components/ConversationTabs.test.tsx
M  src/components/ConversationTabs.tsx
M  src/components/ConversationView.contextRing.test.tsx
M  src/components/ConversationView.test.tsx
M  src/components/ConversationView.tsx
M  src/components/Dock.test.tsx
M  src/components/Dock.tsx
M  src/components/DockPanel.test.tsx
M  src/components/DockPanel.tsx
M  src/components/IconButton.tsx
M  src/components/Modal.test.tsx
M  src/components/Modal.tsx
M  src/components/ModelPicker.test.tsx
M  src/components/ModelPicker.tsx
M  src/components/PlanDecisionPanel.tsx
M  src/components/QuestionPanel.tsx
M  src/components/SegmentedGroup.test.tsx
M  src/components/SegmentedGroup.tsx
M  src/components/SessionsPanel.test.tsx
M  src/components/SessionsPanel.tsx
M  src/components/SettingsView.test.tsx
M  src/components/SettingsView.tsx
M  src/components/Sidebar.test.tsx
M  src/components/Snackbar.tsx
M  src/components/TerminalDrawer.test.tsx
M  src/components/TerminalDrawer.tsx
A  src/components/Tooltip.test.tsx
M  src/components/Tooltip.tsx
M  src/components/WorkspaceContextRow.tsx
M  src/components/dockGutter.test.ts
M  src/components/icons.tsx
M  src/components/paneChrome.test.ts
M  src/components/primitives.a11y.test.tsx
M  src/components/runSteps/ApprovalPanel.tsx
M  src/components/runSteps/StepSection.tsx
M  src/components/runSteps/labels.ts
M  src/components/settings/AdvancedSection.tsx
M  src/components/settings/AgentSection.tsx
M  src/components/settings/CredentialsSection.tsx
M  src/components/settings/ProviderSection.tsx
A  src/components/settings/WebAccessSection.tsx
M  src/components/threadSheet.test.ts
M  src/components/ui/button.test.tsx
M  src/components/ui/input.tsx
M  src/components/ui/popover.tsx
M  src/components/ui/select.tsx
A  src/components/ui/switch.tsx
M  src/components/ui/textarea.tsx
M  src/index.css
M  src/lib/composerPopover.test.ts
M  src/lib/composerPopover.ts
M  src/lib/ipc/agent.ts
M  src/lib/ipc/attachments.ts
M  src/lib/ipc/barrel.test.ts
A  src/lib/ipc/core.test.ts
M  src/lib/ipc/core.ts
M  src/lib/ipc/providers.ts
A  src/lib/ipc/web.ts
M  src/lib/mockBackend.ts
M  src/lib/motion.test.tsx
M  src/lib/shortcuts.ts
M  src/lib/strings.ts
M  src/lib/strings/en.ts
M  src/lib/strings/ru.ts
M  src/lib/tauri.ts
M  src/lib/useAccessProfile.test.tsx
M  src/lib/useAccessProfile.ts
M  src/lib/useAgentRun.ts
A  src/lib/useAttachments.test.ts
M  src/lib/useAttachments.ts
A  src/lib/useLiveSessionStatuses.ts
M  src/lib/useProviders.test.tsx
M  src/lib/useProviders.ts
M  src/lib/useWorkQueue.ts
M  src/styles.css
M  src/styles/components.css
M  src/styles/composer.css
M  src/styles/context.css
M  src/styles/conversation.css
M  src/styles/dockPanels.css
M  src/styles/motion.css
M  src/styles/settings.css
M  src/styles/tabs.css
M  src/styles/terminal.css
M  src/styles/theme.css
M  src/theme.test.ts
```

</details>

<details>
<summary>Direct main-to-stack delta</summary>

```text
M  .github/workflows/ci.yml
M  Cargo.lock
M  Cargo.toml
M  apps/nexora-cli/Cargo.toml
A  apps/nexora-cli/src/auth.rs
A  apps/nexora-cli/src/config.rs
A  apps/nexora-cli/src/error.rs
M  apps/nexora-cli/src/main.rs
A  apps/nexora-cli/src/models.rs
A  apps/nexora-cli/src/provider_reactor.rs
A  apps/nexora-cli/src/providers.rs
A  apps/nexora-cli/src/run.rs
A  apps/nexora-cli/src/store.rs
A  apps/nexora-cli/src/tui/app.rs
A  apps/nexora-cli/src/tui/capabilities.rs
A  apps/nexora-cli/src/tui/composer.rs
A  apps/nexora-cli/src/tui/events.rs
A  apps/nexora-cli/src/tui/glyphs.rs
A  apps/nexora-cli/src/tui/layout.rs
A  apps/nexora-cli/src/tui/mod.rs
A  apps/nexora-cli/src/tui/render.rs
A  apps/nexora-cli/src/tui/sources.rs
A  apps/nexora-cli/src/tui/terminal.rs
A  apps/nexora-cli/src/tui/tests.rs
A  apps/nexora-cli/tests/providers_config.rs
A  apps/nexora-cli/tests/run_contract.rs
A  apps/nexora-cli/tests/tui_contract.rs
A  crates/nexora-core/src/catalog.rs
M  crates/nexora-core/src/config.rs
M  crates/nexora-core/src/error.rs
M  crates/nexora-core/src/lib.rs
M  crates/nexora-core/src/storage/repository/mod.rs
A  crates/nexora-core/src/storage/repository/settings.rs
A  crates/nexora-runtime/Cargo.toml
R084  src-tauri/src/application/agent/access.rs  crates/nexora-runtime/src/application/agent/access.rs
R100  src-tauri/src/application/agent/action_memory.rs  crates/nexora-runtime/src/application/agent/action_memory.rs
R098  src-tauri/src/application/agent/activity.rs  crates/nexora-runtime/src/application/agent/activity.rs
R092  src-tauri/src/application/agent/approval.rs  crates/nexora-runtime/src/application/agent/approval.rs
R099  src-tauri/src/application/agent/assembly.rs  crates/nexora-runtime/src/application/agent/assembly.rs
R100  src-tauri/src/application/agent/budget.rs  crates/nexora-runtime/src/application/agent/budget.rs
R096  src-tauri/src/application/agent/checkpoints.rs  crates/nexora-runtime/src/application/agent/checkpoints.rs
R100  src-tauri/src/application/agent/compaction.rs  crates/nexora-runtime/src/application/agent/compaction.rs
R099  src-tauri/src/application/agent/control.rs  crates/nexora-runtime/src/application/agent/control.rs
R092  src-tauri/src/application/agent/dispatch.rs  crates/nexora-runtime/src/application/agent/dispatch.rs
R084  src-tauri/src/application/agent/dispatch/tests.rs  crates/nexora-runtime/src/application/agent/dispatch/tests.rs
R099  src-tauri/src/application/agent/e2e.rs  crates/nexora-runtime/src/application/agent/e2e.rs
R100  src-tauri/src/application/agent/errors.rs  crates/nexora-runtime/src/application/agent/errors.rs
R093  src-tauri/src/application/agent/governance.rs  crates/nexora-runtime/src/application/agent/governance.rs
R100  src-tauri/src/application/agent/history.rs  crates/nexora-runtime/src/application/agent/history.rs
R084  src-tauri/src/application/agent/injection.rs  crates/nexora-runtime/src/application/agent/injection.rs
R099  src-tauri/src/application/agent/inspect.rs  crates/nexora-runtime/src/application/agent/inspect.rs
R100  src-tauri/src/application/agent/lifecycle.rs  crates/nexora-runtime/src/application/agent/lifecycle.rs
R099  src-tauri/src/application/agent/mod.rs  crates/nexora-runtime/src/application/agent/mod.rs
R094  src-tauri/src/application/agent/permissions.rs  crates/nexora-runtime/src/application/agent/permissions.rs
R098  src-tauri/src/application/agent/persistence.rs  crates/nexora-runtime/src/application/agent/persistence.rs
R100  src-tauri/src/application/agent/pipeline.rs  crates/nexora-runtime/src/application/agent/pipeline.rs
R096  src-tauri/src/application/agent/plan.rs  crates/nexora-runtime/src/application/agent/plan.rs
R096  src-tauri/src/application/agent/pricing.rs  crates/nexora-runtime/src/application/agent/pricing.rs
R100  src-tauri/src/application/agent/prompts.rs  crates/nexora-runtime/src/application/agent/prompts.rs
R099  src-tauri/src/application/agent/question.rs  crates/nexora-runtime/src/application/agent/question.rs
R100  src-tauri/src/application/agent/redaction.rs  crates/nexora-runtime/src/application/agent/redaction.rs
R098  src-tauri/src/application/agent/registry.rs  crates/nexora-runtime/src/application/agent/registry.rs
R100  src-tauri/src/application/agent/resume.rs  crates/nexora-runtime/src/application/agent/resume.rs
R098  src-tauri/src/application/agent/roles.rs  crates/nexora-runtime/src/application/agent/roles.rs
R095  src-tauri/src/application/agent/runner.rs  crates/nexora-runtime/src/application/agent/runner.rs
R099  src-tauri/src/application/agent/sandbox.rs  crates/nexora-runtime/src/application/agent/sandbox.rs
R099  src-tauri/src/application/agent/self_audit.rs  crates/nexora-runtime/src/application/agent/self_audit.rs
R097  src-tauri/src/application/agent/service.rs  crates/nexora-runtime/src/application/agent/service.rs
R099  src-tauri/src/application/agent/shell_policy.rs  crates/nexora-runtime/src/application/agent/shell_policy.rs
R099  src-tauri/src/application/agent/shutdown.rs  crates/nexora-runtime/src/application/agent/shutdown.rs
R100  src-tauri/src/application/agent/snapshots.rs  crates/nexora-runtime/src/application/agent/snapshots.rs
R099  src-tauri/src/application/agent/spend.rs  crates/nexora-runtime/src/application/agent/spend.rs
R100  src-tauri/src/application/agent/stress.rs  crates/nexora-runtime/src/application/agent/stress.rs
R099  src-tauri/src/application/agent/subagents/mod.rs  crates/nexora-runtime/src/application/agent/subagents/mod.rs
R098  src-tauri/src/application/agent/subagents/tests.rs  crates/nexora-runtime/src/application/agent/subagents/tests.rs
R100  src-tauri/src/application/agent/subagents/worktree.rs  crates/nexora-runtime/src/application/agent/subagents/worktree.rs
R099  src-tauri/src/application/agent/tasks/mod.rs  crates/nexora-runtime/src/application/agent/tasks/mod.rs
R100  src-tauri/src/application/agent/tasks/prompts.rs  crates/nexora-runtime/src/application/agent/tasks/prompts.rs
R098  src-tauri/src/application/agent/tasks/registry.rs  crates/nexora-runtime/src/application/agent/tasks/registry.rs
R099  src-tauri/src/application/agent/tasks/run_loop.rs  crates/nexora-runtime/src/application/agent/tasks/run_loop.rs
R095  src-tauri/src/application/agent/tasks/service.rs  crates/nexora-runtime/src/application/agent/tasks/service.rs
R096  src-tauri/src/application/agent/tools.rs  crates/nexora-runtime/src/application/agent/tools.rs
R099  src-tauri/src/application/agent/tools/command.rs  crates/nexora-runtime/src/application/agent/tools/command.rs
R096  src-tauri/src/application/agent/tools/definitions.rs  crates/nexora-runtime/src/application/agent/tools/definitions.rs
R100  src-tauri/src/application/agent/tools/diagnostics.rs  crates/nexora-runtime/src/application/agent/tools/diagnostics.rs
R099  src-tauri/src/application/agent/tools/executor.rs  crates/nexora-runtime/src/application/agent/tools/executor.rs
R100  src-tauri/src/application/agent/tools/output.rs  crates/nexora-runtime/src/application/agent/tools/output.rs
R099  src-tauri/src/application/agent/tools/path_safety.rs  crates/nexora-runtime/src/application/agent/tools/path_safety.rs
R100  src-tauri/src/application/agent/tools/search.rs  crates/nexora-runtime/src/application/agent/tools/search.rs
R092  src-tauri/src/application/agent/work_queue.rs  crates/nexora-runtime/src/application/agent/work_queue.rs
R092  src-tauri/src/application/attachments.rs  crates/nexora-runtime/src/application/attachments.rs
A  crates/nexora-runtime/src/application/capabilities.rs
R097  src-tauri/src/application/compat.rs  crates/nexora-runtime/src/application/compat.rs
R095  src-tauri/src/application/confirmations.rs  crates/nexora-runtime/src/application/confirmations.rs
R091  src-tauri/src/application/context_stats.rs  crates/nexora-runtime/src/application/context_stats.rs
R099  src-tauri/src/application/conversations.rs  crates/nexora-runtime/src/application/conversations.rs
R098  src-tauri/src/application/data_management.rs  crates/nexora-runtime/src/application/data_management.rs
R098  src-tauri/src/application/debt.rs  crates/nexora-runtime/src/application/debt.rs
R099  src-tauri/src/application/dep_inventory.rs  crates/nexora-runtime/src/application/dep_inventory.rs
R095  src-tauri/src/application/execution.rs  crates/nexora-runtime/src/application/execution.rs
R099  src-tauri/src/application/export.rs  crates/nexora-runtime/src/application/export.rs
R098  src-tauri/src/application/flags.rs  crates/nexora-runtime/src/application/flags.rs
R098  src-tauri/src/application/github.rs  crates/nexora-runtime/src/application/github.rs
R095  src-tauri/src/application/import/conversations.rs  crates/nexora-runtime/src/application/import/conversations.rs
R098  src-tauri/src/application/import/mod.rs  crates/nexora-runtime/src/application/import/mod.rs
R098  src-tauri/src/application/import/setup.rs  crates/nexora-runtime/src/application/import/setup.rs
R099  src-tauri/src/application/managed_attachments.rs  crates/nexora-runtime/src/application/managed_attachments.rs
R100  src-tauri/src/application/mcp/http.rs  crates/nexora-runtime/src/application/mcp/http.rs
R100  src-tauri/src/application/mcp/jsonrpc.rs  crates/nexora-runtime/src/application/mcp/jsonrpc.rs
R097  src-tauri/src/application/mcp/mod.rs  crates/nexora-runtime/src/application/mcp/mod.rs
R098  src-tauri/src/application/mcp/oauth.rs  crates/nexora-runtime/src/application/mcp/oauth.rs
R100  src-tauri/src/application/mcp/stdio.rs  crates/nexora-runtime/src/application/mcp/stdio.rs
R100  src-tauri/src/application/mcp/url_safety.rs  crates/nexora-runtime/src/application/mcp/url_safety.rs
R097  src-tauri/src/application/mod.rs  crates/nexora-runtime/src/application/mod.rs
R052  src-tauri/src/application/model_catalog.rs  crates/nexora-runtime/src/application/model_catalog.rs
R097  src-tauri/src/application/privacy.rs  crates/nexora-runtime/src/application/privacy.rs
R099  src-tauri/src/application/project_dir.rs  crates/nexora-runtime/src/application/project_dir.rs
R100  src-tauri/src/application/prompt_context/git.rs  crates/nexora-runtime/src/application/prompt_context/git.rs
R100  src-tauri/src/application/prompt_context/git/pack.rs  crates/nexora-runtime/src/application/prompt_context/git/pack.rs
R100  src-tauri/src/application/prompt_context/io.rs  crates/nexora-runtime/src/application/prompt_context/io.rs
R090  src-tauri/src/application/prompt_context/mod.rs  crates/nexora-runtime/src/application/prompt_context/mod.rs
R099  src-tauri/src/application/prompt_context/skills.rs  crates/nexora-runtime/src/application/prompt_context/skills.rs
R100  src-tauri/src/application/prompt_context/tests.rs  crates/nexora-runtime/src/application/prompt_context/tests.rs
R099  src-tauri/src/application/prompt_context/workspace.rs  crates/nexora-runtime/src/application/prompt_context/workspace.rs
R097  src-tauri/src/application/prompts.rs  crates/nexora-runtime/src/application/prompts.rs
R096  src-tauri/src/application/providers.rs  crates/nexora-runtime/src/application/providers.rs
R094  src-tauri/src/application/pty_terminal.rs  crates/nexora-runtime/src/application/pty_terminal.rs
R099  src-tauri/src/application/refactor_apply.rs  crates/nexora-runtime/src/application/refactor_apply.rs
R099  src-tauri/src/application/release.rs  crates/nexora-runtime/src/application/release.rs
R099  src-tauri/src/application/repo_audit.rs  crates/nexora-runtime/src/application/repo_audit.rs
R099  src-tauri/src/application/routing.rs  crates/nexora-runtime/src/application/routing.rs
R099  src-tauri/src/application/search.rs  crates/nexora-runtime/src/application/search.rs
R073  src-tauri/src/application/settings.rs  crates/nexora-runtime/src/application/settings.rs
R098  src-tauri/src/application/system.rs  crates/nexora-runtime/src/application/system.rs
R099  src-tauri/src/application/terminal.rs  crates/nexora-runtime/src/application/terminal.rs
R099  src-tauri/src/application/testgen.rs  crates/nexora-runtime/src/application/testgen.rs
R097  src-tauri/src/application/version_control/commit_message.rs  crates/nexora-runtime/src/application/version_control/commit_message.rs
R097  src-tauri/src/application/version_control/conflicts.rs  crates/nexora-runtime/src/application/version_control/conflicts.rs
R099  src-tauri/src/application/version_control/mod.rs  crates/nexora-runtime/src/application/version_control/mod.rs
R097  src-tauri/src/application/version_control/mutate.rs  crates/nexora-runtime/src/application/version_control/mutate.rs
R100  src-tauri/src/application/version_control/paths.rs  crates/nexora-runtime/src/application/version_control/paths.rs
R099  src-tauri/src/application/version_control/review.rs  crates/nexora-runtime/src/application/version_control/review.rs
R098  src-tauri/src/application/version_control/status.rs  crates/nexora-runtime/src/application/version_control/status.rs
R096  src-tauri/src/application/version_control/workflow.rs  crates/nexora-runtime/src/application/version_control/workflow.rs
R096  src-tauri/src/application/workspace.rs  crates/nexora-runtime/src/application/workspace.rs
A  crates/nexora-runtime/src/async_spawner.rs
A  crates/nexora-runtime/src/command_error_mapping.rs
R099  src-tauri/src/infrastructure/database.rs  crates/nexora-runtime/src/infrastructure/database.rs
R099  src-tauri/src/infrastructure/logging.rs  crates/nexora-runtime/src/infrastructure/logging.rs
R100  src-tauri/src/infrastructure/mod.rs  crates/nexora-runtime/src/infrastructure/mod.rs
R098  src-tauri/src/infrastructure/providers/anthropic.rs  crates/nexora-runtime/src/infrastructure/providers/anthropic.rs
A  crates/nexora-runtime/src/infrastructure/providers/catalog.rs
R084  src-tauri/src/infrastructure/providers/chatgpt_oauth.rs  crates/nexora-runtime/src/infrastructure/providers/chatgpt_oauth.rs
R085  src-tauri/src/infrastructure/providers/chatgpt_plan.rs  crates/nexora-runtime/src/infrastructure/providers/chatgpt_plan.rs
R098  src-tauri/src/infrastructure/providers/credentials.rs  crates/nexora-runtime/src/infrastructure/providers/credentials.rs
R097  src-tauri/src/infrastructure/providers/gemini.rs  crates/nexora-runtime/src/infrastructure/providers/gemini.rs
A  crates/nexora-runtime/src/infrastructure/providers/metadata.rs
R051  src-tauri/src/infrastructure/providers/mod.rs  crates/nexora-runtime/src/infrastructure/providers/mod.rs
R094  src-tauri/src/infrastructure/providers/openai.rs  crates/nexora-runtime/src/infrastructure/providers/openai.rs
R078  src-tauri/src/infrastructure/providers/registry.rs  crates/nexora-runtime/src/infrastructure/providers/registry.rs
R080  src-tauri/src/infrastructure/providers/transport.rs  crates/nexora-runtime/src/infrastructure/providers/transport.rs
R100  src-tauri/src/infrastructure/repository/agent_runs.rs  crates/nexora-runtime/src/infrastructure/repository/agent_runs.rs
R082  src-tauri/src/infrastructure/repository/agent_tasks.rs  crates/nexora-runtime/src/infrastructure/repository/agent_tasks.rs
R099  src-tauri/src/infrastructure/repository/attachments.rs  crates/nexora-runtime/src/infrastructure/repository/attachments.rs
R098  src-tauri/src/infrastructure/repository/conversations.rs  crates/nexora-runtime/src/infrastructure/repository/conversations.rs
R099  src-tauri/src/infrastructure/repository/debt_items.rs  crates/nexora-runtime/src/infrastructure/repository/debt_items.rs
R054  src-tauri/src/infrastructure/repository/file_checkpoints.rs  crates/nexora-runtime/src/infrastructure/repository/file_checkpoints.rs
R098  src-tauri/src/infrastructure/repository/messages.rs  crates/nexora-runtime/src/infrastructure/repository/messages.rs
R100  src-tauri/src/infrastructure/repository/mod.rs  crates/nexora-runtime/src/infrastructure/repository/mod.rs
R099  src-tauri/src/infrastructure/repository/permission_rules.rs  crates/nexora-runtime/src/infrastructure/repository/permission_rules.rs
R099  src-tauri/src/infrastructure/repository/prompts.rs  crates/nexora-runtime/src/infrastructure/repository/prompts.rs
R099  src-tauri/src/infrastructure/repository/providers.rs  crates/nexora-runtime/src/infrastructure/repository/providers.rs
R055  src-tauri/src/infrastructure/repository/run_plans.rs  crates/nexora-runtime/src/infrastructure/repository/run_plans.rs
R055  src-tauri/src/infrastructure/repository/run_questions.rs  crates/nexora-runtime/src/infrastructure/repository/run_questions.rs
R100  src-tauri/src/infrastructure/repository/search.rs  crates/nexora-runtime/src/infrastructure/repository/search.rs
R100  src-tauri/src/infrastructure/repository/settings.rs  crates/nexora-runtime/src/infrastructure/repository/settings.rs
R055  src-tauri/src/infrastructure/repository/work_queue.rs  crates/nexora-runtime/src/infrastructure/repository/work_queue.rs
A  crates/nexora-runtime/src/lib.rs
M  deny.toml
M  docs/ARCHITECTURE.md
M  docs/DATABASE.md
M  docs/ROADMAP.md
M  docs/SRS.md
M  src-tauri/Cargo.lock
M  src-tauri/Cargo.toml
D  src-tauri/src/application/agent/tools/web.rs
D  src-tauri/src/application/capabilities.rs
D  src-tauri/src/application/local_models.rs
D  src-tauri/src/application/web/extract.rs
D  src-tauri/src/application/web/fetch.rs
D  src-tauri/src/application/web/mod.rs
D  src-tauri/src/application/web/safety.rs
D  src-tauri/src/application/web/search/brave.rs
D  src-tauri/src/application/web/search/ddg.rs
D  src-tauri/src/application/web/search/exa.rs
D  src-tauri/src/application/web/search/mod.rs
D  src-tauri/src/application/web/search/searxng.rs
D  src-tauri/src/application/web/search/tavily.rs
A  src-tauri/src/async_spawner.rs
M  src-tauri/src/commands/agent.rs
M  src-tauri/src/commands/attachments.rs
M  src-tauri/src/commands/conversations.rs
M  src-tauri/src/commands/debt.rs
M  src-tauri/src/commands/error.rs
M  src-tauri/src/commands/flags.rs
M  src-tauri/src/commands/mod.rs
M  src-tauri/src/commands/prompt_context.rs
M  src-tauri/src/commands/providers.rs
M  src-tauri/src/commands/release.rs
M  src-tauri/src/commands/repo_audit.rs
M  src-tauri/src/commands/settings.rs
M  src-tauri/src/commands/tasks.rs
M  src-tauri/src/commands/terminal.rs
M  src-tauri/src/commands/version_control.rs
D  src-tauri/src/commands/web.rs
D  src-tauri/src/infrastructure/providers/catalog.rs
D  src-tauri/src/infrastructure/providers/local/generic.rs
D  src-tauri/src/infrastructure/providers/local/llamacpp.rs
D  src-tauri/src/infrastructure/providers/local/lmstudio.rs
D  src-tauri/src/infrastructure/providers/local/mod.rs
D  src-tauri/src/infrastructure/providers/local/ollama.rs
D  src-tauri/src/infrastructure/providers/metadata.rs
M  src-tauri/src/lib.rs
M  src/App.test.tsx
M  src/App.tsx
M  src/components/AccessProfileControl.tsx
M  src/components/AgentRunSteps.test.tsx
M  src/components/Composer.test.tsx
M  src/components/Composer.tsx
M  src/components/ComposerAutonomyHint.tsx
M  src/components/ContextPanel.test.tsx
M  src/components/ContextPanel.tsx
M  src/components/ContextRing.test.tsx
M  src/components/ContextRing.tsx
M  src/components/ConversationItem.tsx
M  src/components/ConversationPane.tsx
M  src/components/ConversationTabs.test.tsx
M  src/components/ConversationTabs.tsx
M  src/components/ConversationView.contextRing.test.tsx
M  src/components/ConversationView.test.tsx
M  src/components/ConversationView.tsx
M  src/components/Dock.test.tsx
M  src/components/Dock.tsx
M  src/components/DockPanel.test.tsx
M  src/components/DockPanel.tsx
M  src/components/IconButton.tsx
M  src/components/Modal.test.tsx
M  src/components/Modal.tsx
M  src/components/ModelPicker.test.tsx
M  src/components/ModelPicker.tsx
M  src/components/PlanDecisionPanel.tsx
M  src/components/QuestionPanel.tsx
M  src/components/SegmentedGroup.test.tsx
M  src/components/SegmentedGroup.tsx
M  src/components/SessionsPanel.test.tsx
M  src/components/SessionsPanel.tsx
M  src/components/SettingsView.test.tsx
M  src/components/SettingsView.tsx
M  src/components/Sidebar.test.tsx
M  src/components/Snackbar.tsx
M  src/components/TerminalDrawer.test.tsx
M  src/components/TerminalDrawer.tsx
D  src/components/Tooltip.test.tsx
M  src/components/Tooltip.tsx
M  src/components/WorkspaceContextRow.tsx
M  src/components/dockGutter.test.ts
M  src/components/icons.tsx
M  src/components/paneChrome.test.ts
M  src/components/primitives.a11y.test.tsx
M  src/components/runSteps/ApprovalPanel.tsx
M  src/components/runSteps/StepSection.tsx
M  src/components/runSteps/labels.ts
M  src/components/settings/AdvancedSection.tsx
M  src/components/settings/AgentSection.tsx
M  src/components/settings/CredentialsSection.tsx
M  src/components/settings/ProviderSection.tsx
D  src/components/settings/WebAccessSection.tsx
M  src/components/threadSheet.test.ts
M  src/components/ui/button.test.tsx
M  src/components/ui/input.tsx
M  src/components/ui/popover.tsx
M  src/components/ui/select.tsx
D  src/components/ui/switch.tsx
M  src/components/ui/textarea.tsx
M  src/index.css
M  src/lib/composerPopover.test.ts
M  src/lib/composerPopover.ts
M  src/lib/ipc/agent.ts
M  src/lib/ipc/attachments.ts
M  src/lib/ipc/barrel.test.ts
D  src/lib/ipc/core.test.ts
M  src/lib/ipc/core.ts
M  src/lib/ipc/providers.ts
D  src/lib/ipc/web.ts
M  src/lib/mockBackend.ts
M  src/lib/motion.test.tsx
M  src/lib/shortcuts.ts
M  src/lib/strings.ts
M  src/lib/strings/en.ts
M  src/lib/strings/ru.ts
M  src/lib/tauri.ts
M  src/lib/useAccessProfile.test.tsx
M  src/lib/useAccessProfile.ts
M  src/lib/useAgentRun.ts
D  src/lib/useAttachments.test.ts
M  src/lib/useAttachments.ts
D  src/lib/useLiveSessionStatuses.ts
M  src/lib/useProviders.test.tsx
M  src/lib/useProviders.ts
M  src/lib/useWorkQueue.ts
M  src/styles.css
M  src/styles/components.css
M  src/styles/composer.css
M  src/styles/context.css
M  src/styles/conversation.css
M  src/styles/dockPanels.css
M  src/styles/motion.css
M  src/styles/settings.css
M  src/styles/tabs.css
M  src/styles/terminal.css
M  src/styles/theme.css
M  src/theme.test.ts
```

</details>
