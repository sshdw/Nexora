//! Workspace-folder IPC commands: the Tauri side of the folder picker.
//!
//! Thin translation only (ARCHITECTURE.md §5): each command delegates to the
//! application-layer workspace guard
//! ([`crate::application::workspace`]) and the existing settings service, and
//! maps failures into secret-free [`CommandError`] values. No business logic
//! lives here beyond that translation.

// Tauri command handlers must take ownership of their deserialized
// arguments: serde cannot borrow into the wire payload, so passing by
// value here is a framework requirement, not a review defect.
#![allow(clippy::needless_pass_by_value)]

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, State};

use crate::application::routing::{profile_file_name, RoutingProfile, TaskKind};
use crate::application::settings::SettingsService;
use crate::application::workspace::{
    list_roots, list_workspace_files, parse_recent, register_root, resolve_workspace_root,
    unregister_root, RootsList, WorkspaceFileTree, WORKSPACE_DEFAULT_DIR_NAME,
    WORKSPACE_RECENT_KEY,
};
use crate::infrastructure::database::Database;

use super::error::{CommandError, ErrorKind};

/// Default workspace location: the pre-picker `agent_workspace` directory
/// under the app-data dir. Used when no valid `agent.workspace_root` setting
/// exists (the pre-picker behavior). Shared with the version-control
/// commands, which resolve the same effective workspace root. The directory
/// creation itself lives in the application layer
/// ([`crate::application::workspace::ensure_workspace_dir`], AC-202); this
/// command only resolves the platform app-data base and maps failures.
pub(crate) fn default_root(app: &AppHandle) -> Result<PathBuf, CommandError> {
    let base = app.path().app_data_dir().map_err(|err| {
        CommandError::new(
            ErrorKind::Io,
            format!("the application data directory is unavailable: {err}"),
        )
    })?;
    crate::application::workspace::ensure_workspace_dir(&base)
        .map_err(|_| CommandError::new(ErrorKind::Io, "the agent workspace could not be created"))
}

