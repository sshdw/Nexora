//! `SQLite` foundation: connection bootstrap and forward-only migration runner.
//!
//! Implements the Phase 0 database responsibilities of ROADMAP.md (`SQLite`
//! initialization and the migration runner) against the rules in DATABASE.md:
//!
//! - WAL journal mode and foreign-key enforcement are enabled on every
//!   connection (DATABASE.md §3).
//! - Schema changes are tracked in the `schema_version` bookkeeping table
//!   (DATABASE.md §4). The table is created by the runner itself and is not a
//!   numbered migration.
//! - Migrations are forward-only, incremental, and atomic. The application
//!   refuses to start when the database schema version is newer than the
//!   application's known migration set (DATABASE.md §5).
//!
//! Business-table migrations materialize the DATABASE.md schema (§7–§11) via
//! [`MIGRATIONS`]: the base tables and their functional indexes (v1), the FTS5
//! search indexes and their synchronization triggers (v2), the
//! `updated_at` maintenance triggers (v3), the agent run persistence tables
//! `agent_runs` / `agent_steps` (v4, Task 4.2), the spend-guard columns and
//! widened status CHECK (v5, Task 4.3), and the per-folder
//! `conversations.workspace_root` column (v6), the persistent permission
//! rules table `permission_rules` plus the `agent_steps` provenance columns
//! (v7, M1-core), the task-manager tables `agent_tasks` /
//! `agent_task_steps` (v8, task manager + autonomous mode), the monotonic
//! `updated_at` touch triggers (v12, NEX-DB-001/003), the cross-column
//! lifecycle invariants (v13, NEX-DB-002/004/006), and the per-turn
//! `agent_steps` token-usage columns (v14, NEX-AGENT-005), and the explicit
//! interrupted-history marker (v15, SRS §12.1).

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::ffi::ErrorCode;
use rusqlite::{params, Connection, OpenFlags};

/// Busy budget shared by the `SQLite` pragma and the cross-process migration
/// leadership lock. Past this budget the caller gets an honest
/// [`DatabaseError::Busy`] instead of an unbounded wait or a silent
/// read-only fallback.
pub const BUSY_TIMEOUT_MS: u64 = 5000;

/// Errors raised while opening or migrating the database.
#[derive(Debug)]
pub enum DatabaseError {
    /// A `SQLite` operation failed.
    Sqlite(rusqlite::Error),
    /// The on-disk schema version is newer than the application's migrations.
    SchemaTooNew {
        /// Schema version recorded in the database file.
        db_version: i64,
        /// Highest migration version known to this build of the application.
        app_version: i64,
    },
    /// The shared connection lock was poisoned by a panicking holder.
    /// Recoverable: [`Database::lock`] clears the poison and resets the
    /// connection before returning this, so one panicking holder fails only
    /// its observing call instead of bricking every later operation.
    Lock(String),
    /// The `schema_version` bookkeeping rows are not the contiguous
    /// `1..=MAX(version)` run the forward-only runner applies (NEX-DB-007):
    /// a version was skipped or removed, so continuing would silently
    /// mis-migrate. Fails loud at startup instead; carries only the first
    /// missing version, never SQL or content.
    SchemaGap {
        /// First migration version missing from the bookkeeping table.
        missing: i64,
    },
    /// Another process held the write/migration lock past the
    /// [`BUSY_TIMEOUT_MS`] budget. Deliberately a fixed message: callers get
    /// an honest "retry when it finishes" instead of an unbounded wait, a
    /// silent read-only downgrade, or a guess about the other process.
    Busy,
    /// A filesystem operation around the database (migration-leadership or
    /// instance lock) failed.
    Io(io::Error),
}

impl std::fmt::Display for DatabaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sqlite(err) => write!(f, "sqlite error: {err}"),
            Self::SchemaTooNew {
                db_version,
                app_version,
            } => write!(
                f,
                "database schema version {db_version} is newer than the \
                 application's known migrations ({app_version})"
            ),
            Self::Lock(msg) => write!(f, "database connection lock poisoned: {msg}"),
            Self::SchemaGap { missing } => write!(
                f,
                "database schema is missing migration version {missing}: \
                 the migration history is incomplete and startup cannot continue"
            ),
            Self::Busy => write!(
                f,
                "database is busy: another Nexora process held the write lock \
                 longer than 5s; retry when it finishes"
            ),
            Self::Io(err) => write!(f, "storage i/o error: {err}"),
        }
    }
}

impl std::error::Error for DatabaseError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Sqlite(err) => Some(err),
            Self::Io(err) => Some(err),
            Self::SchemaTooNew { .. } | Self::Lock(_) | Self::SchemaGap { .. } | Self::Busy => None,
        }
    }
}

/// Classify a storage failure into the shared, secret-free error taxonomy.
///
/// Both types are local to this crate, which is why the mapping lives here
/// (the desktop cannot implement `From<DatabaseError> for CoreError` — both
/// are foreign there). Every shell therefore assigns the same category and
/// the same fixed user-facing text; only the fixed tag goes to the log.
impl From<DatabaseError> for crate::error::CoreError {
    fn from(err: DatabaseError) -> Self {
        let tag = match &err {
            DatabaseError::Sqlite(_) => "sqlite",
            DatabaseError::SchemaTooNew { .. } => "schema_too_new",
            DatabaseError::Lock(_) => "lock",
            DatabaseError::SchemaGap { .. } => "schema_gap",
            DatabaseError::Busy => "busy",
            DatabaseError::Io(_) => "io",
        };
        log::error!("database operation failed (kind: {tag})");
        Self::new(
            crate::error::CoreErrorKind::Database,
            "a database operation failed; no data was changed".to_string(),
        )
    }
}

impl From<rusqlite::Error> for DatabaseError {
    fn from(err: rusqlite::Error) -> Self {
        // Busy and Locked are not generic SQLite failures: they mean another
        // connection/process still holds the write lock past `busy_timeout`.
        // Surface that as the honest typed `Busy` instead of a raw SQL text
        // the UI would have to guess about.
        match &err {
            rusqlite::Error::SqliteFailure(code, _)
                if matches!(
                    code.code,
                    ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked
                ) =>
            {
                Self::Busy
            }
            _ => Self::Sqlite(err),
        }
    }
}

/// Forward-only, ordered database migrations.
///
/// Each entry is `(version, sql)` with monotonically increasing, unique
/// versions (DATABASE.md §4–§5). The `schema_version` bookkeeping table is
/// created by the migration runner itself and is never a numbered migration.
///
/// The migration set materializes the schema documented in DATABASE.md:
///
/// - v1: the base tables — `providers` (§7.5), `conversations` (§7.1),
///   `messages` (§7.2), `prompts` (§7.3), `attachments` (§7.4), and
///   `app_settings` (§7.6) — with their documented columns, defaults, CHECK
///   constraints, and foreign keys, plus the functional indexes of §8.
/// - v2: the FTS5 search indexes `conversations_fts` / `messages_fts` /
///   `prompts_fts` (§10) and the synchronization triggers that keep them
///   current (§11). Update/delete synchronization uses
///   `DELETE FROM ..._fts WHERE rowid = old.id`; the FTS5 special `'delete'`
///   command is unsupported for these regular content-storing tables.
/// - v3: the `updated_at` maintenance triggers (§11) for `conversations`
///   (title/status) and `prompts` (title/content).
/// - v4: the agent run persistence tables `agent_runs` (§7.8) and
///   `agent_steps` (§7.9) with their columns, defaults, CHECK constraints,
///   foreign keys (§9), `UNIQUE(run_id, seq)`, and functional indexes (§8) —
///   agent roadmap, Task 4.2.
/// - v5: the spend-guard columns `spent_micro_usd` / `limit_micro_usd` and the
///   widened `status` CHECK (`spend_limit_exceeded`, Task 4.3) via a validated
///   rebuild of `agent_runs` (DATABASE.md §5).
/// - v6: the per-folder history column `conversations.workspace_root`
///   (`TEXT NULL CHECK (length <= 1024)`, no FK): the canonical workspace root
///   a conversation belongs to, `NULL` for pre-picker rows.
/// - v7: the persistent permission rules table `permission_rules` (M1-core)
///   with its documented columns, defaults, CHECKs and UNIQUE, seeded with
///   the coding shell-ask row, plus the `agent_steps` provenance columns
///   `rule_id` / `group_key` / `decided_by` via a validated rebuild.
/// - v8: the task-manager tables `agent_tasks` and `agent_task_steps` (task
///   manager + autonomous mode): user-defined task lists whose steps the
///   autonomous loop executes through the existing agent run path.
/// - v9: the local-only usage ledger `usage_ledger` (privacy center): per-day
///   counters of whitelisted event kinds — no content columns by construction
///   (only the fixed `kind` vocabulary plus integer `day` / `count`), kept to
///   the last 90 days by the recording path. There is no upload anywhere.
/// - v10: the technical-debt backlog table `debt_items` (debt backlog):
///   manual entries plus idempotent imports of `repo_audit` findings.
/// - v11: the kanban edit-lock table `task_locks` (P2 kanban+locks): at most
///   one row per task (`task_id` PK, CASCADE on task delete), carrying the
///   holder label, an opaque token, and a mandatory deadline
///   (`CHECK (expires_at > acquired_at)` — no eternal lock; steal-on-expiry
///   is enforced by the repository, never by the schema).
/// - v12: monotonic `updated_at` touch triggers (NEX-DB-001/003): the v3
///   `conversations_touch_updated_at` / `prompts_touch_updated_at` triggers
///   wrote `updated_at = unixepoch()`, so any row whose `created_at` lies in
///   the future (a within-skew import, an NTP/snapshot backward clock move)
///   failed its next update against the `updated_at >= created_at` CHECK and
///   bricked the row. The triggers now write
///   `max(unixepoch(), created_at)`, keeping the CHECK satisfiable; the
///   repository-side `updated_at` writes on `conversations` / `agent_tasks`
///   use the same expression. The cross-column CHECKs are kept — they still
///   reject genuinely inverted timestamps at insert time.
/// - v13: cross-column lifecycle invariants (NEX-DB-002/004/006) via four
///   validated table rebuilds — the `messages` / `attachments` composite link
///   (with repair of pre-existing cross-conversation rows to the draft
///   state), the `agent_tasks` progress CHECK (with clamping), and the
///   `agent_runs` terminal-status / timestamp-ordering CHECKs (with minimal
///   honest repairs), plus `total_steps` normalization to the child-row
///   count.
/// - v14: per-turn token-usage columns on `agent_steps` (NEX-AGENT-005):
///   NULL-able `input_tokens` / `output_tokens` (`CHECK >= 0`), populated
///   from the provider-reported `response.usage` by the runner and read by
///   `application::context_stats`. A plain `ALTER TABLE ... ADD COLUMN`
///   (no rebuild: no FK/UNIQUE involved); pre-existing rows read as NULL
///   (honest unknown — the meter renders "n/a" for those turns, never a
///   fabricated zero).
pub const MIGRATIONS: &[(i64, &str)] = &[
    // v1 — base tables and functional indexes (DATABASE.md §7, §8).
    (
        1,
        r"CREATE TABLE providers (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    name TEXT NOT NULL UNIQUE CHECK (length(name) > 0 AND length(name) <= 100),
    display_name TEXT NOT NULL CHECK (length(display_name) > 0)
);

CREATE TABLE conversations (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    title TEXT NOT NULL DEFAULT 'Untitled Conversation'
        CHECK (length(title) > 0 AND length(title) <= 500),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'archived')),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        CHECK (updated_at >= created_at)
);

