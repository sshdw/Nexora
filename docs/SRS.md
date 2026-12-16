# Software Requirements Specification (SRS)

**Project:** Nexora

**Document Version:** 1.0

**Status:** Draft

> Note: this document covers the **approved MVP scope FR-001–FR-015**; agent-era requirements live in the AGENT-*-DESIGN docs and CHANGELOG.

---

# 1. Introduction

## 1.1 Purpose

This Software Requirements Specification (SRS) defines the functional and non-functional requirements for Nexora.

Its purpose is to describe what the product shall do from an end-user perspective while remaining independent of implementation details.

This document serves as the single authoritative source for product requirements.

---

## 1.2 Product Overview

Nexora is a local-first AI desktop application that enables users to interact with multiple AI models, organize conversations, manage prompts, and work with local documents while maintaining user ownership of data.

The application operates primarily offline except when communicating with selected AI providers.

---

## 1.3 Design Principles

The product shall follow these principles:

- Local-first operation
- User ownership of data
- Fast desktop experience
- Consistent user interface
- Privacy by default
- Provider independence
- Predictable behavior

---

# 2. Product Vision

Nexora provides a unified desktop workspace where users can manage AI conversations, prompts, and documents in a single local application without relying on cloud synchronization or vendor-specific ecosystems.

---

# 3. Goals

The product shall:

- Provide a reliable AI chat workspace.
- Support multiple AI providers through a unified interface.
- Store user data locally.
- Allow users to organize conversations efficiently.
- Enable reusable prompt management.
- Support document-assisted AI interactions.
- Provide configurable application behavior.
- Operate without requiring cloud services for core functionality.
- Provide user-initiated agent runs: a bounded tool-use loop with an autonomy ladder (`supervised` / `semi_autonomous` / `full_autonomous`), permission rules with approval gates, spend limits, and pause / resume / cancel — plus bounded task lists driven plan → act → verify → report. Scope and safety details live in the AGENT-*-DESIGN docs; every run is started explicitly by the user and stays inside budgets and approvals.

---

# 4. Non-Goals

The product shall not include (agent runs above are shipped and therefore NOT listed here; what stays out is unattended automation — no schedulers, no background daemons):

- Cloud synchronization
- Multi-user collaboration
- Shared workspaces
- Mobile applications
- Web application
- Plugin ecosystem
- AI workflow management
- Project management
- Real-time collaboration
- Embedded software development environment
- Unattended background automation pipelines (scheduled / daemon-driven work with no user present; user-initiated agent runs and task loops are shipped — see Goals)

---

# 5. Target Users

Nexora is intended for:

- Developers
- Researchers
- Students
- Technical writers
- Content creators
- Knowledge workers
- Professionals using multiple AI providers

---

# 6. Functional Requirements

## FR-001 Application Startup

**Priority:** Critical

**Description**

The application shall start without requiring an internet connection.

**Acceptance Criteria**

- Application launches successfully.
- Local data is accessible.
- Previously saved settings are loaded.

---

## FR-002 AI Conversations

**Priority:** Critical

**Description**

The application shall allow users to create, continue, rename, archive, and delete conversations.

**Acceptance Criteria**

- Users can create unlimited conversations.
- Conversation history is preserved.
- Deleted conversations are removed from the active list.

---

## FR-003 Message Exchange

**Priority:** Critical

**Description**

Users shall be able to send prompts and receive AI responses.

**Acceptance Criteria**

- Messages appear in chronological order.
- User and AI messages are visually distinguishable.
- Failed requests display an error.

---

## FR-004 Multiple AI Providers

**Priority:** Critical

**Description**

Users shall be able to select an available AI provider and model before sending a request.

**Acceptance Criteria**

- Provider selection is available.
- Model selection is available.
- The selected provider is used for subsequent requests.

---

## FR-005 Conversation History

**Priority:** High

**Description**

The application shall preserve complete conversation history.

**Acceptance Criteria**

- History persists between application restarts.
- Messages remain editable only where supported by product behavior.
- Conversations can be reopened.

