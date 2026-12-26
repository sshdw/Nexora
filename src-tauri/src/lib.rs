mod application;
mod commands;
mod infrastructure;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// Run the Tauri desktop application.
///
/// Initializes logging, opens (and migrates) the shared `SQLite` database into
/// managed state, and registers every command handler before entering the
/// Tauri event loop.
///
/// # Panics
///
/// Panics when the Tauri runtime fails to start (e.g. the bundled assets or
/// window context cannot be built); startup failure is unrecoverable.
// The handler list grows with every command, so the function body exceeds
// the line-count lint by construction; the body is declarative registration.
#[allow(clippy::too_many_lines)]
pub fn run() {
    // Initialize logging first so database and migration events are captured
    // (ARCHITECTURE.md §11).
    infrastructure::logging::init();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        // ADD-10: native window-geometry persistence. The Rust-side builder
        // both restores the saved geometry when the window is created and
        // saves it on exit — no frontend calls, no JS guest bindings. The
        // `window-state:default` capability entry covers the plugin's
        // commands per the AGENTS.md plugin rule.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED
                        | tauri_plugin_window_state::StateFlags::VISIBLE
                        | tauri_plugin_window_state::StateFlags::FULLSCREEN,
                )
                .build(),
        )
        // 02-SECURITY-FRONTEND-IPC.md §4.2.3 / §6.1: the opener plugin is
        // re-added for exactly one sink — `open_external_url` (commands/
        // system.rs), invoked from Rust after its own validation. The webview
        // capability grants only `opener:allow-open-url` with a https-only
        // URL scope (`capabilities/default.json`); `opener:default` would also
        // grant open_path / reveal_item_in_dir and http — never used here.
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::conversations::create_conversation,
            commands::conversations::set_conversation_workspace,
            commands::conversations::list_conversations,
            commands::conversations::conversation_history,
            commands::conversations::rename_conversation,
            commands::conversations::archive_conversation,
            commands::conversations::restore_conversation,
            commands::conversations::send_message,
            commands::context::conversation_context_stats,
            commands::context::compact_conversation_context,
            commands::prompt_context::list_prompt_skills,
            commands::prompt_context::view_prompt_skill,
            commands::prompt_context::update_prompt_skill,
            commands::prompt_context::preview_prompt_context,
            commands::prompts::create_prompt,
            commands::prompts::list_prompts,
            commands::prompts::update_prompt,
            commands::prompts::insert_prompt_into_conversation,
            commands::repo_audit::repo_audit,
            commands::debt::create_debt_item,
            commands::debt::list_debt_items,
            commands::debt::update_debt_item_status,
            commands::debt::delete_debt_item,
            commands::debt::import_debt_from_audit,
            commands::docs::docs_manifest,
            commands::testgen::testgen_drafts,
            commands::dep_refactor::dep_inventory,
            commands::dep_refactor::refactor_apply,
            commands::attachments::attach_file,
            commands::attachments::list_attachments,
            commands::attachments::remove_attachment,
            commands::attachments::save_clipboard_image,
            commands::providers::list_providers,
            commands::providers::supported_providers,
            commands::providers::list_personal_providers,
            commands::providers::upsert_personal_provider,
            commands::providers::delete_personal_provider,
            commands::providers::reload_personal_providers,
            commands::providers::import_personal_providers_json,
            commands::providers::preview_personal_provider_endpoint,
            commands::providers::list_available_providers,
            commands::providers::is_provider_available,
            commands::providers::provider_health,
            commands::providers::list_ready_local_providers,
            commands::providers::create_provider,
            commands::providers::remove_provider,
            commands::providers::get_model_capabilities,
            commands::providers::list_model_capabilities,
            commands::providers::set_model_capability_override,
            commands::providers::clear_model_capability_override,
            commands::providers::refresh_provider_model_metadata,
            commands::providers::list_connection_discovery_states,
            commands::providers::discover_provider_models,
            commands::providers::test_provider_connection,
            commands::credentials::add_provider_credential,
            commands::credentials::update_provider_credential,
            commands::credentials::remove_provider_credential,
            commands::credentials::has_provider_credential,
            commands::credentials::chatgpt_oauth_status,
            commands::credentials::chatgpt_oauth_start,
            commands::credentials::chatgpt_oauth_refresh,
            commands::credentials::chatgpt_oauth_disconnect,
            commands::compat::get_compat_config,
            commands::compat::set_compat_config,
            commands::compat::compat_status,
            commands::confirmations::request_confirmation,
            commands::search::search,
            commands::import_export::export_conversation,
            commands::import_export::export_conversation_to_file,
            commands::import_export::export_conversation_via_dialog,
            commands::import_export::import_conversation,
            commands::import_export::import_vscode_settings,
            commands::import_export::import_mcp_servers,
            commands::import_export::export_setup,
            commands::import_export::export_setup_to_file,
            commands::import_export::export_setup_via_dialog,
            commands::import_export::import_setup,
            commands::mcp::mcp_list_servers,
            commands::mcp::mcp_upsert_server,
            commands::mcp::mcp_remove_server,
            commands::mcp::mcp_set_server_enabled,
            commands::mcp::mcp_list_server_tools,
            commands::mcp::mcp_set_bearer_token,
            commands::mcp::mcp_clear_auth,
            commands::mcp::mcp_start_oauth,
            commands::mcp::mcp_refresh_oauth,
            commands::settings::get_setting,
            commands::settings::set_setting,
            commands::settings::delete_setting,
            commands::settings::list_settings,
            commands::settings::get_resolved_settings,
            commands::settings::save_scoped_setting,
            commands::workspace::get_workspace_root,
            commands::workspace::list_workspace_file_tree,
            commands::workspace::set_workspace_root,
            commands::workspace::list_workspace_recent,
            commands::workspace::roots_list,
            commands::workspace::roots_add,
            commands::workspace::roots_remove,
            commands::workspace::nexora_init,
            commands::workspace::save_workspace_profile,
            commands::workspace::discover_project_instructions,
            commands::data_management::confirm_delete_conversation,
            commands::data_management::confirm_delete_prompt,
            commands::data_management::delete_conversation_permanently,
            commands::data_management::delete_prompt_permanently,
            commands::data_management::clear_application_data,
            commands::flags::flags_status,
            commands::agent::start_agent_run,
            commands::agent::cancel_agent_run,
            commands::agent::kill_subagent,
            commands::agent::resolve_agent_approval,
            commands::agent::extend_agent_run,
            commands::agent::agent_set_mode,
            commands::agent::pause_agent_run,
            commands::agent::resume_agent_run,
            commands::agent::list_agent_runs,
            commands::agent::list_run_plans,
            commands::agent::decide_run_plan,
            commands::agent::continue_agent_run,
            commands::agent::list_conversation_run_events,
            commands::agent::list_agent_steps,
            commands::agent::get_agent_step_observation,
            commands::agent::inspect_run,
            commands::agent::inspect_run_live,
            commands::agent::spend_dashboard,
            commands::agent::activity_feed,
            commands::agent::add_permission_rule,
            commands::agent::remove_permission_rule,
            commands::agent::list_permission_rules,
            commands::agent::list_run_checkpoints,
            commands::agent::revert_file_checkpoint,
            commands::agent::revert_turn_checkpoints,
            commands::agent::list_run_questions,
            commands::agent::answer_run_question,
            commands::agent::clarify_agent_run,
            commands::agent::enqueue_work_item,
            commands::agent::list_work_queue,
            commands::agent::update_work_queue_item,
            commands::agent::reorder_work_queue,
            commands::agent::cancel_work_queue_item,
            commands::agent::run_next_work_item,
            commands::tasks::create_task,
            commands::tasks::list_tasks,
            commands::tasks::list_task_steps,
            commands::tasks::update_task,
            commands::tasks::delete_task,
            commands::tasks::start_task_run,
            commands::tasks::stop_task_run,
            commands::tasks::acquire_task_lock,
            commands::tasks::release_task_lock,
            commands::tasks::heartbeat_task_lock,
            commands::tasks::move_task,
            commands::terminal::terminal_run,
            commands::terminal::terminal_kill,
            commands::terminal::terminal_explain,
            commands::terminal::terminal_pty_spawn,
            commands::terminal::terminal_pty_write,
            commands::terminal::terminal_pty_resize,
            commands::terminal::terminal_pty_kill,
            commands::version_control::git_info,
            commands::version_control::git_file_diff,
            commands::version_control::git_commit_diff,
            commands::version_control::git_stage,
            commands::version_control::git_unstage,
            commands::version_control::git_commit,
            commands::version_control::git_push,
            commands::version_control::git_fetch,
            commands::version_control::git_pull,
            commands::version_control::git_branches,
            commands::version_control::git_branch_create,
            commands::version_control::git_branch_switch,
            commands::version_control::git_branch_delete,
            commands::version_control::git_stash_list,
            commands::version_control::git_stash_push,
            commands::version_control::git_stash_pop,
            commands::version_control::git_conflict_diff,
            commands::version_control::git_resolve_conflict,
            commands::version_control::git_abort_merge,
            commands::version_control::git_prepare_review_diff,
            commands::version_control::git_generate_commit_message,
            commands::version_control::git_explain_commit,
            commands::github::gh_issues,
            commands::github::gh_pulls,
            commands::github::gh_actions,
            commands::github::gh_action_log,
            commands::github::gh_runners,
            commands::release::release_status,
            commands::release::create_issue_for_finding,
            commands::sandbox::get_sandbox_status,
            commands::web::get_web_access_config,
            commands::web::set_web_search_credential,
            commands::web::remove_web_search_credential,
            commands::web::has_web_search_credential,
            commands::system::diagnostics_bundle,
            commands::system::update_check,
            commands::system::snapshot_database,
            commands::system::open_external_url,
            commands::privacy::privacy_status,
            commands::privacy::privacy_export,
            commands::privacy::privacy_wipe,
        ])
        .setup(|app| {
            // One resolver for both shells (issue #161): the app-data rule
            // used by the CLI is the rule used here, never a guessed path.
            let db_path = nexora_core::storage::app_data::database_path().ok_or_else(|| {
                std::io::Error::other(
                    "the app-data directory is not defined for this platform",
                )
            })?;
            let db_dir = db_path
                .parent()
                .ok_or_else(|| std::io::Error::other("the database path has no parent"))?;
            std::fs::create_dir_all(db_dir)?;

            // Instance lease first (issue #161): only the first live process
            // may sweep orphaned runs/tasks. A second window shares the lease
            // and leaves the first one's in-flight rows alone.
            let mut lease =
                nexora_core::storage::lifecycle::InstanceLease::acquire(&db_path)?;

            // Open the database, apply pragmas, and run pending migrations
            // (ROADMAP.md Phase 0; DATABASE.md §3–§5). Migration leadership
            // is cross-process; a busy peer past the 5s budget fails honestly.
            let opened = infrastructure::database::open(&db_path).map_err(|err| {
                log::error!("sqlite initialization failed: {err}");
                err
            })?;
            // Store the single connection as shared application state so it
            // outlives setup() and remains available for the application's
            // lifetime (ROADMAP.md Phase 0; Tauri managed state).
            let db = infrastructure::database::Database::new(opened);
            match nexora_core::storage::lifecycle::sweep_orphans(&db, &lease) {
                Ok(report) if report.skipped_live_instance => {
                    log::info!("another Nexora instance is live; orphan sweep skipped");
                }
                Ok(report) => {
                    if report.runs > 0 {
                        log::info!("swept {} orphaned agent runs to error", report.runs);
                    }
                    if report.tasks > 0 {
                        log::info!("swept {} orphaned agent tasks to failed", report.tasks);
                    }
                }
                Err(err) => log::warn!("orphaned run sweep failed: {err}"),
            }
            lease.become_shared()?;
            // Resolve persisted workspace settings, never process cwd. Failed probes
            // select PerCommandConsent without aborting application startup.
            let app_data = app.path().app_data_dir()?;
            let fallback = application::workspace::ensure_workspace_dir(&app_data)?;
            let workspace = application::workspace::resolve_workspace_root(&db, &fallback);
            application::agent::sandbox::refresh(&workspace);
            infrastructure::providers::personal::initialize_default_store(
                db_dir.join(infrastructure::providers::personal::PERSONAL_PROVIDERS_FILE_NAME),
            );
            application::personal_providers::sync_active_providers_to_db(&db);
            app.manage(db);
            // Keep the shared lease alive for the whole process lifetime.
            app.manage(lease);
            // Disk-backed pre-mutation file checkpoint blob store under `<app_data>/checkpoints`.
            let checkpoint_store = application::agent::checkpoints::CheckpointStore::open(
                db_dir.join("checkpoints"),
            )
            .map_err(|err| std::io::Error::other(err.summary()))?;
            app.manage(checkpoint_store);
            app.manage(application::managed_attachments::AttachmentStore::open(
                db_dir.join("attachments"),
            )?);
            // Hold the active-run registry as managed state (Task 5.1): an
            // `Arc` so the agent IPC commands can clone an owned handle into
            // `spawn_blocking` and the spawned run threads.
            app.manage(std::sync::Arc::new(
                application::agent::service::AgentRunRegistry::default(),
            ));
            // Hold the active-task registry as managed state (task manager):
            // an `Arc` so the task IPC commands can clone an owned handle
            // into `spawn_blocking` and the spawned loop threads.
            app.manage(std::sync::Arc::new(
                application::agent::tasks::TaskRegistry::default(),
            ));
            // Hold the single-session terminal registry as managed state
            // (terminal panel): an `Arc` so the terminal IPC commands can
            // claim the session and clone the kill token into
            // `spawn_blocking`.
            app.manage(std::sync::Arc::new(
                application::terminal::TerminalRegistry::new(),
            ));
            // Hold the interactive PTY terminal manager as managed state so
            // IPC commands and orderly window shutdown share live shell handles.
            app.manage(std::sync::Arc::new(
                application::pty_terminal::PtyTerminalManager::new(),
            ));
            // Hold the server-side confirmation registry as managed state
            // (NEX-SEC-004): an `Arc` so the mint command and the consuming
            // destructive commands share the pending single-use ids.
            app.manage(std::sync::Arc::new(
                application::confirmations::ConfirmationRegistry::new(),
            ));
            // Install the process-wide provider execution sources
            // (NEX-ARCH-002 / AC-101): the concrete provider executors are
            // wired HERE, in the composition root, and the application layer
            // resolves them only through the `nexora_core::provider` seam —
            // `application::execution` never names a concrete provider, and
            // the provider executors never import application types.
            let (executors, credentials) =
                infrastructure::providers::registry::execution_sources();
            application::execution::install_execution_sources(executors, credentials)
                .map_err(std::io::Error::other)?;
            // Confirm the shared connection is reachable through managed state
            // and record the applied schema version; startup fails loudly if it
            // is not (DATABASE.md §4–§5).
            let db = app.state::<infrastructure::database::Database>();
            let conn = db.lock()?;
            let version: i64 = conn.query_row(
                "SELECT COALESCE(MAX(version), 0) FROM schema_version",
                [],
                |row| row.get::<_, i64>(0),
            )?;
            log::info!(
                "sqlite initialized at {} (schema v{})",
                db_path.display(),
                version
            );

            Ok(())
        })
        .on_window_event(|window, event| {
            // NEX-TASK-002 orderly shutdown: on window close, cancel every
            // active run/task/terminal session and join the retained threads
            // with a short bounded deadline — then the quit proceeds whether
            // or not every thread unwound (never `prevent_close`, never hang
            // the quit path). Each thread finalizes its own persisted rows on
            // the cancel unwind, so an orderly quit leaves no `running` rows
            // behind; the startup sweep stays the crash fallback.
            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                let app = window.app_handle();
                let summary = crate::application::agent::shutdown::shutdown_managed(
                    &app.state::<std::sync::Arc<
                        crate::application::agent::service::AgentRunRegistry,
                    >>(),
                    &app.state::<std::sync::Arc<crate::application::agent::tasks::TaskRegistry>>(),
                    &app.state::<std::sync::Arc<crate::application::terminal::TerminalRegistry>>(),
                );
                let pty_killed = app
                    .state::<commands::terminal::ManagedPtyTerminal>()
                    .kill_all();
                log::info!(
                    "orderly shutdown: {} run(s) + {} task(s) cancelled (terminal: {}, pty: {}), {} run + {} task handle(s) unjoined past the deadline",
                    summary.runs_cancelled,
                    summary.tasks_cancelled,
                    summary.terminal_cancelled,
                    pty_killed,
                    summary.runs_unjoined,
                    summary.tasks_unjoined,
                );
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