CREATE TABLE messages (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER NOT NULL
        CHECK (conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL CHECK (length(content) > 0),
    provider_id INTEGER
        CHECK (provider_id IS NULL OR provider_id > 0)
        REFERENCES providers (id) ON DELETE SET NULL,
    model_name TEXT CHECK (length(model_name) <= 200),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0)
);

CREATE TABLE prompts (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 200),
    content TEXT NOT NULL
        CHECK (length(content) > 0 AND length(content) <= 10000),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        CHECK (updated_at >= created_at)
);

CREATE TABLE attachments (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER NOT NULL
        CHECK (conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    message_id INTEGER
        CHECK (message_id IS NULL OR message_id > 0)
        REFERENCES messages (id) ON DELETE CASCADE,
    file_name TEXT NOT NULL
        CHECK (length(file_name) > 0 AND length(file_name) <= 255),
    file_path TEXT NOT NULL CHECK (length(file_path) > 0),
    file_size_bytes INTEGER CHECK (file_size_bytes >= 0),
    mime_type TEXT CHECK (length(mime_type) <= 127)
);

CREATE TABLE app_settings (
    key TEXT PRIMARY KEY CHECK (length(key) > 0 AND length(key) <= 200),
    value TEXT CHECK (length(value) <= 10000)
);

CREATE INDEX idx_messages_conversation_created
    ON messages (conversation_id, created_at);

CREATE INDEX idx_attachments_conversation
    ON attachments (conversation_id);

CREATE INDEX idx_attachments_message
    ON attachments (message_id);

CREATE INDEX idx_conversations_status_updated
    ON conversations (status, updated_at);

CREATE INDEX idx_providers_name
        ON providers (name);
",
    ),
    // v2 — FTS5 search indexes and their synchronization triggers
    // (DATABASE.md §10–§11). Update/delete synchronization deletes index rows
    // by `rowid`; the FTS5 special `'delete'` command is unsupported for these
    // regular content-storing tables.
    (
        2,
        r"CREATE VIRTUAL TABLE conversations_fts USING fts5(title);

CREATE VIRTUAL TABLE messages_fts USING fts5(content);

CREATE VIRTUAL TABLE prompts_fts USING fts5(title, content);

CREATE TRIGGER conversations_fts_insert AFTER INSERT ON conversations BEGIN
    INSERT INTO conversations_fts (rowid, title) VALUES (new.id, new.title);
END;

CREATE TRIGGER conversations_fts_update AFTER UPDATE OF title ON conversations BEGIN
    DELETE FROM conversations_fts WHERE rowid = old.id;
    INSERT INTO conversations_fts (rowid, title) VALUES (new.id, new.title);
END;

CREATE TRIGGER conversations_fts_delete AFTER DELETE ON conversations BEGIN
    DELETE FROM conversations_fts WHERE rowid = old.id;
END;

CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER messages_fts_update AFTER UPDATE OF content ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.id;
    INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.id;
END;

CREATE TRIGGER prompts_fts_insert AFTER INSERT ON prompts BEGIN
    INSERT INTO prompts_fts (rowid, title, content)
        VALUES (new.id, new.title, new.content);
END;

CREATE TRIGGER prompts_fts_update AFTER UPDATE OF title, content ON prompts BEGIN
    DELETE FROM prompts_fts WHERE rowid = old.id;
    INSERT INTO prompts_fts (rowid, title, content)
        VALUES (new.id, new.title, new.content);
END;

CREATE TRIGGER prompts_fts_delete AFTER DELETE ON prompts BEGIN
        DELETE FROM prompts_fts WHERE rowid = old.id;
END;
",
    ),
    // v3 — `updated_at` maintenance triggers (DATABASE.md §11). Messages and
    // attachments are excluded: messages are immutable and attachment linking
    // is not a semantic modification.
    (
        3,
        r"CREATE TRIGGER conversations_touch_updated_at
AFTER UPDATE OF title, status ON conversations
BEGIN
    UPDATE conversations
        SET updated_at = (unixepoch())
        WHERE id = old.id;
END;

CREATE TRIGGER prompts_touch_updated_at
AFTER UPDATE OF title, content ON prompts
BEGIN
    UPDATE prompts
        SET updated_at = (unixepoch())
        WHERE id = old.id;
END;
",
    ),
    // v4 — agent run persistence tables (DATABASE.md §7.8, §7.9; agent
    // roadmap, Task 4.2). One `agent_runs` row per opt-in-persisted agent
    // run; append-only `agent_steps` rows for each model turn, tool call,
    // and parked approval decision. `conversation_id` is NULL until the
    // Task 5.1 IPC layer wires runs to conversations; the column and its
    // CASCADE exist from this migration so the privacy doctrine holds from
    // day one (D50). Model names are never credentials (DATABASE.md §14).
    (
        4,
        r"CREATE TABLE agent_runs (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER
        CHECK (conversation_id IS NULL OR conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    model TEXT NOT NULL CHECK (length(model) > 0),
    mode TEXT NOT NULL
        CHECK (mode IN ('supervised', 'semi_autonomous', 'full_autonomous')),
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'cancelled', 'budget_exhausted', 'error')),
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    finished_at INTEGER CHECK (finished_at IS NULL OR finished_at > 0),
    total_steps INTEGER NOT NULL DEFAULT 0 CHECK (total_steps >= 0),
    final_content TEXT,
    error TEXT
);

CREATE TABLE agent_steps (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    run_id INTEGER NOT NULL
        CHECK (run_id > 0)
        REFERENCES agent_runs (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('model_turn', 'tool_call', 'approval')),
    tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) > 0),
    arguments TEXT,
    observation TEXT,
    status TEXT
        CHECK (status IS NULL OR status IN ('succeeded', 'failed', 'denied', 'cancelled')),
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    UNIQUE (run_id, seq)
);

CREATE INDEX idx_agent_steps_run_seq
    ON agent_steps (run_id, seq);

CREATE INDEX idx_agent_runs_conversation
    ON agent_runs (conversation_id);

CREATE INDEX idx_agent_runs_started
    ON agent_runs (started_at);
",
    ),
    // v5 — spend-guard columns and widened status CHECK (DATABASE.md §7.8,
    // §5; Task 4.3). SQLite cannot ALTER a CHECK, so the table is rebuilt
    // (create new → copy → drop → rename) with foreign_keys OFF pre-tx.
    (
        5,
        r"CREATE TABLE agent_runs_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER
        CHECK (conversation_id IS NULL OR conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    model TEXT NOT NULL CHECK (length(model) > 0),
    mode TEXT NOT NULL
        CHECK (mode IN ('supervised', 'semi_autonomous', 'full_autonomous')),
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'cancelled', 'budget_exhausted', 'spend_limit_exceeded', 'error')),
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    finished_at INTEGER CHECK (finished_at IS NULL OR finished_at > 0),
    total_steps INTEGER NOT NULL DEFAULT 0 CHECK (total_steps >= 0),
    final_content TEXT,
    error TEXT,
    spent_micro_usd INTEGER CHECK (spent_micro_usd IS NULL OR spent_micro_usd >= 0),
    limit_micro_usd INTEGER CHECK (limit_micro_usd IS NULL OR limit_micro_usd >= 0)
);

INSERT INTO agent_runs_new
    (id, conversation_id, model, mode, status, started_at, finished_at,
     total_steps, final_content, error)
    SELECT id, conversation_id, model, mode, status, started_at, finished_at,
           total_steps, final_content, error
    FROM agent_runs;

DROP TABLE agent_runs;
ALTER TABLE agent_runs_new RENAME TO agent_runs;

CREATE INDEX idx_agent_runs_conversation ON agent_runs (conversation_id);
CREATE INDEX idx_agent_runs_started ON agent_runs (started_at);
",
    ),
    // v6 — per-folder chat history (workspace folder picker 1.3.0). The new
    // `conversations.workspace_root` column records the canonical workspace
    // root a conversation belongs to (`NULL` for pre-picker rows; no FK, the
    // setting owns the root). Length bound mirrors the workspace guard
    // (`application/workspace.rs::WORKSPACE_ROOT_MAX_LEN`).
    (
        6,
        "ALTER TABLE conversations ADD COLUMN workspace_root TEXT \
         CHECK (workspace_root IS NULL OR length(workspace_root) <= 1024);",
    ),
    // v7 — persistent permission rules (M1-core) + agent_steps provenance.
    // `permission_rules` holds ordered, revocable rules; `agent_steps` gains
    // `rule_id` / `group_key` / `decided_by` via a table rebuild (the v5
    // precedent: SQLite cannot ADD a REFERENCES column with the needed
    // constraints through a bare ALTER, and the rebuild keeps the FK graph
    // validated). Existing step rows keep NULL provenance.
    (
        7,
        r"CREATE TABLE permission_rules (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    preset TEXT NOT NULL CHECK (preset IN ('coding', 'document', '*')),
    tool_pattern TEXT NOT NULL CHECK (length(tool_pattern) > 0 AND length(tool_pattern) <= 64),
    path_pattern TEXT CHECK (path_pattern IS NULL OR (length(path_pattern) > 0 AND length(path_pattern) <= 1024)),
    effect TEXT NOT NULL CHECK (effect IN ('allow', 'ask', 'deny')),
    priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    UNIQUE (preset, tool_pattern, path_pattern)
);

INSERT INTO permission_rules (preset, tool_pattern, path_pattern, effect, priority)
    VALUES ('coding', 'execute_command', '*', 'ask', 50);

CREATE TABLE agent_steps_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    run_id INTEGER NOT NULL
        CHECK (run_id > 0)
        REFERENCES agent_runs (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    kind TEXT NOT NULL CHECK (kind IN ('model_turn', 'tool_call', 'approval')),
    tool_name TEXT CHECK (tool_name IS NULL OR length(tool_name) > 0),
    arguments TEXT,
    observation TEXT,
    status TEXT
        CHECK (status IS NULL OR status IN ('succeeded', 'failed', 'denied', 'cancelled')),
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    rule_id INTEGER NULL REFERENCES permission_rules(id) ON DELETE SET NULL,
    group_key TEXT NULL CHECK (group_key IS NULL OR length(group_key) <= 256),
    decided_by TEXT NULL CHECK (decided_by IS NULL OR decided_by IN ('user', 'rule', 'system')),
    UNIQUE (run_id, seq)
);

INSERT INTO agent_steps_new
    (id, run_id, seq, kind, tool_name, arguments, observation, status, started_at, duration_ms)
    SELECT id, run_id, seq, kind, tool_name, arguments, observation, status, started_at, duration_ms
    FROM agent_steps;

DROP TABLE agent_steps;
ALTER TABLE agent_steps_new RENAME TO agent_steps;

CREATE INDEX idx_agent_steps_run_seq
    ON agent_steps (run_id, seq);