---

## FR-006 Conversation Organization

**Priority:** High

**Description**

Users shall be able to organize conversations.

**Acceptance Criteria**

- Conversations can be renamed.
- Conversations can be searched.
- Conversations can be archived.
- Archived conversations can be restored.

---

## FR-007 Prompt Library

**Priority:** High

**Description**

The application shall provide reusable prompt management.

**Acceptance Criteria**

- Users can create prompts.
- Users can edit prompts.
- Users can delete prompts.
- Prompts can be inserted into conversations.

---

## FR-008 Document Attachment

**Priority:** High

**Description**

Users shall be able to attach supported local documents to AI requests.

**Acceptance Criteria**

- Supported files can be selected.
- Attached files are visible before submission.
- Users can remove attachments before sending.

---

## FR-009 Local Search

**Priority:** Medium

**Description**

Users shall be able to search locally stored conversations and prompts.

**Acceptance Criteria**

- Search returns matching results.
- Results open the associated item.
- Search operates without internet access.

---

## FR-010 Export

**Priority:** Medium

**Description**

Users shall be able to export conversations.

**Acceptance Criteria**

- Users can export individual conversations.
- Exported content preserves message order.
- Export succeeds without modifying stored data.

---

## FR-011 Import

**Priority:** Medium

**Description**

Users shall be able to import supported conversation data.

**Acceptance Criteria**

- Supported files are imported.
- Imported conversations become available immediately.
- Invalid files generate an error.

---

## FR-012 Settings

**Priority:** High

**Description**

Users shall be be able to configure application settings.

**Acceptance Criteria**

- Settings persist after restart.
- Changes apply without data loss.
- Invalid values are rejected.

---

## FR-013 Data Management

**Priority:** High

**Description**

Users shall be able to manage locally stored application data.

**Acceptance Criteria**

- Users can remove conversations.
- Users can remove prompts.
- Users can clear application data through an explicit action.

---

## FR-014 Provider Credentials

**Priority:** Critical

**Description**

Users shall be able to manage credentials required for AI providers.

**Acceptance Criteria**

- Credentials can be added.
- Credentials can be updated.
- Credentials can be removed.
- Missing credentials are detected before requests are sent.

---

## FR-015 Offline Access

**Priority:** Critical

**Description**

The application shall remain usable when internet access is unavailable.

**Acceptance Criteria**

- Local data remains accessible.
- Conversation browsing remains available.
- Settings remain accessible.
- Network-dependent features clearly indicate unavailable status.

---

# 7. Non-Functional Requirements

## Performance

- Application startup should complete within 3 seconds on supported hardware.
- User interface interactions should remain responsive.
- Local searches should complete without noticeable delay for typical datasets.

---

## Reliability

- Local data shall remain consistent across restarts.
- Unexpected failures shall not corrupt stored user data.
- Recovery after abnormal termination shall preserve previously saved content.

---

## Maintainability

- Requirements shall remain modular and independent.
- Product behavior shall remain consistent across releases.
- User-visible functionality shall remain documented.

---

## Security

- Sensitive user information shall not be exposed through the user interface.
- Provider credentials shall be protected.
- Local data access shall require operating system permissions only.

---

## Offline Support

- Core application features shall function without internet connectivity.
- Only AI requests requiring external providers may depend on network access.

---

## Startup Time

- Application should be operational within 3 seconds under normal conditions.

---

## Memory Usage

- Memory usage should remain appropriate for a desktop productivity application.
- Long-running sessions should not exhibit continuous memory growth attributable to normal operation.

---

# 8. AI Features

The application shall:

- Support multiple AI providers.
- Allow provider selection.
- Allow model selection.
- Maintain conversation context.
- Display AI responses.
- Support prompt reuse.
- Support document-assisted conversations.
- Preserve AI interaction history.
- Report AI request failures.
- Allow retry of failed requests where applicable.
- Provide user-initiated agent runs with tool use, autonomy modes, permission rules, approval gates, spend limits, and run/step/task history (per the AGENT-*-DESIGN docs).

