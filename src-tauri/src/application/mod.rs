//! Application layer: state, workflow, coordination, validation
//! (ARCHITECTURE.md §5).
//!
//! Services here orchestrate the infrastructure layer (repositories) and
//! expose application-facing behavior, including
//! [`settings::SettingsService`], [`providers::ProviderService`],
//! [`execution::RequestExecutionService`],
//! [`conversations::ConversationService`] (ROADMAP.md Phase 4 — Conversations),
//! [`prompts::PromptLibraryService`] (ROADMAP.md Phase 5 — Prompt Library),
//! [`attachments::AttachmentService`] (ROADMAP.md Phase 6 — Documents),
//! [`search::LocalSearchService`] (ROADMAP.md Phase 7 — Local Search),
//! [`export::ExportService`] (ROADMAP.md Phase 8.1 — Conversation Export), and
//! [`import::ImportService`] (ROADMAP.md Phase 8.2 — Conversation Import).
//! [`routing::RoutingService`] persists ordered provider→model routing
//! profiles through the settings store with capability-aware resolution.
//! [`flags::FlagService`] resolves the 2.0 feature-flag gates through the
//! workspace → global → default precedence.

// This crate has no application-layer consumer yet (Tauri commands arrive in
// later tasks), so service items not yet referenced are intentionally unused.
// Remove this attribute once a consumer references a service.
#![allow(dead_code)]

pub mod agent;
pub mod attachments;
pub mod capabilities;
pub mod compat;
pub mod confirmations;
pub mod context_stats;
pub mod conversations;
pub mod data_management;
pub mod debt;
pub mod dep_inventory;
pub mod discovery;
pub mod execution;
pub mod export;
pub mod flags;
pub mod github;
pub mod import;
pub mod local_models;
pub mod managed_attachments;
pub mod mcp;
pub mod model_catalog;
pub mod personal_providers;
pub mod privacy;
pub mod project_dir;
pub mod prompt_context;
pub mod prompts;
pub mod providers;
pub mod pty_terminal;
pub mod refactor_apply;
pub mod release;
pub mod repo_audit;
pub mod routing;
pub mod search;
pub mod settings;
pub mod system;
pub mod terminal;
pub mod testgen;
pub mod version_control;
pub(crate) mod web;
pub mod workspace;