",
    ),
    // v8 — task manager + autonomous mode: user-defined task lists
    // (`agent_tasks`) with agent-executable steps (`agent_task_steps`). New
    // tables only (no rebuild): `agent_tasks` links the backing conversation
    // (CASCADE, D50) and the latest step's agent run (SET NULL, history
    // survives); `agent_task_steps` links its task (CASCADE) and its own step
    // run (SET NULL). `updated_at` is maintained by the repository's explicit
    // writes (no trigger: only title/status/report writes touch it).
    (
        8,
        r"CREATE TABLE agent_tasks (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 200),
    description TEXT
        CHECK (description IS NULL OR length(description) <= 4000),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
    conversation_id INTEGER
        CHECK (conversation_id IS NULL OR conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    provider TEXT
        CHECK (provider IS NULL OR (length(provider) > 0 AND length(provider) <= 100)),
    model TEXT
        CHECK (model IS NULL OR (length(model) > 0 AND length(model) <= 200)),
    max_steps INTEGER NOT NULL DEFAULT 25 CHECK (max_steps >= 1 AND max_steps <= 25),
    current_step INTEGER NOT NULL DEFAULT 0 CHECK (current_step >= 0),
    total_steps INTEGER NOT NULL DEFAULT 0 CHECK (total_steps >= 0),
    report TEXT,
    run_id INTEGER
        CHECK (run_id IS NULL OR run_id > 0)
        REFERENCES agent_runs (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        CHECK (updated_at >= created_at)
);

CREATE TABLE agent_task_steps (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    task_id INTEGER NOT NULL
        CHECK (task_id > 0)
        REFERENCES agent_tasks (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 500),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'failed', 'skipped', 'cancelled')),
    result TEXT,
    run_id INTEGER
        CHECK (run_id IS NULL OR run_id > 0)
        REFERENCES agent_runs (id) ON DELETE SET NULL,
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    finished_at INTEGER CHECK (finished_at IS NULL OR finished_at > 0),
    UNIQUE (task_id, seq)
);

CREATE INDEX idx_agent_tasks_status_updated
    ON agent_tasks (status, updated_at);

CREATE INDEX idx_agent_task_steps_task_seq
    ON agent_task_steps (task_id, seq);
",
    ),
    // v9 — local-only usage ledger (privacy center). Counts only: the fixed
    // `kind` vocabulary plus integer day-bucket / counter columns. There is
    // deliberately NO text content column — titles, prompts, message bodies,
    // URLs, and error text can never be recorded here (enforced by the
    // schema itself, not by caller discipline). Rows older than 90 days are
    // pruned by the recording path. Nothing on this path ever leaves the
    // machine: the ledger is read by `privacy_status` / `privacy_export`
    // and cleared by the user-confirmed `privacy_wipe` only.
    (
        9,
        r"CREATE TABLE usage_ledger (
    kind TEXT NOT NULL
        CHECK (kind IN ('agent_run', 'message', 'github_read', 'update_check')),
    day INTEGER NOT NULL CHECK (day > 0),
    count INTEGER NOT NULL CHECK (count >= 0),
    PRIMARY KEY (kind, day)
);

CREATE INDEX idx_usage_ledger_day
    ON usage_ledger (day);
",
    ),
    // v10 — technical-debt backlog (debt backlog): one row per tracked debt
    // item, either manually added (`source='manual'`) or imported from the
    // read-only repo-audit scanners (`source='audit'`). `status` tracks the
    // triage lifecycle (`open` → `accepted` → `fixed`, or `wontfix`);
    // `severity` reuses the audit `info` / `warning` vocabulary.
    // `audit_key` is the import identity (`kind<US>path<US>line`, NULL for
    // manual rows): UNIQUE so re-running the import skips rows it already
    // created (`INSERT OR IGNORE`), while NULL manual rows never collide
    // (SQLite treats NULL UNIQUE members as distinct). `updated_at` is
    // refreshed explicitly on every status write (no trigger: only the
    // status path touches it), keeping the `updated_at >= created_at`
    // monotonic discipline of the sibling tables.
    (
        10,
        r"CREATE TABLE debt_items (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 200),
    source TEXT NOT NULL CHECK (source IN ('audit', 'manual')),
    severity TEXT NOT NULL DEFAULT 'info'
        CHECK (severity IN ('info', 'warning')),
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'accepted', 'fixed', 'wontfix')),
    location TEXT
        CHECK (location IS NULL OR (length(location) > 0 AND length(location) <= 1024)),
    note TEXT
        CHECK (note IS NULL OR length(note) <= 4000),
    audit_key TEXT UNIQUE
        CHECK (audit_key IS NULL OR length(audit_key) <= 2048),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        CHECK (updated_at >= created_at)
);

CREATE INDEX idx_debt_items_status_updated
    ON debt_items (status, updated_at);
",
    ),
    // v11 — kanban edit locks (P2 kanban+locks). At most one lock row per
    // task: `task_id` is the PK (CASCADE so task delete drops its lock),
    // `holder` is a short surface label, `token` is the opaque proof the
    // mutating command must present, and `expires_at` is the mandatory
    // deadline (`CHECK (expires_at > acquired_at)` — a lock can never be
    // eternal; an expired row is stealable by the next acquirer).
    (
        11,
        r"CREATE TABLE task_locks (
    task_id INTEGER PRIMARY KEY CHECK (task_id > 0)
        REFERENCES agent_tasks (id) ON DELETE CASCADE,
    holder TEXT NOT NULL CHECK (length(holder) > 0 AND length(holder) <= 64),
    token TEXT NOT NULL UNIQUE CHECK (length(token) > 0 AND length(token) <= 128),
    acquired_at INTEGER NOT NULL CHECK (acquired_at > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at > acquired_at)
);

CREATE INDEX idx_task_locks_expires
    ON task_locks (expires_at);
",
    ),
    // v12 — monotonic `updated_at` touch triggers (NEX-DB-001/003). Replaces
    // the v3 triggers, which stamped `updated_at = unixepoch()`: any row with
    // a future `created_at` (within-skew import, backward clock movement)
    // then failed its next title/status/content update against the
    // `updated_at >= created_at` CHECK. The new bodies stamp
    // `max(unixepoch(), created_at)` so the write can never go below
    // `created_at`. Drop + recreate (SQLite has no CREATE OR REPLACE
    // TRIGGER); no row data is touched.
    (
        12,
        r"DROP TRIGGER IF EXISTS conversations_touch_updated_at;

CREATE TRIGGER conversations_touch_updated_at
AFTER UPDATE OF title, status ON conversations
BEGIN
    UPDATE conversations
        SET updated_at = max((unixepoch()), created_at)
        WHERE id = old.id;
END;

DROP TRIGGER IF EXISTS prompts_touch_updated_at;

CREATE TRIGGER prompts_touch_updated_at
AFTER UPDATE OF title, content ON prompts
BEGIN
    UPDATE prompts
        SET updated_at = max((unixepoch()), created_at)
        WHERE id = old.id;
END;
",
    ),
    // v13 — cross-column invariants (NEX-DB-002/004/006). Four table rebuilds
    // (the v5/v7 precedent: create new → copy → drop → rename, FKs toggled
    // off outside the transaction by `migrate`):
    // - `messages` gains `UNIQUE (conversation_id, id)` so the attachment
    //   link can reference the (conversation, message) pair. Rows are
    //   identical; the messages FTS triggers and the conversation index are
    //   recreated (dropping the table drops its triggers/indexes; the FTS5
    //   content tables are untouched, so no reindex is needed).
    // - `attachments` gains a composite
    //   `FOREIGN KEY (conversation_id, message_id) REFERENCES
    //   messages (conversation_id, id) ON DELETE CASCADE` alongside the
    //   existing single-column FKs (the single-column conversation FK still
    //   guards draft rows, whose `message_id IS NULL` skips the composite
    //   FK by SQLite NULL semantics). Pre-existing cross-conversation rows
    //   (legal before this migration) are repaired to the draft state
    //   (`message_id = NULL`): the file row survives under its conversation
    //   instead of being destroyed or bricking the upgrade.
    // - `agent_tasks` gains `CHECK (current_step <= total_steps)`.
    //   Pre-existing over-advanced rows are clamped to `total_steps`.
    // - `agent_runs` gains `CHECK (status = 'running' OR finished_at IS NOT
    //   NULL)` (a terminal status requires a finish time) and
    //   `CHECK (finished_at IS NULL OR finished_at >= started_at)`.
    //   Pre-existing terminal rows with `finished_at IS NULL` are stamped
    //   with `started_at` (a zero-duration run, the honest minimal repair),
    //   and any `finished_at < started_at` is clamped up to `started_at`.
    //   `total_steps` is normalized to the child-row count, matching the
    //   `finalize_run` recompute discipline (D12: the counter counts the
    //   recorded steps).
    (
        13,
        r"CREATE TABLE messages_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER NOT NULL
        CHECK (conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL CHECK (length(content) > 0),
    provider_id INTEGER
        CHECK (provider_id IS NULL OR provider_id > 0)
        REFERENCES providers (id) ON DELETE SET NULL,
    model_name TEXT CHECK (length(model_name) <= 200),
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    UNIQUE (conversation_id, id)
);

INSERT INTO messages_new
    (id, conversation_id, role, content, provider_id, model_name, created_at)
    SELECT id, conversation_id, role, content, provider_id, model_name, created_at
    FROM messages;

DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;

CREATE INDEX idx_messages_conversation_created
    ON messages (conversation_id, created_at);

CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER messages_fts_update AFTER UPDATE OF content ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.id;
    INSERT INTO messages_fts (rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    DELETE FROM messages_fts WHERE rowid = old.id;
END;

CREATE TABLE attachments_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER NOT NULL
        CHECK (conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    message_id INTEGER
        CHECK (message_id IS NULL OR message_id > 0)
        REFERENCES messages (id) ON DELETE CASCADE,
    file_name TEXT NOT NULL
        CHECK (length(file_name) > 0 AND length(file_name) <= 255),
    file_path TEXT NOT NULL CHECK (length(file_path) > 0),
    file_size_bytes INTEGER CHECK (file_size_bytes >= 0),
    mime_type TEXT CHECK (length(mime_type) <= 127),
    FOREIGN KEY (conversation_id, message_id)
        REFERENCES messages (conversation_id, id) ON DELETE CASCADE
);

INSERT INTO attachments_new
    (id, conversation_id, message_id, file_name, file_path, file_size_bytes, mime_type)
    SELECT a.id, a.conversation_id,
           CASE WHEN m.id IS NULL THEN NULL
                WHEN m.conversation_id != a.conversation_id THEN NULL
                ELSE a.message_id END,
           a.file_name, a.file_path, a.file_size_bytes, a.mime_type
    FROM attachments a LEFT JOIN messages m ON m.id = a.message_id;

DROP TABLE attachments;
ALTER TABLE attachments_new RENAME TO attachments;

CREATE INDEX idx_attachments_conversation
    ON attachments (conversation_id);

CREATE INDEX idx_attachments_message
    ON attachments (message_id);

CREATE INDEX idx_attachments_conversation_message
    ON attachments (conversation_id, message_id);

CREATE TABLE agent_tasks_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    title TEXT NOT NULL CHECK (length(title) > 0 AND length(title) <= 200),
    description TEXT
        CHECK (description IS NULL OR length(description) <= 4000),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
    conversation_id INTEGER
        CHECK (conversation_id IS NULL OR conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    provider TEXT
        CHECK (provider IS NULL OR (length(provider) > 0 AND length(provider) <= 100)),
    model TEXT
        CHECK (model IS NULL OR (length(model) > 0 AND length(model) <= 200)),
    max_steps INTEGER NOT NULL DEFAULT 25 CHECK (max_steps >= 1 AND max_steps <= 25),
    current_step INTEGER NOT NULL DEFAULT 0 CHECK (current_step >= 0),
    total_steps INTEGER NOT NULL DEFAULT 0 CHECK (total_steps >= 0),
    report TEXT,
    run_id INTEGER
        CHECK (run_id IS NULL OR run_id > 0)
        REFERENCES agent_runs (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        CHECK (updated_at >= created_at),
    CHECK (current_step <= total_steps)
);

INSERT INTO agent_tasks_new
    (id, title, description, status, conversation_id, provider, model,
     max_steps, current_step, total_steps, report, run_id, created_at, updated_at)
    SELECT id, title, description, status, conversation_id, provider, model,
           max_steps, min(current_step, total_steps), total_steps, report, run_id,
           created_at, updated_at
    FROM agent_tasks;

DROP TABLE agent_tasks;
ALTER TABLE agent_tasks_new RENAME TO agent_tasks;

CREATE INDEX idx_agent_tasks_status_updated
    ON agent_tasks (status, updated_at);

CREATE TABLE agent_runs_new (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    conversation_id INTEGER
        CHECK (conversation_id IS NULL OR conversation_id > 0)
        REFERENCES conversations (id) ON DELETE CASCADE,
    model TEXT NOT NULL CHECK (length(model) > 0),
    mode TEXT NOT NULL
        CHECK (mode IN ('supervised', 'semi_autonomous', 'full_autonomous')),
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'cancelled', 'budget_exhausted', 'spend_limit_exceeded', 'error')),
    started_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (started_at > 0),
    finished_at INTEGER CHECK (finished_at IS NULL OR finished_at > 0),
    total_steps INTEGER NOT NULL DEFAULT 0 CHECK (total_steps >= 0),
    final_content TEXT,
    error TEXT,
    spent_micro_usd INTEGER CHECK (spent_micro_usd IS NULL OR spent_micro_usd >= 0),
    limit_micro_usd INTEGER CHECK (limit_micro_usd IS NULL OR limit_micro_usd >= 0),
    CHECK (status = 'running' OR finished_at IS NOT NULL),
    CHECK (finished_at IS NULL OR finished_at >= started_at)
);

INSERT INTO agent_runs_new
    (id, conversation_id, model, mode, status, started_at, finished_at,
     total_steps, final_content, error, spent_micro_usd, limit_micro_usd)
    SELECT id, conversation_id, model, mode, status, started_at,
           CASE WHEN finished_at IS NULL AND status != 'running' THEN started_at
                WHEN finished_at IS NOT NULL AND finished_at < started_at THEN started_at
                ELSE finished_at END,
           (SELECT COUNT(*) FROM agent_steps s WHERE s.run_id = agent_runs.id),
           final_content, error, spent_micro_usd, limit_micro_usd
    FROM agent_runs;

DROP TABLE agent_runs;
ALTER TABLE agent_runs_new RENAME TO agent_runs;

CREATE INDEX idx_agent_runs_conversation ON agent_runs (conversation_id);
CREATE INDEX idx_agent_runs_started ON agent_runs (started_at);
",
    ),
    // v14 — per-turn token usage on `agent_steps` (NEX-AGENT-005). Two
    // NULL-able integer columns carrying the provider-reported turn usage
    // (`response.usage` in the runner; `NULL` when the provider omitted it).
    // Plain ALTERs: no FK, UNIQUE, or PK is involved, so no rebuild and no
    // FK toggle is needed. The CHECKs admit NULL (pre-existing rows and
    // usage-less turns) and reject negatives; every write path clamps
    // through `u64 -> i64` saturating at `i64::MAX`, far above real usage.
    (
        14,
        r"ALTER TABLE agent_steps ADD COLUMN input_tokens INTEGER
    CHECK (input_tokens IS NULL OR input_tokens >= 0);
ALTER TABLE agent_steps ADD COLUMN output_tokens INTEGER
    CHECK (output_tokens IS NULL OR output_tokens >= 0);
",
    ),
    // v15 — explicit interruption provenance; retain every history row and
    // the existing status CHECK. Legacy errors are deliberately not backfilled.
    (
        15,
        r"ALTER TABLE agent_runs ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0
    CHECK (interrupted IN (0, 1));
",
    ),
    // M03.a: triggers share the initiating statement's atomic commit/rollback.
    // Existing rows are never scanned/backfilled. Null-conversation runs stay legacy.
    (
        16,
        r"
CREATE TABLE durable_run_events (
 event_id INTEGER PRIMARY KEY AUTOINCREMENT,
 run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
 source_key TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL CHECK(kind IN ('run_started','step_recorded','run_finished','run_interrupted')),
 step_id INTEGER REFERENCES agent_steps(id) ON DELETE CASCADE,
 schema_version INTEGER NOT NULL CHECK(schema_version = 1),
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 CHECK((kind = 'step_recorded' AND step_id IS NOT NULL) OR (kind <> 'step_recorded' AND step_id IS NULL))
);
CREATE INDEX idx_durable_run_events_run ON durable_run_events(run_id,event_id);
CREATE UNIQUE INDEX idx_durable_run_start ON durable_run_events(run_id) WHERE kind='run_started';
CREATE UNIQUE INDEX idx_durable_run_terminal ON durable_run_events(run_id) WHERE kind IN ('run_finished','run_interrupted');
CREATE TRIGGER durable_event_immutable BEFORE UPDATE ON durable_run_events BEGIN
 SELECT RAISE(ABORT,'journal event immutable');
END;
-- Rule deletion clears only its optional provenance link; recorded data stays immutable.
CREATE TRIGGER journal_step_immutable BEFORE UPDATE ON agent_steps
 WHEN EXISTS(SELECT 1 FROM durable_run_events WHERE step_id=OLD.id)
 AND NOT (OLD.rule_id IS NOT NULL AND NEW.rule_id IS NULL
 AND NEW.id IS OLD.id AND NEW.run_id IS OLD.run_id AND NEW.seq IS OLD.seq
 AND NEW.kind IS OLD.kind AND NEW.tool_name IS OLD.tool_name
 AND NEW.arguments IS OLD.arguments AND NEW.observation IS OLD.observation
 AND NEW.status IS OLD.status AND NEW.started_at IS OLD.started_at
 AND NEW.duration_ms IS OLD.duration_ms AND NEW.group_key IS OLD.group_key
 AND NEW.decided_by IS OLD.decided_by AND NEW.input_tokens IS OLD.input_tokens
 AND NEW.output_tokens IS OLD.output_tokens) BEGIN
 SELECT RAISE(ABORT,'journal step immutable');
END;
CREATE TRIGGER durable_event_ownership BEFORE INSERT ON durable_run_events BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND conversation_id IS NOT NULL)
 OR (NEW.step_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND run_id=NEW.run_id))
 THEN RAISE(ABORT,'invalid journal ownership') END;