---

# 9. Data Management

The application shall store locally:

- Conversations
- Messages
- Prompt library
- User preferences
- Provider configuration
- Local application metadata

Users shall be able to:

- Export supported data.
- Import supported data.
- Delete stored data.
- Clear all application data through an explicit confirmation.

---

# 10. Security Requirements

The application shall:

- Protect provider credentials.
- Prevent unauthorized modification of stored data through the application interface.
- Avoid transmitting user data except when required for an AI request initiated by the user.
- Require explicit user action before permanently deleting data.

---

# 11. Settings

The application shall provide configurable settings for:

- AI provider selection
- Default model
- Appearance
- Application behavior
- Conversation preferences
- Export preferences
- Data management
- Provider credentials

All settings shall persist between application sessions.

---

# 12. Error Handling

The application shall:

- Display understandable error messages.
- Preserve user data after recoverable errors.
- Distinguish network errors from local application errors.
- Report unsupported files.
- Report missing provider credentials.
- Allow users to retry failed operations when appropriate.

## 12.1 Nexora 2.0 Phase 1 — Interrupted Run History

At startup, persisted agent runs left `running` without a live Nexora instance shall be recorded as interrupted history. The existing live-instance lease shall protect runs owned by another running instance. A startup sweep shall preserve run rows, linked steps, recorded outputs, and their order; it shall not resume execution.

Interruption shall be distinct from an actual run error and from user cancellation. Existing errors shall not be reclassified by inspecting error text or inferred shutdown history. Completed, cancelled, budget-exhausted, spend-limited, and error runs shall retain their recorded outcomes.

The existing AgentRunSteps surface shall show a localized interrupted status and explain that recorded history remains available. Interrupted runs shall use a quiet terminal presentation, retain access to their recorded steps, and offer no Continue, retry prompt, pending approval, or automatic execution. Existing activity labels, run classification/counts, and system diagnostics shall distinguish explicitly recorded interruptions from actual errors; interruption alone shall not be presented as proof of a crash. This phase adds no new screen or filter.

This phase covers history only. Task recovery keeps its existing behavior. Tool policy, permissions, subagents, ordinary run execution, and all continuation/resumption capabilities are outside this phase.

## 12.2 M03.a durable run history

For newly created conversation-linked agent runs, Nexora shall persist an append-only ordered record of run start, each successfully recorded step, terminal outcome and any later startup-classified interruption. A record shall have a stable event identity and reference the original run and, where applicable, original step identity. The run or step state change and its corresponding record shall commit atomically before a durable notification is published. Re-reading history or receiving a notification more than once shall not duplicate a displayed step or execute work.

History reads shall be scoped to the requested conversation and return records in committed event order with a forward cursor. Reading or reconnecting shall perform no provider request, tool execution, automatic continuation or pending-approval restoration. Existing pre-journal run and step history shall remain readable through the existing history APIs with its original identities and outcomes. No historical event chronology shall be fabricated or backfilled from timestamps.

If a required history checkpoint fails, Nexora shall expose a secret-free persistence error and stop further provider or tool dispatch at the next controllable boundary. A failed checkpoint shall not be acknowledged as durable. Work already dispatched cannot be assumed undone; history reads and subsequent startup shall never replay it. If terminal persistence also fails, retain the last committed state for the existing lease-protected startup classification. This requirement applies only to the new journaled conversation-run path; unrelated legacy task behavior is unchanged.

This increment covers run start, recorded steps and terminal/interruption history only. Other transient governance remains a live presentation until separately specified. Existing presentation and full sanitized step-output access are retained.

---

# 13. Acceptance Criteria

The product is considered acceptable when:

- All Critical functional requirements are satisfied.
- Core functionality operates offline except AI requests.
- Users can manage conversations without data loss.
- Users can manage prompts.
- Users can configure AI providers.
- Users can attach supported documents.
- Users can import and export supported data.
- Provider credentials are managed securely.
- Settings persist across restarts.
- Functional behavior matches all requirements defined in this document.