/// Return the effective workspace root for tool scoping: the stored
/// `agent.workspace_root` when it names an existing directory, else the
/// default `agent_workspace` directory.
#[tauri::command]
pub(crate) fn get_workspace_root(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<String, CommandError> {
    let fallback = default_root(&app)?;
    let resolved = resolve_workspace_root(db.inner(), &fallback);
    Ok(resolved.to_string_lossy().to_string())
}

/// The UI root is an identity check, never a caller-controlled walk target.
pub(super) fn workspace_for_read(
    app: &AppHandle,
    db: &Database,
    expected: &str,
) -> Option<PathBuf> {
    if nexora_os_exec::user_denied_workspace_path(Path::new(expected)) {
        return None;
    }
    let base = app.path().app_data_dir().ok()?;
    // Neither read command creates the default workspace directory.
    let fallback = base.join(WORKSPACE_DEFAULT_DIR_NAME);
    crate::application::workspace::resolve_workspace_read_identity(db, &fallback, expected)
}

/// List relative file names only, scoped to the active workspace.
#[tauri::command]
pub(crate) async fn list_workspace_file_tree(
    workspace_root: String,
    app: AppHandle,
) -> Result<WorkspaceFileTree, CommandError> {
    let unavailable =
        || CommandError::new(ErrorKind::Io, "The workspace file list is unavailable.");
    tauri::async_runtime::spawn_blocking(move || {
        let db = app.state::<Database>();
        let root = workspace_for_read(&app, db.inner(), &workspace_root).ok_or_else(unavailable)?;
        list_workspace_files(&root).ok_or_else(unavailable)
    })
    .await
    .map_err(|_| unavailable())?
}

/// Persist `path` as the active workspace root and return its canonical form.
///
/// Back-compat single-root picker path: this runs the IDENTICAL validation
/// as `roots_add` by delegating to the shared registry
/// ([`register_root`]) — the guard (existence, UNC / system / drive-root)
/// plus the nesting refusal — so the legacy picker cannot register
/// overlapping roots that would defeat the disjoint-roots assumption. The
/// root becomes active and joins the registry and the 5-entry picker
/// history, exactly as if added via `roots_add`.
#[tauri::command]
pub(crate) fn set_workspace_root(
    path: String,
    db: State<'_, Database>,
) -> Result<String, CommandError> {
    register_root(db.inner(), path.as_str())
        .map(|canonical| {
            crate::application::agent::sandbox::refresh(&canonical);
            canonical.to_string_lossy().to_string()
        })
        .map_err(|err| CommandError::new(ErrorKind::InvalidInput, err.to_string()))
}

/// List the recent workspace roots (most-recent first, at most 5).
#[tauri::command]
pub(crate) fn list_workspace_recent(db: State<'_, Database>) -> Result<Vec<String>, CommandError> {
    let service = SettingsService::new(db.inner());
    let raw = service
        .read(WORKSPACE_RECENT_KEY)
        .map_err(CommandError::from)?;
    Ok(parse_recent(raw.as_deref()))
}

/// List the multi-root registry: the active root plus every registered root.
///
/// Read-only: the active entry is the resolved effective root (the stored
/// `agent.workspace_root` when it still validates, else the default
/// `agent_workspace` directory), followed by the stored registry entries
/// de-duplicated. Every root-aware feature (git panel, audit, terminal,
/// agent runs, GitHub lists, flags, diagnostics) follows the active entry.
/// A partial registry read still returns the effective root, with
/// `registry_complete: false` so the Projects view can offer a retry.
#[tauri::command]
pub(crate) fn roots_list(
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<RootsList, CommandError> {
    let fallback = default_root(&app)?;
    Ok(list_roots(db.inner(), &fallback))
}

/// Register `path` as a root and make it the active root (idempotent).
///
/// Validates with the workspace guard (must exist, canonicalized, no UNC /
/// system / drive-root) and refuses nesting inside (or around) an existing
/// root with fixed vocabulary. Returns the updated registry view so the
/// switcher refreshes in one round trip.
#[tauri::command]
pub(crate) fn roots_add(
    path: String,
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<RootsList, CommandError> {
    let fallback = default_root(&app)?;
    register_root(db.inner(), path.as_str())
        .map_err(|err| CommandError::new(ErrorKind::InvalidInput, err.to_string()))?;
    let root = resolve_workspace_root(db.inner(), &fallback);
    crate::application::agent::sandbox::refresh(&root);
    Ok(list_roots(db.inner(), &fallback))
}

/// Unregister `path` from the registry and return the updated view.
///
/// Removing the active root clears it, so resolution falls back to the
/// default root; every root-aware feature follows on its next manual refresh.
/// Removal never deletes directories — registry bookkeeping only.
#[tauri::command]
pub(crate) fn roots_remove(
    path: String,
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<RootsList, CommandError> {
    let fallback = default_root(&app)?;
    let roots = unregister_root(db.inner(), path.as_str(), &fallback)
        .map_err(|err| CommandError::new(ErrorKind::InvalidInput, err.to_string()))?;
    let root = resolve_workspace_root(db.inner(), &fallback);
    crate::application::agent::sandbox::refresh(&root);
    Ok(roots)
}

/// Initialize the workspace `.nexora/` project directory (idempotent).
///
/// Resolves the effective workspace root (the stored `agent.workspace_root`
/// or the default `agent_workspace` directory) and creates `.nexora/` there
/// with its manifest, ignore file, and `profiles/` scaffold — only on this
/// explicit call, never implicitly. Existing files are never overwritten, and
/// every write is guarded to stay inside the workspace. Returns the `.nexora/`
/// directory path.
#[tauri::command]
pub(crate) fn nexora_init(app: AppHandle, db: State<'_, Database>) -> Result<String, CommandError> {
    let fallback = default_root(&app)?;
    let root = resolve_workspace_root(db.inner(), &fallback);
    let dir =
        crate::application::project_dir::init_nexora_dir(&root).map_err(CommandError::from)?;
    Ok(dir.to_string_lossy().to_string())
}

/// Persist one workspace-scoped routing profile document (`task` is `"chat"`
/// or `"agent"`) as `.nexora/profiles/<task>.json` under the effective
/// workspace root.
///
/// The document is validated with the routing single source
/// ([`RoutingProfile::from_json`]) before anything is written: invalid
/// documents are refused with a secret-free error and leave any existing file
/// untouched. The task label mirrors the checkpoint-label rule (run-snapshot
/// accessories): it is caller-chosen input, so an unknown label fails with
/// fixed vocabulary that never echoes it. `.nexoraignore` is never consulted
/// (`profiles/` is Nexora-owned config, not user content). Returns the written
/// file path.
#[tauri::command]
pub(crate) fn save_workspace_profile(
    task: String,
    document: String,
    app: AppHandle,
    db: State<'_, Database>,
) -> Result<String, CommandError> {
    let kind = TaskKind::parse(task.as_str()).ok_or_else(|| {
        CommandError::new(ErrorKind::InvalidInput, "unknown workspace profile task")
    })?;
    RoutingProfile::from_json(document.as_str()).map_err(|_| {
        CommandError::new(ErrorKind::InvalidData, "the workspace profile is invalid")
    })?;
    let fallback = default_root(&app)?;
    let root = resolve_workspace_root(db.inner(), &fallback);
    let file_name = profile_file_name(kind);
    crate::application::project_dir::save_profile_file(&root, file_name, document.as_str())
        .map_err(CommandError::from)?;
    Ok(root
        .join(crate::application::project_dir::NEXORA_DIR_NAME)
        .join(crate::application::project_dir::PROFILES_DIR_NAME)
        .join(file_name)
        .to_string_lossy()
        .to_string())
}

/// Discover hierarchical project instructions (`AGENTS.md` and
/// `.nexora/instructions.md`) bounded strictly inside the configured active
/// workspace root. Returns an empty summary when no explicit project
/// workspace root is set.
#[tauri::command]
pub(crate) fn discover_project_instructions(
    target_dir: Option<String>,
    db: State<'_, Database>,
) -> Result<crate::application::project_dir::DiscoveredInstructions, CommandError> {
    let Some(root) = crate::application::settings::configured_workspace_root(db.inner()) else {
        return Ok(crate::application::project_dir::DiscoveredInstructions::default());
    };
    let target_path = target_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::Path::new);
    crate::application::project_dir::discover_instructions(&root, target_path).map_err(Into::into)
}

#[cfg(test)]
mod tests {
    #[test]
    fn roots_list_wire_keeps_execution_and_known_entries_with_partial_registry() {
        use super::list_roots;
        use crate::application::settings::SettingsService;
        use crate::application::workspace::{WORKSPACE_RECENT_KEY, WORKSPACE_ROOTS_KEY};

        let database = crate::infrastructure::database::in_memory_database();
        let settings = SettingsService::new(&database);
        // No filesystem access: the effective fallback is a synthetic path.
        let fallback = std::path::Path::new("/app-data/agent_workspace");
        let roots = || serde_json::to_value(list_roots(&database, fallback)).unwrap();
        assert_eq!(roots()["registry_complete"], true);
        assert_eq!(roots()["active_is_implicit"], true);

        settings.write(WORKSPACE_ROOTS_KEY, Some("[")).unwrap();
        settings
            .write(WORKSPACE_RECENT_KEY, Some(r#"["/user/agent_workspace"]"#))
            .unwrap();
        let partial = roots();
        assert_eq!(partial["registry_complete"], false);
        assert_eq!(partial["active"], "/app-data/agent_workspace");
        assert_eq!(
            partial["roots"],
            serde_json::json!(["/app-data/agent_workspace", "/user/agent_workspace"])
        );
        assert_eq!(partial["active_is_implicit"], false);
        assert_eq!(partial["configured"], false);

        // A BLOB in the permissive settings table fails the String read at
        // the repository boundary, independently of invalid JSON syntax.
        database
            .lock()
            .unwrap()
            .execute(
                "UPDATE app_settings SET value = x'ff' WHERE key = ?1",
                [WORKSPACE_ROOTS_KEY],
            )
            .unwrap();
        assert!(settings.read(WORKSPACE_ROOTS_KEY).is_err());
        assert_eq!(roots(), partial);

        settings.write(WORKSPACE_ROOTS_KEY, Some("[]")).unwrap();
        let complete = roots();
        assert_eq!(complete["registry_complete"], true);
        assert_eq!(complete["active_is_implicit"], true);
        assert_eq!(complete["roots"], partial["roots"]);
    }

    /// Static wiring check (Fix 2 regression): the legacy `set_workspace_root`
    /// picker path must run the identical validation as `roots_add`,
    /// including the nesting refusal — it delegates to the shared
    /// [`crate::application::workspace::register_root`], never to a
    /// validate-and-write of its own. Needles use `concat!` so this test's
    /// own source never matches them verbatim.
    #[test]
    fn legacy_setter_delegates_to_the_shared_registry() {
        const SELF_SOURCE: &str = include_str!("workspace.rs");
        const DELEGATE: &str = concat!("register", "_root(db.inner()");
        const SOLO_GUARD: &str = concat!("validate", "_workspace_root");
        const SOLO_RING: &str = concat!("push", "_recent(");
        assert!(
            SELF_SOURCE.contains(DELEGATE),
            "set_workspace_root must delegate to the shared registry"
        );
        assert!(
            !SELF_SOURCE.contains(SOLO_GUARD),
            "no validate-only path may remain in the workspace commands"
        );
        assert!(
            !SELF_SOURCE.contains(SOLO_RING),
            "no direct ring write may remain in the workspace commands"
        );
    }
}