END;
CREATE TRIGGER journal_run_start AFTER INSERT ON agent_runs WHEN NEW.conversation_id IS NOT NULL BEGIN
 INSERT INTO durable_run_events(run_id,source_key,kind,schema_version)
 VALUES(NEW.id,'run:'||NEW.id||':start','run_started',1);
END;
CREATE TRIGGER journal_step AFTER INSERT ON agent_steps
 WHEN EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=NEW.run_id AND kind='run_started') BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND status='running')
 THEN RAISE(ABORT,'journal run already terminal') END;
 INSERT INTO durable_run_events(run_id,source_key,kind,step_id,schema_version)
 VALUES(NEW.run_id,'run:'||NEW.run_id||':step:'||NEW.seq,'step_recorded',NEW.id,1);
END;
CREATE TRIGGER journal_terminal AFTER UPDATE ON agent_runs
 WHEN OLD.status='running' AND NEW.status<>'running'
 AND EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=NEW.id AND kind='run_started') BEGIN
 INSERT INTO durable_run_events(run_id,source_key,kind,schema_version)
 VALUES(NEW.id,'run:'||NEW.id||':terminal',CASE WHEN NEW.interrupted=1 THEN 'run_interrupted' ELSE 'run_finished' END,1);
END;
CREATE TRIGGER journal_terminal_immutable BEFORE UPDATE ON agent_runs
 WHEN OLD.status<>'running' AND EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=OLD.id AND kind='run_started')
 AND (NEW.status IS NOT OLD.status OR NEW.finished_at IS NOT OLD.finished_at
 OR NEW.total_steps IS NOT OLD.total_steps OR NEW.final_content IS NOT OLD.final_content
 OR NEW.error IS NOT OLD.error OR NEW.spent_micro_usd IS NOT OLD.spent_micro_usd
 OR NEW.limit_micro_usd IS NOT OLD.limit_micro_usd OR NEW.interrupted IS NOT OLD.interrupted
 OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.model IS NOT OLD.model
 OR NEW.mode IS NOT OLD.mode OR NEW.started_at IS NOT OLD.started_at) BEGIN
 SELECT RAISE(ABORT,'journal terminal conflict');
END;
",
    ),
    (
        17,
        "CREATE TABLE file_checkpoints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    step_id INTEGER NULL REFERENCES agent_steps(id) ON DELETE SET NULL,
    turn_index INTEGER NOT NULL CHECK (turn_index >= 0),
    workspace_root TEXT NOT NULL CHECK (length(workspace_root) > 0),
    relative_path TEXT NOT NULL CHECK (length(relative_path) > 0),
    tool_name TEXT NOT NULL CHECK (tool_name IN ('write_file', 'edit_file')),
    pre_existed INTEGER NOT NULL CHECK (pre_existed IN (0, 1)),
    pre_blob_sha256 TEXT NULL CHECK (
        (pre_existed = 0 AND pre_blob_sha256 IS NULL)
        OR (
            pre_existed = 1
            AND pre_blob_sha256 IS NOT NULL
            AND length(pre_blob_sha256) = 64
            AND pre_blob_sha256 NOT GLOB '*[^0-9a-f]*'
        )
    ),
    pre_size_bytes INTEGER NULL CHECK (pre_size_bytes IS NULL OR pre_size_bytes >= 0),
    post_blob_sha256 TEXT NULL CHECK (
        post_blob_sha256 IS NULL
        OR (
            length(post_blob_sha256) = 64
            AND post_blob_sha256 NOT GLOB '*[^0-9a-f]*'
        )
    ),
    post_size_bytes INTEGER NULL CHECK (post_size_bytes IS NULL OR post_size_bytes >= 0),
    reverted_at INTEGER NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_file_checkpoints_run_turn ON file_checkpoints(run_id, turn_index, id);
CREATE INDEX idx_file_checkpoints_conv ON file_checkpoints(conversation_id, created_at);
CREATE INDEX idx_file_checkpoints_blob ON file_checkpoints(pre_blob_sha256);",
    ),
    (
        18,
        "CREATE TABLE run_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    call_id TEXT NOT NULL CHECK (length(trim(call_id)) > 0),
    question TEXT NOT NULL CHECK (length(trim(question)) > 0),
    options_json TEXT NOT NULL DEFAULT '[]',
    multi_select INTEGER NOT NULL DEFAULT 0 CHECK (multi_select IN (0, 1)),
    allow_free_text INTEGER NOT NULL DEFAULT 1 CHECK (allow_free_text IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'cancelled')),
    selected_options_json TEXT NULL,
    free_text TEXT NULL,
    created_at INTEGER NOT NULL,
    answered_at INTEGER NULL,
    UNIQUE(run_id, call_id)
);
CREATE INDEX idx_run_questions_run_status ON run_questions(run_id, status, id);
CREATE INDEX idx_run_questions_conv_status ON run_questions(conversation_id, status, id);

CREATE TABLE work_queue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    content TEXT NOT NULL CHECK (length(trim(content)) > 0),
    provider TEXT NOT NULL CHECK (length(trim(provider)) > 0),
    model TEXT NOT NULL CHECK (length(trim(model)) > 0),
    effort TEXT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'cancelled')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_work_queue_conv_status_pos ON work_queue_items(conversation_id, status, position, id);",
    ),
    (
        19,
        "CREATE TABLE run_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL UNIQUE REFERENCES agent_runs(id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    plan_content TEXT NULL,
    decision_status TEXT NOT NULL DEFAULT 'none' CHECK (decision_status IN ('none', 'pending', 'accepted', 'rejected', 'custom_reply')),
    decision_reply TEXT NULL,
    implemented_run_id INTEGER NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER NULL
);
CREATE INDEX idx_run_plans_conv_status ON run_plans(conversation_id, decision_status, id);