---

# 14. MVP Scope

The MVP shall include:

- Local desktop application
- AI conversations
- Multiple AI providers
- Model selection
- Conversation history
- Conversation search
- Conversation organization
- Prompt library
- Local document attachment
- Import
- Export
- Local settings
- Provider credential management
- Offline access to local data
- Error reporting

The MVP shall not include any functionality listed under "Out of Scope" or "Future Scope."

---

# 15. Out of Scope

The following capabilities are explicitly excluded (note: user-initiated autonomous agent runs and task loops previously listed here are SHIPPED — see Goals and the AGENT-*-DESIGN docs — and are therefore removed from this list):

- Cloud synchronization
- User accounts
- Shared workspaces
- Team collaboration
- Mobile application
- Web application
- Plugin marketplace
- Unattended automation pipelines (scheduled / daemon-driven; user-initiated agent runs are shipped)
- Voice interaction
- Real-time collaboration
- Background synchronization
- Remote data storage
- Third-party extensions

---

# 16. Future Scope

The following capabilities may be considered for future releases but are not part of the MVP:

- Cloud synchronization
- Cross-device data synchronization
- Team collaboration
- Shared workspaces
- Mobile applications
- Web application
- Plugin ecosystem
- Voice interaction
- Unattended AI automation workflows (scheduled / daemon-driven; user-initiated task loops are shipped)
- Unattended background task execution (scheduled / daemon-driven)
- Advanced search capabilities
- Expanded document support
- Additional export formats
- User profiles
- Optional cloud backup
- Advanced conversation analytics
- Workspace management
- Custom extensions
- Additional productivity features

# 17. Nexora 2.0 M04 permission contracts (Stage 2)

These requirements extend the shipped user-initiated agent subsystem. Security ceilings take precedence over autonomy, permission rules and reusable approvals.