CREATE TABLE run_continuations (
    run_id INTEGER PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
    parent_run_id INTEGER NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_run_continuations_parent ON run_continuations(parent_run_id);",
    ),
    // v20 (M16): durable `context_compacted` journal events (run-scoped or
    // conversation-scoped) + persisted structured compaction checkpoints.
    (
        20,
        r"
DROP TRIGGER IF EXISTS journal_run_start;
DROP TRIGGER IF EXISTS journal_step;
DROP TRIGGER IF EXISTS journal_step_immutable;
DROP TRIGGER IF EXISTS journal_terminal;
DROP TRIGGER IF EXISTS journal_terminal_immutable;
CREATE TABLE durable_run_events_new (
 event_id INTEGER PRIMARY KEY AUTOINCREMENT,
 run_id INTEGER NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
 conversation_id INTEGER NULL REFERENCES conversations(id) ON DELETE CASCADE,
 source_key TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL CHECK(kind IN ('run_started','step_recorded','run_finished','run_interrupted','context_compacted')),
 step_id INTEGER REFERENCES agent_steps(id) ON DELETE CASCADE,
 schema_version INTEGER NOT NULL CHECK(schema_version = 1),
 created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 payload TEXT NULL,
 CHECK(
  (kind = 'step_recorded' AND step_id IS NOT NULL AND run_id IS NOT NULL)
  OR (kind IN ('run_started','run_finished','run_interrupted') AND step_id IS NULL AND run_id IS NOT NULL)
  OR (kind = 'context_compacted' AND step_id IS NULL AND (run_id IS NOT NULL OR conversation_id IS NOT NULL))
 )
);
INSERT INTO durable_run_events_new(event_id,run_id,conversation_id,source_key,kind,step_id,schema_version,created_at,payload)
SELECT e.event_id,e.run_id,r.conversation_id,e.source_key,e.kind,e.step_id,e.schema_version,e.created_at,NULL
FROM durable_run_events e LEFT JOIN agent_runs r ON r.id=e.run_id;
DROP TABLE durable_run_events;
ALTER TABLE durable_run_events_new RENAME TO durable_run_events;
CREATE INDEX idx_durable_run_events_run ON durable_run_events(run_id,event_id);
CREATE INDEX idx_durable_run_events_conv ON durable_run_events(conversation_id,event_id);
CREATE UNIQUE INDEX idx_durable_run_start ON durable_run_events(run_id) WHERE kind='run_started';
CREATE UNIQUE INDEX idx_durable_run_terminal ON durable_run_events(run_id) WHERE kind IN ('run_finished','run_interrupted');
CREATE TRIGGER durable_event_immutable BEFORE UPDATE ON durable_run_events BEGIN
 SELECT RAISE(ABORT,'journal event immutable');
END;
CREATE TRIGGER durable_event_ownership BEFORE INSERT ON durable_run_events BEGIN
 SELECT CASE
  WHEN NEW.run_id IS NOT NULL AND (
   NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND conversation_id IS NOT NULL)
   OR (NEW.conversation_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND conversation_id=NEW.conversation_id))
  ) THEN RAISE(ABORT,'invalid journal ownership')
  WHEN NEW.run_id IS NULL AND (NEW.conversation_id IS NULL OR NOT EXISTS(SELECT 1 FROM conversations WHERE id=NEW.conversation_id))
   THEN RAISE(ABORT,'invalid journal ownership')
  WHEN NEW.step_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM agent_steps WHERE id=NEW.step_id AND run_id=NEW.run_id)
   THEN RAISE(ABORT,'invalid journal ownership')
 END;
END;
CREATE TRIGGER journal_step_immutable BEFORE UPDATE ON agent_steps
 WHEN EXISTS(SELECT 1 FROM durable_run_events WHERE step_id=OLD.id)
 AND NOT (OLD.rule_id IS NOT NULL AND NEW.rule_id IS NULL
 AND NEW.id IS OLD.id AND NEW.run_id IS OLD.run_id AND NEW.seq IS OLD.seq
 AND NEW.kind IS OLD.kind AND NEW.tool_name IS OLD.tool_name
 AND NEW.arguments IS OLD.arguments AND NEW.observation IS OLD.observation
 AND NEW.status IS OLD.status AND NEW.started_at IS OLD.started_at
 AND NEW.duration_ms IS OLD.duration_ms AND NEW.group_key IS OLD.group_key
 AND NEW.decided_by IS OLD.decided_by AND NEW.input_tokens IS OLD.input_tokens
 AND NEW.output_tokens IS OLD.output_tokens) BEGIN
 SELECT RAISE(ABORT,'journal step immutable');
END;
CREATE TRIGGER journal_run_start AFTER INSERT ON agent_runs WHEN NEW.conversation_id IS NOT NULL BEGIN
 INSERT INTO durable_run_events(run_id,conversation_id,source_key,kind,schema_version)
 VALUES(NEW.id,NEW.conversation_id,'run:'||NEW.id||':start','run_started',1);
END;
CREATE TRIGGER journal_step AFTER INSERT ON agent_steps
 WHEN EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=NEW.run_id AND kind='run_started') BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND status='running')
 THEN RAISE(ABORT,'journal run already terminal') END;
 INSERT INTO durable_run_events(run_id,conversation_id,source_key,kind,step_id,schema_version)
 VALUES(NEW.run_id,(SELECT conversation_id FROM agent_runs WHERE id=NEW.run_id),'run:'||NEW.run_id||':step:'||NEW.seq,'step_recorded',NEW.id,1);
END;
CREATE TRIGGER journal_terminal AFTER UPDATE ON agent_runs
 WHEN OLD.status='running' AND NEW.status<>'running'
 AND EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=NEW.id AND kind='run_started') BEGIN
 INSERT INTO durable_run_events(run_id,conversation_id,source_key,kind,schema_version)
 VALUES(NEW.id,NEW.conversation_id,'run:'||NEW.id||':terminal',CASE WHEN NEW.interrupted=1 THEN 'run_interrupted' ELSE 'run_finished' END,1);
END;
CREATE TRIGGER journal_terminal_immutable BEFORE UPDATE ON agent_runs
 WHEN OLD.status<>'running' AND EXISTS(SELECT 1 FROM durable_run_events WHERE run_id=OLD.id AND kind='run_started')
 AND (NEW.status IS NOT OLD.status OR NEW.finished_at IS NOT OLD.finished_at
 OR NEW.total_steps IS NOT OLD.total_steps OR NEW.final_content IS NOT OLD.final_content
 OR NEW.error IS NOT OLD.error OR NEW.spent_micro_usd IS NOT OLD.spent_micro_usd
 OR NEW.limit_micro_usd IS NOT OLD.limit_micro_usd OR NEW.interrupted IS NOT OLD.interrupted
 OR NEW.conversation_id IS NOT OLD.conversation_id OR NEW.model IS NOT OLD.model
 OR NEW.mode IS NOT OLD.mode OR NEW.started_at IS NOT OLD.started_at) BEGIN
 SELECT RAISE(ABORT,'journal terminal conflict');
END;

CREATE TABLE conversation_compactions (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
 run_id INTEGER NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
 reason TEXT NOT NULL CHECK(reason IN ('threshold','overflow','manual')),
 after_message_id INTEGER NOT NULL DEFAULT 0,
 goal TEXT NOT NULL DEFAULT '',
 active_plan TEXT NOT NULL DEFAULT '',
 key_decisions TEXT NOT NULL DEFAULT '',
 touched_files TEXT NOT NULL DEFAULT '[]',
 summary TEXT NOT NULL,
 before_tokens INTEGER NOT NULL DEFAULT 0,
 after_tokens INTEGER NOT NULL DEFAULT 0,
 summarized_messages INTEGER NOT NULL DEFAULT 0,
 retained_messages INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_conversation_compactions_conv ON conversation_compactions(conversation_id,id DESC);
",
    ),
    // v21 (Stage 14 PR 10, #49): durable manual-rename guard so background
    // auto-title generation never overwrites a user-edited title, even if the
    // user manually renames a conversation to a default-looking title.
    (
        21,
        "ALTER TABLE conversations ADD COLUMN title_edited_by_user INTEGER NOT NULL DEFAULT 0;",
    ),
    // v22 (Stage 15 PR 8, #63): bounded Inspector display history.
    (
        22,
        "ALTER TABLE agent_runs ADD COLUMN subagent_snapshots TEXT \
         CHECK (subagent_snapshots IS NULL OR length(CAST(subagent_snapshots AS BLOB)) <= 65536);",
    ),
    // v23 (Stage 16 D06): only new, witnessed admissions have exact links.
    (
        23,
        r"ALTER TABLE agent_runs ADD COLUMN accepted_user_message_id INTEGER
            REFERENCES messages(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX idx_agent_runs_accepted_user_message
    ON agent_runs(accepted_user_message_id) WHERE accepted_user_message_id IS NOT NULL;

CREATE TRIGGER agent_run_accepted_user_message_insert BEFORE INSERT ON agent_runs
WHEN NEW.accepted_user_message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM messages WHERE id = NEW.accepted_user_message_id
        AND conversation_id = NEW.conversation_id AND role = 'user'
)
BEGIN
    SELECT RAISE(ABORT, 'invalid accepted user message');
END;

CREATE TRIGGER agent_run_accepted_user_message_update
BEFORE UPDATE OF accepted_user_message_id, conversation_id ON agent_runs
WHEN NEW.accepted_user_message_id IS NOT NULL AND (
    NEW.accepted_user_message_id IS NOT OLD.accepted_user_message_id
    OR NEW.conversation_id IS NOT OLD.conversation_id
)
BEGIN
    SELECT RAISE(ABORT, 'accepted user message identity is immutable');
END;

CREATE TRIGGER accepted_user_message_scope_update
BEFORE UPDATE OF conversation_id, role ON messages
WHEN (NEW.conversation_id IS NOT OLD.conversation_id OR NEW.role IS NOT OLD.role)
    AND EXISTS (SELECT 1 FROM agent_runs WHERE accepted_user_message_id = OLD.id)
BEGIN
    SELECT RAISE(ABORT, 'accepted user message scope is immutable');
END;",
    ),
];

/// Open the `SQLite` database at `path`, apply connection pragmas, and run any
/// pending migrations.
///
/// WAL mode, foreign-key enforcement, and a busy timeout are configured on the
/// returned connection (DATABASE.md §3).
///
/// # Errors
///
/// Returns [`DatabaseError::Sqlite`] when the file cannot be opened or a
/// migration fails, [`DatabaseError::SchemaTooNew`] on a forward-version
/// mismatch, [`DatabaseError::SchemaGap`] when a bookkeeping version is
/// missing, [`DatabaseError::Busy`] when another process holds the migration
/// leadership lock past the 5s budget, and [`DatabaseError::Io`] when the
/// leadership lock file cannot be used.
pub fn open(path: impl AsRef<Path>) -> Result<Connection, DatabaseError> {
    let path = path.as_ref();
    let mut conn = Connection::open(path)?;
    configure(&conn)?;
    // Cross-process migration leadership: one process may migrate at a time.
    // A second process waits up to BUSY_TIMEOUT_MS and then becomes a reader
    // (it re-reads the version inside `migrate`); past the budget it fails
    // honestly with `Busy`. The lock is a sibling file so SQLite's own
    // journal/locking behaviour is untouched.
    let _leadership = MigrationLock::acquire(path)?;
    migrate(&mut conn)?;
    Ok(conn)
}

/// Apply the connection-level pragmas required by DATABASE.md §3.
///
/// # Errors
///
/// Returns [`DatabaseError::Sqlite`] when a pragma cannot be applied.
pub fn configure(conn: &Connection) -> Result<(), DatabaseError> {
    configure_with_busy_timeout(conn, BUSY_TIMEOUT_MS)
}

/// Apply the production pragmas with an explicit busy budget.
///
/// Exposed so tests can prove the busy-honesty path without sleeping for the
/// full five-second production budget. Callers normally use [`configure`].
///
/// # Errors
///
/// Returns [`DatabaseError::Sqlite`] when a pragma cannot be applied.
pub fn configure_with_busy_timeout(
    conn: &Connection,
    busy_timeout_ms: u64,
) -> Result<(), DatabaseError> {
    conn.execute_batch(&format!(
        "PRAGMA journal_mode=WAL;\
         PRAGMA foreign_keys=ON;\
         PRAGMA busy_timeout={busy_timeout_ms};"
    ))?;
    Ok(())
}

/// Migration-leadership lock file beside the database (never inside it).
fn migration_lock_path(db_path: &Path) -> PathBuf {
    let name = db_path.file_name().map_or_else(
        || "nexora.db".to_string(),
        |n| n.to_string_lossy().into_owned(),
    );
    db_path.with_file_name(format!("{name}.migrate.lock"))
}

/// Cross-process migration leadership held for the duration of `migrate`.
struct MigrationLock {
    file: File,
}

impl MigrationLock {
    /// Wait up to [`BUSY_TIMEOUT_MS`] for exclusive leadership.
    fn acquire(db_path: &Path) -> Result<Self, DatabaseError> {
        let path = migration_lock_path(db_path);
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(path)
            .map_err(DatabaseError::Io)?;
        let deadline = Instant::now() + Duration::from_millis(BUSY_TIMEOUT_MS);
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Self { file }),
                Err(std::fs::TryLockError::WouldBlock) => {
                    if Instant::now() >= deadline {
                        return Err(DatabaseError::Busy);
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(std::fs::TryLockError::Error(err)) => return Err(DatabaseError::Io(err)),
            }
        }
    }
}

impl Drop for MigrationLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Create the `schema_version` bookkeeping table (DATABASE.md §7.7) and apply
/// any pending migrations.
///
/// # Errors
///
/// Returns [`DatabaseError::SchemaTooNew`] when the file is newer than this
/// build, [`DatabaseError::SchemaGap`] when the applied set is not the
/// contiguous `1..=MAX`, and [`DatabaseError::Sqlite`] when a migration fails
/// (its transaction rolls back as a unit).
pub fn migrate(conn: &mut Connection) -> Result<(), DatabaseError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_version (\
             version INTEGER PRIMARY KEY CHECK (version > 0),\
             applied_at INTEGER NOT NULL CHECK (applied_at > 0)\
         );",
    )?;

    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_version",
        [],
        |row| row.get::<_, i64>(0),
    )?;

    let target = target_version();
    if current > target {
        return Err(DatabaseError::SchemaTooNew {
            db_version: current,
            app_version: target,
        });
    }

    // NEX-DB-007: the runner applies every known version above `MAX(version)`,
    // so a gap at or below it (a skipped or removed bookkeeping row) would
    // otherwise mis-migrate silently — later migrations would apply on top of
    // a schema that never received the missing one, with no recovery path.
    // Detect the gap explicitly and fail loud/early with a typed error before
    // anything is applied. The applied set must be exactly `1..=current`.
    let applied: Vec<i64> = conn
        .prepare("SELECT version FROM schema_version ORDER BY version")?
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<std::result::Result<Vec<i64>, _>>()?;
    for (index, version) in applied.iter().enumerate() {
        let expected = i64::try_from(index).unwrap_or(i64::MAX) + 1;
        if *version != expected {
            return Err(DatabaseError::SchemaGap { missing: expected });
        }
    }

    for &(version, sql) in MIGRATIONS {
        if version <= current {
            continue;
        }
        if version == 5 || version == 7 || version == 13 || version == 20 {
            // v5 rebuilds agent_runs, a parent of agent_steps; v7 rebuilds
            // agent_steps itself (adding provenance columns with a new FK to
            // permission_rules); v13 rebuilds messages (parent of the
            // attachment FKs), attachments, agent_tasks (parent of
            // agent_task_steps and task_locks), and agent_runs (parent of
            // agent_steps and the task run links); v20 rebuilds
            // durable_run_events (adding context_compacted support). SQLite cannot hold the FK
            // graph while dropping/recreating, and PRAGMA foreign_keys cannot
            // be toggled inside the transaction that apply_migration opens.
            // The toggle is therefore applied here, outside the tx.
            conn.execute_batch("PRAGMA foreign_keys=OFF;")?;
            let result = apply_migration(conn, version, sql);
            // Restore enforcement for all subsequent work.
            match conn.execute_batch("PRAGMA foreign_keys=ON;") {
                Ok(()) => {}
                Err(restore_err) => {
                    if result.is_ok() {
                        return Err(restore_err.into());
                    }
                }
            }
            result?;
        } else {
            apply_migration(conn, version, sql)?;
        }
    }

    Ok(())
}

/// Execute one migration atomically.
///
/// The migration SQL and its `schema_version` bookkeeping insert commit
/// together and roll back together on failure (DATABASE.md §4–§5), so a
/// failed migration can never leave a partial schema or a stale version row.
/// `version` is not validated here; callers apply pending migrations in order.
///
/// # Errors
///
/// Returns [`DatabaseError::Sqlite`] when the SQL or the bookkeeping insert
/// fails; the transaction is rolled back.
pub fn apply_migration(
    conn: &mut Connection,
    version: i64,
    sql: &str,
) -> Result<(), DatabaseError> {
    let applied_at = now_millis();
    let tx = conn.transaction()?;
    tx.execute_batch(sql)?;
    tx.execute(
        "INSERT INTO schema_version (version, applied_at) VALUES (?1, ?2)",
        params![version, applied_at],
    )?;
    tx.commit()?;
    log::info!("applied database migration v{version}");
    Ok(())
}

/// Highest migration version known to this build of the application.
#[must_use]
pub fn target_version() -> i64 {
    MIGRATIONS
        .iter()
        .map(|(version, _)| *version)
        .max()
        .unwrap_or(0)
}

/// Current time as Unix milliseconds.
fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(0))
}

/// Current time as Unix seconds, matching the `unixepoch()` the schema
/// defaults and touch triggers use (test clock-shift scenarios only).
#[must_use]
pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_secs()).unwrap_or(0))
}

/// Shared application-wide `SQLite` connection.
///
/// Opened exactly once during startup via [`open`] and registered as Tauri
/// managed state, so the single connection outlives `setup` and remains
/// available for the application's entire lifetime (ROADMAP.md Phase 0). Later
/// application components obtain it through `app.state::<Database>()`.
///
/// `rusqlite::Connection` is `Send` but not `Sync`; wrapping it in a `Mutex`
/// satisfies Tauri's `Send + Sync` requirement for managed state. The
/// connection is additionally held behind an [`Arc`] so the handle is
/// cheaply cloneable: the Task 5.1 agent-run bridge moves an owned clone
/// into the spawned run thread, which records steps through the same shared
/// connection (every access still serializes on the one `Mutex`).
///
/// AC-204: reads no longer have to serialize behind the writer. For a
/// file-backed database a bounded pool of `SQLITE_OPEN_READ_ONLY`
/// connections ([`READ_POOL_SIZE`]) serves [`Database::read`] round-robin;
/// WAL (DATABASE.md §3, applied by [`configure`]) lets those readers run
/// concurrently with the single writer. Writes and transactions keep taking
/// the one writer connection's [`Database::lock`], so single-writer
/// integrity is unchanged.
#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    reads: Reads,
}

/// Bounded number of read-only pool connections opened beside the single
/// writer (AC-204). Four covers a desktop session's concurrent readers (UI
/// lists, FTS search, export) without extra file handles; the pool exists
/// only for file-backed databases.
pub(crate) const READ_POOL_SIZE: usize = 4;

/// Where [`Database::read`] serves its connection guards from.
#[derive(Clone)]
enum Reads {
    /// No pool: reads take the single writer connection's lock exactly as
    /// before AC-204. Used for in-memory databases (no second connection can
    /// see them) and whenever the pool connections could not be opened, so
    /// [`Database::new`] stays infallible.
    Shared,
    /// Bounded set of read-only connections over the same file, served
    /// round-robin. Writes never touch these: the writer connection behind
    /// [`Database::conn`] stays the only writer (DATABASE.md §3).
    Pool(Arc<PoolConns>),
}

/// The pooled read-only connections plus the round-robin cursor. Shared by
/// all [`Database`] clones through the [`Arc`] in [`Reads::Pool`]; never
/// cloned itself (`Mutex`/`AtomicUsize` are not `Clone`).
struct PoolConns {
    conns: Vec<Mutex<Connection>>,
    next: AtomicUsize,
}

/// Open the bounded read-only pool over `path` (AC-204).
///
/// Every connection is `SQLITE_OPEN_READ_ONLY` — a misrouted write fails
/// loudly at the `SQLite` level instead of ever racing the single writer — and
/// runs the same pragma bootstrap as the writer ([`configure`]; the file is
/// already in WAL mode at that point, so the journal-mode pragma is a
/// no-op read on a read-only connection).
///
/// # Errors
///
/// Returns the underlying [`DatabaseError`] when a pool connection cannot be
/// opened or configured; [`Database::new`] then degrades to [`Reads::Shared`].
fn build_read_pool(path: &Path) -> Result<Reads, DatabaseError> {
    let mut conns = Vec::with_capacity(READ_POOL_SIZE);
    for _ in 0..READ_POOL_SIZE {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure(&conn)?;
        conns.push(Mutex::new(conn));
    }
    Ok(Reads::Pool(Arc::new(PoolConns {
        conns,
        next: AtomicUsize::new(0),
    })))
}

impl Database {
    /// Wrap an already-opened, migrated connection in shared application state.
    ///
    /// For a file-backed `conn` this also opens the bounded read-only pool
    /// (AC-204, [`READ_POOL_SIZE`] connections). The pool is built after the
    /// caller's migrations have run, so every reader sees the final schema.
    /// An in-memory `conn` degrades to [`Reads::Shared`] — rusqlite reports
    /// `Some(":memory:")` as its path, and opening extra connections on that
    /// name would give every reader its own private empty database — as does
    /// any database whose pool connections cannot be opened.
    pub fn new(conn: Connection) -> Self {
        let reads = match conn.path() {
            Some(path) if path != ":memory:" && !path.is_empty() => {
                build_read_pool(Path::new(path)).unwrap_or(Reads::Shared)
            }
            _ => Reads::Shared,
        };
        Self {
            conn: Arc::new(Mutex::new(conn)),
            reads,
        }
    }