- Provide persisted access profiles ReadOnly, Standard (WorkspaceAuto; default), and Supervised (AskEveryEdit), selectable from Composer and Settings. ReadOnly permits safe workspace reads/search only and blocks file mutations and shell. Plan always imposes ReadOnly; children cannot exceed their parent's effective ceiling. Unknown or invalid profiles fail closed.
- Standard permits ordinary workspace file writes/edits automatically only with the mandatory pre-mutation checkpoint facility specified for Stage 2 PR 2B. Sensitive paths and outside-workspace mutations require explicit approval. Supervised requires approval for every edit/write and shell command. Until verified native sandboxing is available, every shell command requires separate consent under every execution-capable profile.
- Reject agent reads outside the workspace and reads of private credential/home stores (including .ssh, .aws, .gnupg, .kube, .config/gh, browser profiles and OS keychain files). Resolve canonical paths and links before evaluating boundaries. These deny-read boundaries cannot be widened by rules, approval scope, project configuration or children.
- Treat .env*, *.pem, *.key, id_rsa*, .git/hooks/**, .git/config, and .nexora/** as sensitive workspace write targets. They never auto-write in Standard. Agent self-modification of .nexora policy/instructions remains protected.
- Classify all shell segments and nested expansions, including chaining, pipelines, subshells, backticks, redirection, heredocs and loops. Use the highest risk of all segments; ambiguous/unparseable commands require explicit approval. Never grant shell access using a command-prefix check alone. Surface DependencyInstall (with exact package names), DestructiveGit, PublishOrRemote, MassDelete, or GeneralShell in the approval. Recursive deletion or deletion of more than three files is MassDelete.
- File/tool approvals offer Allow once, Allow for run, and Deny where reusable consent is permitted. Shell and dangerous categories offer only Allow once and Deny. A rule or cached group must never bypass the effective profile, hard deny boundaries, or mandatory command-specific consent.
- Bind reusable approvals to workspace root, tool, canonical command/path, environment fingerprint, sandbox posture, access profile and policy fingerprint. Any change invalidates the approval. Preserve truthful per-call approval provenance.
- GeneralShell may run automatically in Standard only after the separately delivered native OS sandbox passes its runtime boundary probes. Otherwise show the actual isolation/fallback status and require per-command consent. This requirement does not authorize a simulated sandbox or describe cwd checks as isolation.

## 18. Nexora 2.0 M04 pre-mutation checkpoints & revert (Stage 2 PR 2B)

- Before any `write_file` or `edit_file` mutation executes, Nexora shall capture a durable, content-addressed pre-mutation file checkpoint (recording whether the target existed prior to mutation, pre-mutation SHA-256 and byte size, and post-mutation SHA-256 and byte size). If pre-mutation capture fails, the write/edit shall fail closed without mutating the workspace.
- Store checkpoint content blobs outside the workspace under `<app_data>/checkpoints/` so workspace tools and `.nexora/` cannot tamper with backup bytes. Once this verified checkpoint facility is active, `Standard` mode permits ordinary workspace `write_file` and `edit_file` mutations automatically while keeping sensitive-path and outside-workspace approvals enforced.
- Provide one-click file-level and turn-level Undo / Revert across app restarts: restore the pre-mutation bytes (or remove a newly created file when `pre_existed = 0`) after re-validating canonical workspace and symlink boundaries. If the target file was modified externally after `post_blob_sha256`, fail closed with a conflict warning unless the user explicitly confirms overwrite.
- Deleting a conversation or run shall cascade-delete its checkpoint metadata and garbage-collect unreferenced checkpoint blobs without deleting or modifying original user workspace files.

# 19. Stage 12 Runtime Stabilization, Unified 3-Mode Access, Web Tools & Local Models

These requirements amend §17 where noted and specify Stage 12 capabilities.

## 19.1 Unified 3-Mode Access Model (Amending §17)

- Unify user-facing access profiles to **exactly three modes**, with `Plan` acting as the orthogonal read-only mode (no 4th access mode):
  1. **Ask permissions (`Supervised`):** Workspace read-only tools (`read_file`, `list_directory`, `search_files`) auto-run; workspace mutations, shell commands, MCP calls, and internet access always require explicit approval.
  2. **Auto-approve safe (`SemiAutonomous` / `Standard`):** Auto-approves ordinary workspace writes guarded by pre-mutation checkpoints (§18); sensitive paths, outside-workspace writes, unsafe shell commands, MCP calls, and internet access (host-bound consent) require explicit approval.
  3. **Full access (`FullAutonomous`):** Auto-approves all tool categories without exceptions (including `execute_command`, `ExternalMcp`, `web_search`/`web_fetch`, and file mutations) **only** after an explicit user risk-acknowledgment opt-in (`agent.full_access_acknowledged`).
- Legacy `read_only` persisted configurations shall map safely on read to `Ask permissions` (`Supervised`) without crashing. Project-level `.nexora/config.json` files shall never elevate access to `Full access`.
- Even under `Full access`, the following safeguards remain strictly enforced: SSRF IP/DNS pinning, OS keyring secret isolation and secret redaction (`CommandError` secret-free), explicit `Deny` rules (deny-wins), run budgets/timeouts, immediate user `Stop` cancellation, subagent ceilings (`<= parent`), and **pausing for user confirmation whenever `scan_observation` detects a prompt-injection marker** in untrusted web or MCP output.

## 19.2 Web Search & Fetch Tools

- Provide native `web_search` and `web_fetch` agent tools, **default-on** (`agent.web.enabled = true`), disableable per user or per project, hidden in `Plan`/read-only runs and offline mode.
- Under Modes 1–2, `ExternalWebRead` requires per-call host-bound consent (never eligible for sticky groups or persistent allow rules); under `Full access`, web tools auto-run while preserving injection-marker pause on `scan_observation` hits.
- Default search backend is keyless DuckDuckGo, with optional keyed Tavily, Brave, and Exa (API keys stored exclusively in the OS keyring) and optional SearXNG (HTTPS or validated loopback).
- `web_fetch` enforces fail-closed SSRF protection (public-routable IP checks, DNS pinning, redirects disabled), streaming/decompression byte caps, untrusted-content sanitization, and an explicit `[truncated]` marker when truncated.

## 19.3 Local Models, Provider Catalog & ChatGPT OAuth

- Support dedicated local provider identities (`ollama`, `lmstudio`, `llama_cpp`, `local_openai_compatible`) with keyless execution permitted **only** for `is_local` connections targeting validated loopback endpoints, in-memory model discovery/metadata caching, and per-connection local timeouts.
- Resolve model capabilities via per-field cascade (`ManualOverride > Live API > BuiltInCatalog/FamilyRules > Unknown`), expose `max_output_tokens` and secret-free `test_provider_connection` diagnostics, mark `xkiro` (and `opencode_zen` if live `/models` verification fails) as `deprecated/hidden`, and keep `SUPPORTED_MODELS` / `MODEL_RATES` aligned with live-verified models.
- Keep `dynamic_agent_client` as the primary `Sign in with ChatGPT` OAuth flow with non-fatal `list_plan_models` (dual-schema + baseline fallback), `oaiapp_` and `app_` client ID prefixes, `120s` `iat` clock-skew leeway, and RFC 6749 §5.1 `None` scope handling.



# 20. Nexora CLI Contract

These requirements record CLI-PR 0. They define the target behavior for the
[CLI design brief](NEXORA-CLI-DESIGN-BRIEF.md) and subsequent implementation.

## 20.1 Access, Web and Local Models

- CLI shall use the Stage 12 policy and settings shared with Desktop. The only
  selectable access modes are **Ask permissions**, **Auto-approve safe**, and
  **Full access**. Plan is a separate read-only intent. Legacy `read_only`
  shall resolve to Ask permissions and Full access requires the explicit
  personal acknowledgement in §19.1. CLI flags and project settings cannot
  supply that acknowledgement or exceed the effective access ceiling.
- CLI shall support Stage 12 Web Search and Web Fetch under §19.2. Both are
  default-on and disableable and unavailable in Plan or offline mode. In Ask permissions and
  Auto-approve safe, `ExternalWebRead` requires one-time consent bound to the
  requested host. Full access retains the runtime's safety checks and
  injection-marker confirmation. Batch execution shall fail closed if a
  required consent or answer cannot be obtained.
- CLI shall support the four Local Models connection types under §19.3,
  including validated loopback-only keyless execution, discovery, the per-field
  capability cascade, and secret-free connection diagnostics. The
  `chatgpt_subscription` provider and its OAuth flow remain Desktop-only. CLI
  shall exclude that provider from selection, setup, explicit launch, and
  fallback from stored defaults.

## 20.2 Terminal Behavior

- CLI shall support neutral monochrome in TrueColor, 256-color, and ANSI 16
  with text and position cues in every tier. Green is reserved for
  Done/Connected, amber for Approval and Full access risk warnings, and red
  for Error/Denied.
- Nonempty `NO_COLOR`, `TERM=dumb`, and `--plain` take precedence over
  `--color always`. Supported fullscreen navigation may remain under
  `NO_COLOR`, with SGR and OSC-8 disabled. `TERM=dumb` and `--plain` use text
  without terminal control sequences. Bare `nexora --plain` emits command
  guidance. Machine output and redirected bare invocations never enter the
  fullscreen TUI.
- OSC-8 is opt-in on supported TTYs for validated HTTP(S) URLs and canonical
  paths inside the current workspace. Plain, no-color, and machine output
  retain readable link text without OSC-8 sequences.
- The requested Inspector opens in a side split at 140 or more columns and
  30 or more rows, with 140×45 as the wide reference. At smaller usable
  dimensions it is an overlay. Resize preserves focus, selection, scroll
  position, and draft.
- Bracketed paste is a literal edit with no submit or shortcut action. Enter
  submits only in verified bracketed-paste mode. Otherwise Enter inserts a
  newline and the user submits with F5 or the explicit Send action.
- Machine runs preserve the versioned JSON/JSONL contract and stable exit
  codes in the CLI brief. Diagnostics remain on stderr.