    /// Acquire the shared writer connection.
    ///
    /// Returns a guard providing exclusive access to the single connection.
    /// Holders must never write secrets (API keys, tokens, prompts, user
    /// messages) through the connection (ARCHITECTURE.md §12; DATABASE.md §14).
    ///
    /// # Errors
    ///
    /// Returns [`DatabaseError::Lock`] when a previous holder poisoned the
    /// lock; the poison is cleared and any open transaction rolled back, so
    /// only the observing call fails.
    ///
    /// NEX-SEC-006: a poisoned mutex (a previous holder panicked mid-access)
    /// is handled gracefully instead of propagating the panic. The poison is
    /// cleared and any transaction the panicking holder left open is rolled
    /// back best-effort, so the connection returns to autocommit for later
    /// holders; the observing call still fails with the typed
    /// [`DatabaseError::Lock`] error (fixed text, never the panic payload),
    /// so one panicking closure costs exactly one failed operation instead of
    /// a process-wide outage.
    pub fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, DatabaseError> {
        match self.conn.lock() {
            Ok(guard) => Ok(guard),
            // The `PoisonError` still holds the locked guard: consume it via
            // `into_inner` (never re-lock — a second `lock()` here would
            // block on the guard this arm has not dropped yet), roll back
            // any transaction the panicking holder left open, and fail this
            // call with the typed error.
            Err(poisoned) => {
                let guard = poisoned.into_inner();
                let _ = guard.execute_batch("ROLLBACK;");
                drop(guard);
                self.conn.clear_poison();
                Err(DatabaseError::Lock(
                    "the database connection was interrupted; retry the operation".to_string(),
                ))
            }
        }
    }

    /// Acquire a read-only pool connection (AC-204).
    ///
    /// Read-only repository paths use this instead of [`Database::lock`]: on
    /// a file-backed database the guard comes from the bounded read-only
    /// pool and runs concurrently with the single writer (WAL, DATABASE.md
    /// §3); on an in-memory database it falls back to the writer connection.
    /// Writes and transactions keep using [`Database::lock`], so
    /// single-writer semantics are unchanged.
    ///
    /// # Errors
    ///
    /// Returns [`DatabaseError::Lock`] when a previous holder poisoned the
    /// pool connection's lock; the poison is cleared and any open
    /// transaction rolled back exactly as for [`Database::lock`].
    pub fn read(&self) -> Result<std::sync::MutexGuard<'_, Connection>, DatabaseError> {
        match &self.reads {
            Reads::Shared => self.lock(),
            Reads::Pool(pool) => {
                // Round-robin over a fixed, non-empty pool; fetch_add wraps,
                // and the modulo keeps the index in bounds.
                let index = pool.next.fetch_add(1, Ordering::Relaxed) % pool.conns.len();
                match pool.conns[index].lock() {
                    Ok(guard) => Ok(guard),
                    // Same NEX-SEC-006 dance as [`Database::lock`], on the
                    // pooled connection's own mutex; consume the guard out
                    // of the `PoisonError` instead of re-locking.
                    Err(poisoned) => {
                        let guard = poisoned.into_inner();
                        let _ = guard.execute_batch("ROLLBACK;");
                        drop(guard);
                        pool.conns[index].clear_poison();
                        Err(DatabaseError::Lock(
                            "the database connection was interrupted; retry the operation"
                                .to_string(),
                        ))
                    }
                }
            }
        }
    }
}

/// Open an in-memory database with production pragmas and the full migration
/// set applied. Convenience seam for tests and shells that exercise
/// persistence against the documented schema without a file.
///
/// # Panics
///
/// Panics when the in-memory connection cannot be opened, configured, or
/// migrated — a bug in the pinned migration set, never a runtime condition.
#[must_use]
pub fn in_memory_database() -> Database {
    let mut conn = Connection::open_in_memory().expect("open in-memory database");
    configure(&conn).expect("configure in-memory connection");
    migrate(&mut conn).expect("apply migrations");
    Database::new(conn)
}

#[cfg(test)]
mod core_storage_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Barrier};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn linked_sqlite_includes_cve_2026_119375_fix() {
        // RUSTSEC-2026-0459 requires SQLite >= 3.54.0 for the bundled build:
        // https://rustsec.org/advisories/RUSTSEC-2026-0459.html
        // Check the linked native runtime, rather than only Cargo's resolution.
        assert!(
            rusqlite::version_number() >= 3_054_000,
            "linked SQLite {} predates the CVE-2026-119375 fix (3.54.0)",
            rusqlite::version()
        );
    }

    struct TempDb {
        dir: PathBuf,
        path: PathBuf,
    }

    impl TempDb {
        fn new(name: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir()
                .join(format!("nexora-core-db-{name}-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("temp dir");
            let path = dir.join("nexora.db");
            Self { dir, path }
        }

        fn config(&self) -> Connection {
            let conn = Connection::open(&self.path).expect("open fixture");
            configure(&conn).expect("configure fixture");
            conn
        }

        fn migrated(&self) -> Connection {
            let mut conn = self.config();
            migrate(&mut conn).expect("migrate fixture");
            conn
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn version_rows(conn: &Connection) -> Vec<i64> {
        conn.prepare("SELECT version FROM schema_version ORDER BY version")
            .expect("prepare versions")
            .query_map([], |row| row.get::<_, i64>(0))
            .expect("query versions")
            .collect::<std::result::Result<Vec<_>, _>>()
            .expect("collect versions")
    }

    fn schema_snapshot(conn: &Connection) -> Vec<(String, String, String, String)> {
        conn.prepare(
            "SELECT type, name, tbl_name, COALESCE(sql, '') FROM sqlite_master \
             WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
        )
        .expect("prepare schema")
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .expect("query schema")
        .collect::<std::result::Result<Vec<_>, _>>()
        .expect("collect schema")
    }

    fn assert_restored_fixture(conn: &Connection) {
        let (title, content): (String, String) = conn
            .query_row(
                "SELECT conversations.title, messages.content FROM messages \
                 JOIN conversations ON conversations.id = messages.conversation_id \
                 JOIN messages_fts ON messages_fts.rowid = messages.id \
                 WHERE messages_fts MATCH 'canary' AND messages.id = 2",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("recover legacy message and its search index");
        assert_eq!(title, "Release migration fixture");
        assert_eq!(content, "Legacy migration canary");
        let integrity: String = conn
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .expect("run SQLite integrity check");
        assert_eq!(integrity, "ok");
        let mut foreign_keys = conn
            .prepare("PRAGMA foreign_key_check")
            .expect("prepare foreign key check");
        assert!(
            !foreign_keys.exists([]).expect("check foreign keys"),
            "foreign key check must return zero violations"
        );
    }

    #[test]
    fn forward_upgrade_and_file_restore_preserve_legacy_data_and_schema() {
        const LEGACY_VERSION: i64 = 12; // Before v13 rebuilds messages and other tables.
        let target = target_version();
        let live = TempDb::new("live");
        {
            let mut conn = live.config();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_version (\
                     version INTEGER PRIMARY KEY CHECK (version > 0),\
                     applied_at INTEGER NOT NULL CHECK (applied_at > 0)\
                 );",
            )
            .expect("bookkeeping");
            for &(version, sql) in MIGRATIONS.iter().take_while(|(v, _)| *v <= LEGACY_VERSION) {
                apply_migration(&mut conn, version, sql).expect("apply fixture migration");
            }
            conn.execute_batch(
                "INSERT INTO conversations (id, title) VALUES (1, 'Release migration fixture');\
                 INSERT INTO messages (id, conversation_id, role, content)\
                 VALUES (2, 1, 'user', 'Legacy migration canary');",
            )
            .expect("seed legacy data");
        }
        // Copy the main file after SQLite closes the last connection and checkpoints WAL.
        let backup = live.dir.join("pre-upgrade.db");
        std::fs::copy(&live.path, &backup).expect("back up closed legacy database");

        let fresh = TempDb::new("fresh");
        let fresh_conn = fresh.migrated();
        let fresh_schema = schema_snapshot(&fresh_conn);
        {
            let upgraded = open(&live.path).expect("upgrade through application startup");
            assert_eq!(version_rows(&upgraded), (1..=target).collect::<Vec<_>>());
            assert_eq!(schema_snapshot(&upgraded), fresh_schema);
            assert_restored_fixture(&upgraded);
            upgraded
                .execute("UPDATE conversations SET title = 'After backup'", [])
                .expect("change live data after backup");
        }

        std::fs::copy(backup, &live.path).expect("restore backup over closed live database");
        {
            let restored = live.config();
            assert_eq!(
                version_rows(&restored),
                (1..=LEGACY_VERSION).collect::<Vec<_>>(),
                "restore recovers the original migration history"
            );
            assert_restored_fixture(&restored);
        }
        let restored = open(&live.path).expect("upgrade restored database through startup");
        assert_eq!(
            version_rows(&restored),
            (1..=target).collect::<Vec<_>>(),
            "one contiguous bookkeeping row per migration"
        );
        assert_eq!(
            schema_snapshot(&restored),
            fresh_schema,
            "an upgraded backup must have the same schema as a fresh database"
        );
        assert_restored_fixture(&restored);
    }

    #[test]
    fn linked_admission_fails_closed_before_v23_or_with_invalid_message_role() {
        use crate::storage::repository::agent_runs::AgentRunRepository;
        let mut conn = Connection::open_in_memory().unwrap();
        configure(&conn).unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);",
        ).unwrap();
        for &(version, sql) in MIGRATIONS.iter().take_while(|(v, _)| *v <= 22) {
            apply_migration(&mut conn, version, sql).unwrap();
        }
        conn.execute_batch(
            "INSERT INTO conversations(id,title) VALUES(1,'Fixture');
             INSERT INTO messages(id,conversation_id,role,content)
             VALUES(1,1,'user','valid'),(2,1,'assistant','invalid');",
        )
        .unwrap();
        let attempt = |conn: &mut Connection, id| {
            let tx = conn.transaction().unwrap();
            let result =
                AgentRunRepository::create_owned_run_in(&tx, 1, "m", "supervised", Some(id));
            assert!(result.is_err());
            // Even committing the unsuccessful statement creates no unlinked fallback.
            tx.commit().unwrap();
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM agent_runs", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM durable_run_events", [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
        };
        attempt(&mut conn, 1); // Valid identity, but old schema cannot hold the relation.
        migrate(&mut conn).unwrap();
        attempt(&mut conn, 2); // Schema can now hold the relation, but not to an assistant.
    }

    #[test]
    fn v23_admission_upgrade_leaves_old_associations_unknown_and_keeps_delete_directions() {
        let old = TempDb::new("accepted-turn-v22");
        {
            let mut conn = old.config();
            conn.execute_batch("CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);").unwrap();
            for &(version, sql) in MIGRATIONS.iter().take_while(|(v, _)| *v <= 22) {
                apply_migration(&mut conn, version, sql).unwrap();
            }
            conn.execute_batch(
                "INSERT INTO conversations(id,title) VALUES(1,'Legacy'),(2,'Other');
                 INSERT INTO messages(id,conversation_id,role,content,created_at)
                 VALUES(1,1,'user','Repeat',1000),(2,1,'user','Repeat',1000),
                       (3,1,'assistant','Repeat',1000),(4,2,'user','Repeat',1000);
                 INSERT INTO agent_runs(id,conversation_id,model,mode,started_at)
                 VALUES(1,1,'m','supervised',1000);",
            )
            .unwrap();
        }
        let copy = old.dir.join("restored-v22.db");
        std::fs::copy(&old.path, &copy).unwrap();
        let conn = open(&copy).unwrap();
        assert_eq!(version_rows(&conn), (1..=23).collect::<Vec<_>>());
        let accepted = |id| {
            conn.query_row(
                "SELECT accepted_user_message_id FROM agent_runs WHERE id=?1",
                [id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .unwrap()
        };
        assert_eq!(accepted(1), None); // Even identical text and time are not evidence.
        let bind = |conversation: Option<i64>, message| {
            conn.execute(
                "INSERT INTO agent_runs (conversation_id,model,mode,accepted_user_message_id)
             VALUES (?1,'m','supervised',?2)",
                params![conversation, message],
            )
        };
        for (conversation, message) in [(Some(1), 3), (Some(1), 4), (None, 1), (Some(1), 99)] {
            assert!(bind(conversation, message).is_err());
        }
        bind(Some(1), 1).unwrap();
        let linked = conn.last_insert_rowid();
        assert_eq!(accepted(linked), Some(1));
        assert!(bind(Some(1), 1).is_err());
        assert!(conn
            .execute(
                "UPDATE agent_runs SET accepted_user_message_id=2 WHERE id=?1",
                [linked]
            )
            .is_err());
        assert!(conn
            .execute("UPDATE messages SET role='assistant' WHERE id=1", [])
            .is_err());
        conn.execute("DELETE FROM messages WHERE id=1", []).unwrap();
        assert_eq!(accepted(linked), None);
        conn.execute("INSERT INTO messages(id,conversation_id,role,content) VALUES(1,1,'user','Replacement')", []).unwrap();
        assert_eq!(accepted(linked), None); // A recycled ID cannot revive the old link.
        bind(Some(1), 2).unwrap();
        let removed = conn.last_insert_rowid();
        conn.execute("DELETE FROM agent_runs WHERE id=?1", [removed])
            .unwrap();
        assert_eq!(
            conn.query_row("SELECT content FROM messages WHERE id=2", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "Repeat"
        );
        bind(Some(1), 2).unwrap();
        conn.execute("DELETE FROM conversations WHERE id=1", [])
            .unwrap();
        assert!(!conn
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM agent_runs", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn v21_subagent_snapshot_upgrade_preserves_rows_and_enforces_byte_cap() {
        let temp = TempDb::new("subagents-v21");
        {
            let mut conn = temp.config();
            conn.execute_batch("CREATE TABLE schema_version (version INTEGER PRIMARY KEY CHECK(version > 0), applied_at INTEGER NOT NULL CHECK(applied_at > 0));").unwrap();
            for &(version, sql) in MIGRATIONS.iter().take_while(|(v, _)| *v <= 21) {
                apply_migration(&mut conn, version, sql).unwrap();
            }
            conn.execute_batch(
                "INSERT INTO conversations(id,title) VALUES(1,'Existing thread');
                 INSERT INTO agent_runs(id,conversation_id,model,mode) VALUES(2,1,'m','supervised');
                 INSERT INTO agent_steps(id,run_id,seq,kind,observation) VALUES(3,2,1,'model_turn','retained');
                 UPDATE agent_runs SET status='completed',finished_at=started_at,total_steps=1 WHERE id=2;",
            ).unwrap();
        }
        let conn = open(&temp.path).unwrap();
        assert_eq!(
            version_rows(&conn),
            (1..=target_version()).collect::<Vec<_>>()
        );
        let row = || {
            conn.query_row(
                "SELECT status,total_steps,subagent_snapshots FROM agent_runs WHERE id=2",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .unwrap()
        };
        assert_eq!(row(), ("completed".into(), 1, None));
        let snapshot = r#"[{"subagent_id":"sub-1","status":"completed"}]"#;
        conn.execute(
            "UPDATE agent_runs SET subagent_snapshots=?1 WHERE id=2",
            [snapshot],
        )
        .unwrap();
        assert!(conn
            .execute(
                "UPDATE agent_runs SET subagent_snapshots=?1 WHERE id=2",
                ["é".repeat(32_769)]
            )
            .is_err());
        assert_eq!(row(), ("completed".into(), 1, Some(snapshot.into())));
        drop(conn);
        let conn = open(&temp.path).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT subagent_snapshots FROM agent_runs WHERE id=2",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            snapshot
        );
        assert_eq!(
            conn.query_row("SELECT observation FROM agent_steps WHERE id=3", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "retained"
        );
    }

    #[test]
    fn downgrade_guard_is_honest_and_non_destructive() {
        let temp = TempDb::new("downgrade");
        let target = target_version();
        {
            let conn = temp.migrated();
            conn.execute_batch(
                "CREATE TABLE future_data (value TEXT NOT NULL);\
                 INSERT INTO future_data VALUES ('must survive');",
            )
            .expect("simulate a newer SQLite schema and data");
            conn.execute(
                "INSERT INTO schema_version (version, applied_at) VALUES (?1, ?2)",
                params![target + 1, now_millis()],
            )
            .expect("simulate newer app");
        }
        let before_rows = {
            let conn = temp.config();
            version_rows(&conn)
        };
        let before_file = std::fs::read(&temp.path).expect("read closed newer database");

        let err = open(&temp.path).expect_err("a newer schema must be refused");
        let expected = format!(
            "database schema version {} is newer than the application's known migrations ({target})",
            target + 1
        );
        assert_eq!(err.to_string(), expected);
        assert!(matches!(
            err,
            DatabaseError::SchemaTooNew {
                db_version,
                app_version
            } if db_version == target + 1 && app_version == target
        ));

        let after_file = std::fs::read(&temp.path).expect("read database after refusal");
        assert_eq!(after_file, before_file, "newer database bytes untouched");
        assert_eq!(
            version_rows(&temp.config()),
            before_rows,
            "version rows untouched"
        );
    }

    #[test]
    fn schema_gap_is_honest_verbatim() {
        let temp = TempDb::new("gap");
        {
            let mut conn = temp.config();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_version (\
                     version INTEGER PRIMARY KEY CHECK (version > 0),\
                     applied_at INTEGER NOT NULL CHECK (applied_at > 0)\
                 );",
            )
            .expect("bookkeeping");
            for &(version, sql) in MIGRATIONS.iter().filter(|(v, _)| *v == 1 || *v == 3) {
                apply_migration(&mut conn, version, sql).expect("apply fixture migration");
            }
        }
        let before_rows = {
            let conn = temp.config();
            version_rows(&conn)
        };
        let before_size = std::fs::metadata(&temp.path).expect("metadata").len();

        let err = open(&temp.path).expect_err("a gap must be refused");
        assert_eq!(
            err.to_string(),
            "database schema is missing migration version 2: the migration history \
             is incomplete and startup cannot continue"
        );
        assert!(matches!(err, DatabaseError::SchemaGap { missing: 2 }));

        let after_size = std::fs::metadata(&temp.path).expect("metadata").len();
        let conn = temp.config();
        assert_eq!(version_rows(&conn), before_rows, "no row was invented");
        assert_eq!(after_size, before_size, "file size untouched");
    }

    #[test]
    fn concurrent_opens_have_exactly_one_migrator() {
        let temp = TempDb::new("concurrent");
        let target = target_version();
        {
            let mut conn = temp.config();
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS schema_version (\
                     version INTEGER PRIMARY KEY CHECK (version > 0),\
                     applied_at INTEGER NOT NULL CHECK (applied_at > 0)\
                 );",
            )
            .expect("bookkeeping");
            let (version, sql) = MIGRATIONS.first().expect("at least one migration");
            apply_migration(&mut conn, *version, sql).expect("fixture v1");
        }

        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let path = temp.path.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                open(&path)
            }));
        }
        let mut conns = Vec::new();
        for handle in handles {
            conns.push(handle.join().expect("thread").expect("all opens succeed"));
        }
        for conn in &conns {
            assert_eq!(version_rows(conn), (1..=target).collect::<Vec<_>>());
        }
        assert_eq!(conns.len(), 4);
    }

    #[test]
    fn busy_past_budget_is_honest() {
        let temp = TempDb::new("busy");
        let writer = temp.migrated();
        writer
            .execute_batch("BEGIN IMMEDIATE;")
            .expect("begin writer transaction");
        writer
            .execute(
                "INSERT INTO app_settings (key, value) VALUES ('probe', 'held')",
                [],
            )
            .expect("writer holds the write lock");

        let contender = Connection::open(&temp.path).expect("second connection");
        configure_with_busy_timeout(&contender, 100).expect("short budget");
        let raw = contender
            .execute(
                "INSERT INTO app_settings (key, value) VALUES ('probe2', 'blocked')",
                [],
            )
            .expect_err("writer must block the second writer");
        let err = DatabaseError::from(raw);
        assert!(matches!(err, DatabaseError::Busy), "got {err:?}");
        assert_eq!(
            err.to_string(),
            "database is busy: another Nexora process held the write lock longer than 5s; \
             retry when it finishes"
        );
        writer.execute_batch("ROLLBACK;").expect("rollback");
    }

    #[test]
    fn in_memory_seam_applies_the_whole_migration_set() {
        let db = in_memory_database();
        let conn = db.lock().expect("lock");
        assert_eq!(
            version_rows(&conn),
            (1..=target_version()).collect::<Vec<_>>()
        );
    }

    // -------------------------------------------------------------------
    // Read pool (AC-204)
    // -------------------------------------------------------------------

    #[test]
    fn file_backed_database_builds_the_bounded_read_pool() {
        let db = Database::new(TempDb::new("pool-size").migrated());
        match &db.reads {
            Reads::Pool(pool) => assert_eq!(pool.conns.len(), READ_POOL_SIZE),
            Reads::Shared => panic!("a file-backed database must build the read pool"),
        }
    }

    #[test]
    fn in_memory_database_degrades_to_shared_reads() {
        let db = in_memory_database();
        assert!(matches!(db.reads, Reads::Shared));
    }

    #[test]
    fn pooled_read_connections_cannot_write() {
        // SQLITE_OPEN_READ_ONLY is the blueprint's read-only guarantee: a
        // misrouted write fails loudly at the SQLite level instead of ever
        // racing the single writer.
        let db = Database::new(TempDb::new("pool-readonly").migrated());
        let conn = db.read().expect("pooled read");
        let err = conn
            .execute(
                "INSERT INTO app_settings (key, value) VALUES ('pool-guard', '1')",
                [],
            )
            .expect_err("a write through a read-only connection must fail");
        assert!(
            matches!(err, rusqlite::Error::SqliteFailure(..)),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn pooled_reads_see_committed_writes() {
        let db = Database::new(TempDb::new("pool-visibility").migrated());
        {
            let conn = db.lock().expect("writer lock");
            conn.execute(
                "INSERT INTO app_settings (key, value) VALUES ('pool-vis', 'seen')",
                [],
            )
            .expect("seed write");
        }
        let conn = db.read().expect("pooled read");
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = 'pool-vis'",
                [],
                |row| row.get(0),
            )
            .expect("read back");
        assert_eq!(value.as_deref(), Some("seen"));
    }

    #[test]
    fn pooled_read_does_not_block_behind_a_held_writer_lock() {
        // The pool's reason to exist: a reader must not wait for the writer
        // connection's mutex. Hold the writer lock, then read through the
        // pool from another thread; under the pre-AC-204 single-connection
        // design this join would never complete.
        let db = Database::new(TempDb::new("pool-unblocked").migrated());
        assert!(
            matches!(db.reads, Reads::Pool(_)),
            "this test needs the pool; a Shared fallback would deadlock here"
        );
        let writer = db.clone();
        let guard = writer.lock().expect("writer lock");
        let reader = db.clone();
        let handle = std::thread::spawn(move || {
            let conn = reader.read().expect("pooled read");
            version_rows(&conn)
        });
        assert_eq!(
            handle.join().expect("reader thread"),
            (1..=target_version()).collect::<Vec<i64>>()
        );
        drop(guard);
    }

    #[test]
    fn concurrent_pooled_reads_run_in_parallel() {
        let db = Database::new(TempDb::new("pool-concurrent").migrated());
        let handles: Vec<_> = (0..READ_POOL_SIZE)
            .map(|_| {
                let reader = db.clone();
                std::thread::spawn(move || {
                    for _ in 0..25 {
                        let conn = reader.read().expect("pooled read");
                        let count: i64 = conn
                            .query_row("SELECT COUNT(*) FROM schema_version", [], |row| row.get(0))
                            .expect("count versions");
                        assert!(count > 0);
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("reader thread");
        }
    }
}
