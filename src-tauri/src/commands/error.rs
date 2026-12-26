//! Command error boundary: converts application-layer classified errors into
//! safe, serializable, secret-free responses for the frontend (Phase 10.2 —
//! Tauri Command Layer).
//!
//! Every Tauri command returns [`Result<T, CommandError>`]. The error carries a
//! stable machine-readable [`ErrorKind`] and a human-readable `message`, and is
//! the single translation point from the application/infrastructure error
//! types. It deliberately never exposes a credential, raw SQL, a file path, or
//! a conversation/prompt payload (ARCHITECTURE.md §9, §11; DATABASE.md §14).
//!
//! # Shared taxonomy (issue #160)
//!
//! [`ErrorKind`] and [`CommandError`] now live in the Tauri-free
//! `nexora-core` crate (`crates/nexora-core/src/error.rs`) so the CLI can
//! produce the identical taxonomy and exit codes without linking the window
//! application. They are re-exported here under their original names, so every
//! existing `use super::error::{CommandError, ErrorKind}` and every frontend
//! payload stay byte-identical.
//!
//! What stayed here is exactly the business logic: the `From` impls that map
//! this app's classified errors into the taxonomy. The taxonomy and its
//! exit-code table moved; the translation did not. One mapping left with its
//! types: `CredentialError` moved to `nexora_core::provider` with the
//! execution seam (NEX-ARCH-002), so its `From` impl for the taxonomy moved
//! into `nexora-core` too (an orphan-rules `From` impl for two core types
//! cannot live here) — the curated, secret-free messages are unchanged.

use crate::application::agent::checkpoints::CheckpointError;
use crate::application::attachments::AttachmentError;
use crate::application::compat::CompatError;
use crate::application::confirmations::ConfirmationError;
use crate::application::conversations::ConversationError;
use crate::application::data_management::DataManagementError;
use crate::application::dep_inventory::DepInventoryError;
use crate::application::execution::RequestError;
use crate::application::export::ExportError;
use crate::application::github::GitHubError;
use crate::application::import::ImportError;
use crate::application::mcp::McpError;
use crate::application::privacy::PrivacyError;
use crate::application::project_dir::ProjectDirError;
use crate::application::prompts::PromptLibraryError;
use crate::application::providers::ProviderError;
use crate::application::refactor_apply::RefactorApplyError;
use crate::application::repo_audit::RepoAuditError;
use crate::application::search::SearchError;
use crate::application::settings::ScopedSaveError;
use crate::application::system::SystemError;
use crate::application::version_control::{CommitMessageError, VersionControlError};
use crate::application::web::search::SearchError as WebSearchError;
use crate::application::web::WebError;
use crate::infrastructure::providers::chatgpt_oauth::ChatGptOAuthError;
use crate::infrastructure::providers::personal::PersonalStoreError;

/// Stable, secret-free error categories the frontend can branch on.
///
/// Shared with the CLI through `nexora-core` (issue #160) so both surfaces
/// classify a failure identically. Re-exported under its original name: the
/// serialized shape and every call site are unchanged.
pub(crate) use nexora_core::error::CoreErrorKind as ErrorKind;

/// Serializable, secret-free command error returned to the frontend.
///
/// Shared with the CLI through `nexora-core` (issue #160). The `From` impls
/// below remain here — mapping this application's classified errors into the
/// taxonomy is business logic and did not move.
pub(crate) use nexora_core::error::CoreError as CommandError;

impl From<ProviderError> for CommandError {
    fn from(err: ProviderError) -> Self {
        match err {
            ProviderError::Database(inner) => Self::from(inner),
            ProviderError::Credential(inner) => Self::from(inner),
        }
    }
}

impl From<CompatError> for CommandError {
    fn from(err: CompatError) -> Self {
        match err {
            // Stored endpoint data failed validation: a caller-supplied value
            // was rejected. The reason is already a secret-free category.
            CompatError::InvalidStoredData { reason } => Self::new(ErrorKind::InvalidInput, reason),
            CompatError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<PersonalStoreError> for CommandError {
    fn from(err: PersonalStoreError) -> Self {
        match err {
            PersonalStoreError::Validation(info) => {
                Self::new(ErrorKind::InvalidInput, info.to_string())
            }
            PersonalStoreError::NotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("personal provider '{id}' was not found"),
            ),
            PersonalStoreError::Conflict => Self::new(
                ErrorKind::Conflict,
                "personal provider configuration changed on disk; reload before saving",
            ),
            PersonalStoreError::Io => Self::new(
                ErrorKind::Io,
                "could not read or write the personal provider configuration file",
            ),
        }
    }
}

impl From<RequestError> for CommandError {
    fn from(err: RequestError) -> Self {
        match err {
            RequestError::UnknownProvider { name } => Self::new(
                ErrorKind::Request,
                format!("the AI provider '{name}' is not configured"),
            ),
            RequestError::ProviderUnavailable { name } => Self::new(
                ErrorKind::Request,
                format!("the AI provider '{name}' is not available"),
            ),
            RequestError::MissingCredentials { name } => Self::new(
                ErrorKind::Request,
                format!("the AI provider '{name}' has no stored credentials"),
            ),
            RequestError::ExecutorUnavailable { name } => Self::new(
                ErrorKind::Request,
                format!("the AI provider '{name}' has no registered executor"),
            ),
            RequestError::InvalidCompatEndpoint { reason } => {
                Self::new(ErrorKind::InvalidInput, reason)
            }
            RequestError::Execution { name, message } => Self::new(
                ErrorKind::Request,
                format!("the AI provider '{name}' failed: {message}"),
            ),
            RequestError::Credential(inner) => Self::from(inner),
            RequestError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<ConversationError> for CommandError {
    fn from(err: ConversationError) -> Self {
        match err {
            ConversationError::AttachmentLimit => Self::new(ErrorKind::InvalidInput, "at most 10 files / 50 MiB per message"),
            ConversationError::NotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("conversation {id} does not exist"),
            ),
            ConversationError::UnknownAttachment { id } => Self::new(
                ErrorKind::InvalidInput,
                format!("attachment {id} does not exist"),
            ),
            ConversationError::ForeignAttachment { id } => Self::new(
                ErrorKind::InvalidInput,
                format!("attachment {id} is not a pending draft of this conversation"),
            ),
            ConversationError::AttachmentUnreadable { name } => Self::new(
                ErrorKind::InvalidInput,
                format!("could not read attached file '{name}' from disk"),
            ),
            ConversationError::AttachmentTooLarge { name, size_bytes, max_bytes } => Self::new(
                ErrorKind::InvalidInput,
                format!(
                    "attached file '{name}' is too large ({size_bytes} bytes; the limit is {max_bytes} bytes)"
                ),
            ),
            ConversationError::AttachmentNotText { name } => Self::new(
                ErrorKind::InvalidInput,
                format!(
                    "attached file '{name}' is not decodable text and has no supported representation"
                ),
            ),
            ConversationError::AttachmentUnsupported { name, provider } => Self::new(
                ErrorKind::InvalidInput,
                format!("the AI provider '{provider}' cannot accept attached file '{name}' of this type"),
            ),
            ConversationError::UnexpectedMessageRole { role } => {
                log::error!("conversation history contains invalid message role '{role}'");
                Self::new(
                    ErrorKind::Database,
                    "the conversation history contains an invalid stored message role",
                )
            }
            ConversationError::InvalidWorkspace(message) => {
                Self::new(ErrorKind::InvalidInput, message)
            }
            ConversationError::Request(inner) => Self::from(inner),
            ConversationError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<PromptLibraryError> for CommandError {
    fn from(err: PromptLibraryError) -> Self {
        match err {
            PromptLibraryError::PromptNotFound { id } => {
                Self::new(ErrorKind::NotFound, format!("prompt {id} does not exist"))
            }
            PromptLibraryError::ConversationNotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("conversation {id} does not exist"),
            ),
            PromptLibraryError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<AttachmentError> for CommandError {
    fn from(err: AttachmentError) -> Self {
        match err {
            AttachmentError::ConversationNotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("conversation {id} does not exist"),
            ),
            AttachmentError::AttachmentNotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("attachment {id} does not exist"),
            ),
            AttachmentError::InvalidInput { field, reason } => Self::new(
                ErrorKind::InvalidInput,
                format!("invalid {field}: {reason}"),
            ),
            AttachmentError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<RepoAuditError> for CommandError {
    fn from(err: RepoAuditError) -> Self {
        match err {
            // The workspace path may contain a user name, so even the
            // fixed text names no path.
            RepoAuditError::InvalidRoot => Self::new(
                ErrorKind::InvalidInput,
                "the workspace folder is not available for audit",
            ),
            RepoAuditError::Io => Self::new(
                ErrorKind::Io,
                "the repository audit could not read the workspace",
            ),
        }
    }
}

impl From<SearchError> for CommandError {
    fn from(err: SearchError) -> Self {
        match err {
            SearchError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<SystemError> for CommandError {
    fn from(err: SystemError) -> Self {
        match err {
            // The curated database text names no SQL and no stored value;
            // the raw detail stays in the server log only.
            SystemError::Database(inner) => Self::from(inner),
            // The backup directory or snapshot file could not be written.
            // The path itself is never echoed: it may carry a user name.
            SystemError::Io => Self::new(
                ErrorKind::Io,
                "the pre-update snapshot could not be written",
            ),
        }
    }
}

impl From<PrivacyError> for CommandError {
    fn from(err: PrivacyError) -> Self {
        match err {
            // The curated database text names no SQL and no stored value;
            // the raw detail stays in the server log only.
            PrivacyError::Database(inner) => Self::from(inner),
            // The destructive-action confirmation pattern, like the
            // refactor apply and data management (never the raw backend
            // text).
            PrivacyError::Unconfirmed => Self::new(
                ErrorKind::ConfirmationRequired,
                "explicit confirmation is required before the ledger can be wiped",
            ),
            // Recording outside the fixed kind vocabulary is a caller bug,
            // never user input: fixed text, no kind echoed.
            PrivacyError::UnknownKind => {
                Self::new(ErrorKind::InvalidInput, "unknown ledger event kind")
            }
        }
    }
}

impl From<DepInventoryError> for CommandError {
    fn from(err: DepInventoryError) -> Self {
        match err {
            // The workspace path may contain a user name, so even the
            // fixed text names no path.
            DepInventoryError::InvalidRoot => Self::new(
                ErrorKind::InvalidInput,
                "the workspace folder is not available for inventory",
            ),
            DepInventoryError::Io => Self::new(
                ErrorKind::Io,
                "the dependency inventory could not read the workspace",
            ),
        }
    }
}

impl From<RefactorApplyError> for CommandError {
    fn from(err: RefactorApplyError) -> Self {
        match err {
            RefactorApplyError::NotARepository => Self::new(
                ErrorKind::InvalidInput,
                "the workspace is not inside a git repository",
            ),
            // The destructive-action confirmation pattern, like the git
            // writes and data management (never the raw backend text, so no
            // path or content can leak).
            RefactorApplyError::Unconfirmed => Self::new(
                ErrorKind::ConfirmationRequired,
                "explicit confirmation is required before a refactor can be applied",
            ),
            RefactorApplyError::UnsafeKind => Self::new(
                ErrorKind::InvalidInput,
                "this finding kind is never auto-applied; only confirmed dead-code removals apply",
            ),
            RefactorApplyError::InvalidPath => {
                Self::new(ErrorKind::InvalidInput, "the file path is invalid")
            }
            RefactorApplyError::UncleanFile => Self::new(
                ErrorKind::InvalidInput,
                "the file has uncommitted changes or is untracked; commit or revert first",
            ),
            RefactorApplyError::InvalidRange => {
                Self::new(ErrorKind::InvalidInput, "the line range is invalid")
            }
            RefactorApplyError::ContentMismatch => Self::new(
                ErrorKind::InvalidInput,
                "the target lines no longer match a public item declaration",
            ),
            // Never log the underlying git detail: workspace content may
            // carry user-written secrets, so even server-side logging stays
            // fixed.
            RefactorApplyError::GitFailed => Self::new(ErrorKind::Io, "the git operation failed"),
            RefactorApplyError::Io => {
                Self::new(ErrorKind::Io, "the file could not be read or written")
            }
        }
    }
}

impl From<VersionControlError> for CommandError {
    fn from(err: VersionControlError) -> Self {
        match err {
            VersionControlError::NotARepository => Self::new(
                ErrorKind::InvalidInput,
                "the workspace is not inside a git repository",
            ),
            VersionControlError::InvalidPath => {
                Self::new(ErrorKind::InvalidInput, "the file path is invalid")
            }
            VersionControlError::Unconfirmed => Self::new(
                ErrorKind::ConfirmationRequired,
                "explicit confirmation is required before this git write can run",
            ),
            VersionControlError::InvalidMessage => {
                Self::new(ErrorKind::InvalidInput, "the commit message is invalid")
            }
            VersionControlError::InvalidRemote => {
                Self::new(ErrorKind::InvalidInput, "the git remote is not allowed")
            }
            VersionControlError::InvalidBranch => {
                Self::new(ErrorKind::InvalidInput, "the branch name is invalid")
            }
            VersionControlError::BranchNotMerged => Self::new(
                ErrorKind::InvalidInput,
                "the branch has unmerged commits; confirm force delete to remove it",
            ),
            VersionControlError::InvalidInput => {
                Self::new(ErrorKind::InvalidInput, "the git request input is invalid")
            }
            VersionControlError::MergeInProgress => Self::new(
                ErrorKind::InvalidInput,
                "a merge or conflict resolution is currently in progress",
            ),
            // Never log the underlying git detail: diff content may carry
            // user-written secrets, so even server-side logging stays fixed.
            VersionControlError::GitFailed => Self::new(ErrorKind::Io, "the git operation failed"),
        }
    }
}

impl From<CommitMessageError> for CommandError {
    fn from(err: CommitMessageError) -> Self {
        match err {
            // The inner failure is already secret-free fixed vocabulary.
            CommitMessageError::VersionControl(inner) => Self::from(inner),
            CommitMessageError::Request(inner) => Self::from(inner),
        }
    }
}

impl From<GitHubError> for CommandError {
    fn from(err: GitHubError) -> Self {
        match err {
            // Same text as the version-control mapping: the workspace has no
            // usable repository behind it.
            GitHubError::NotARepository => Self::new(
                ErrorKind::InvalidInput,
                "the workspace is not inside a git repository",
            ),
            // The origin URL itself is never echoed: it may carry a user
            // name, so even the fixed text names no remote.
            GitHubError::NoGitHubRemote => Self::new(
                ErrorKind::InvalidInput,
                "the workspace origin is not a github.com repository",
            ),
            GitHubError::InvalidState => {
                Self::new(ErrorKind::InvalidInput, "the state filter is invalid")
            }
            // Transport, timeout, parse, unexpected statuses, and non-quota
            // refusals: the request could not be completed. The token and the
            // response body never reach the text.
            GitHubError::RequestFailed | GitHubError::Forbidden => Self::new(
                ErrorKind::Request,
                "the GitHub request could not be completed",
            ),
            GitHubError::Unauthorized => {
                Self::new(ErrorKind::Request, "the stored GitHub token was rejected")
            }
            GitHubError::NotFound => {
                Self::new(ErrorKind::NotFound, "the GitHub repository was not found")
            }
        }
    }
}

impl From<ExportError> for CommandError {
    fn from(err: ExportError) -> Self {
        match err {
            ExportError::NotFound { id } => Self::new(
                ErrorKind::NotFound,
                format!("conversation {id} does not exist"),
            ),
            ExportError::Database(inner) => Self::from(inner),
            ExportError::Serialization(inner) => {
                log::error!("conversation export serialization failed: {inner}");
                Self::new(
                    ErrorKind::Serialization,
                    "the conversation could not be serialized for export",
                )
            }
            ExportError::Io(_) => Self::new(
                ErrorKind::Io,
                "the exported conversation could not be written to disk",
            ),
            ExportError::InvalidPath { reason } => Self::new(
                ErrorKind::InvalidInput,
                format!("the export path is invalid: {reason}"),
            ),
            // SEC-03: the caller supplied no live single-use id minted for
            // this export; fixed vocabulary, never echoed.
            ExportError::ConfirmationRequired => Self::new(
                ErrorKind::ConfirmationRequired,
                "explicit confirmation is required before this export can run",
            ),
        }
    }
}

impl From<ImportError> for CommandError {
    fn from(err: ImportError) -> Self {
        match err {
            ImportError::InvalidJson(_) => Self::new(
                ErrorKind::InvalidJson,
                "the import document is not valid JSON",
            ),
            ImportError::UnsupportedFormat { .. } => Self::new(
                ErrorKind::UnsupportedFormat,
                "the import document uses an unsupported format",
            ),
            ImportError::UnsupportedVersion { version } => Self::new(
                ErrorKind::UnsupportedVersion,
                format!("the import document uses an unsupported version ({version})"),
            ),
            ImportError::InvalidData(reason) => Self::new(
                ErrorKind::InvalidData,
                format!("the import document is invalid: {reason}"),
            ),
            ImportError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<ConfirmationError> for CommandError {
    fn from(err: ConfirmationError) -> Self {
        match err {
            // The scope value itself is never echoed: it is caller-supplied.
            ConfirmationError::InvalidScope => {
                Self::new(ErrorKind::InvalidInput, "the confirmation scope is invalid")
            }
        }
    }
}

impl From<DataManagementError> for CommandError {
    fn from(err: DataManagementError) -> Self {
        match err {
            DataManagementError::AttachmentCleanup => Self::new(
                ErrorKind::Database,
                "attachment cleanup failed; retry deletion",
            ),
            DataManagementError::ConfirmationRequired => Self::new(
                ErrorKind::ConfirmationRequired,
                "explicit confirmation is required before destructive data-management operations",
            ),
            DataManagementError::Database(inner) => Self::from(inner),
        }
    }
}

impl From<ProjectDirError> for CommandError {
    fn from(err: ProjectDirError) -> Self {
        match err {
            ProjectDirError::OutsideWorkspace => {
                Self::new(ErrorKind::InvalidInput, "the path is outside the workspace")
            }
            ProjectDirError::NotInitialized => Self::new(
                ErrorKind::InvalidInput,
                "the workspace project directory is not initialized",
            ),
            ProjectDirError::UnsupportedVersion { version } => Self::new(
                ErrorKind::UnsupportedVersion,
                format!("the workspace project directory uses an unsupported version ({version})"),
            ),
            ProjectDirError::InvalidManifest => Self::new(
                ErrorKind::InvalidData,
                "the workspace project manifest is invalid",
            ),
            ProjectDirError::InvalidProfile => {
                Self::new(ErrorKind::InvalidData, "the workspace profile is invalid")
            }
            ProjectDirError::InvalidFlags => Self::new(
                ErrorKind::InvalidData,
                "the workspace flags file is invalid",
            ),
            ProjectDirError::InvalidConfig => Self::new(
                ErrorKind::InvalidData,
                "the workspace configuration file is invalid",
            ),
            ProjectDirError::Io => Self::new(
                ErrorKind::Io,
                "a workspace project directory operation failed",
            ),
        }
    }
}

impl From<ScopedSaveError> for CommandError {
    fn from(err: ScopedSaveError) -> Self {
        match err {
            ScopedSaveError::InvalidInput(msg) | ScopedSaveError::SecurityBlocked(msg) => {
                Self::new(ErrorKind::InvalidInput, msg)
            }
            ScopedSaveError::WorkspaceRequired => Self::new(
                ErrorKind::InvalidInput,
                "select a project workspace folder before saving project settings",
            ),
            ScopedSaveError::Database(e) => Self::from(e),
            ScopedSaveError::ProjectDir(e) => Self::from(e),
        }
    }
}

impl From<CheckpointError> for CommandError {
    fn from(err: CheckpointError) -> Self {
        match err {
            CheckpointError::NotFound => Self::new(
                ErrorKind::NotFound,
                "the requested file checkpoint was not found",
            ),
            CheckpointError::ExternalConflict => Self::new(
                ErrorKind::Conflict,
                "the target file was modified externally since this checkpoint was created",
            ),
            CheckpointError::BlobCorrupt => Self::new(
                ErrorKind::InvalidData,
                "the stored checkpoint backup failed integrity verification",
            ),
            CheckpointError::BlobMissing => Self::new(
                ErrorKind::NotFound,
                "the stored checkpoint backup is missing from disk",
            ),
            CheckpointError::InvalidPath | CheckpointError::PathEscape => Self::new(
                ErrorKind::InvalidInput,
                "the checkpoint target path is invalid or outside the workspace",
            ),
            CheckpointError::WorkspaceUnavailable => Self::new(
                ErrorKind::InvalidInput,
                "the checkpoint workspace directory is unavailable",
            ),
            CheckpointError::StoreInsideWorkspace => Self::new(
                ErrorKind::InvalidInput,
                "the checkpoint store must be located outside the workspace",
            ),
            CheckpointError::Database(inner) => Self::from(inner),
            CheckpointError::Io(_) => {
                Self::new(ErrorKind::Io, "the checkpoint file operation failed")
            }
        }
    }
}

impl From<McpError> for CommandError {
    fn from(err: McpError) -> Self {
        match err {
            McpError::NotFound(_) => Self::new(ErrorKind::NotFound, err.to_string()),
            McpError::InvalidConfig(_) | McpError::InvalidUrl(_) => {
                Self::new(ErrorKind::InvalidInput, err.to_string())
            }
            McpError::KeyringUnavailable => Self::new(ErrorKind::Credential, err.to_string()),
            McpError::Database(inner) => Self::from(inner),
            McpError::Transport(_)
            | McpError::Protocol(_)
            | McpError::JsonRpcError { .. }
            | McpError::HttpStatus { .. }
            | McpError::Unauthorized
            | McpError::Timeout
            | McpError::Cancelled
            | McpError::ResponseTooLarge
            | McpError::OAuthStateMismatch
            | McpError::OAuthTimeout
            | McpError::OAuthFailed(_) => Self::new(ErrorKind::Request, err.to_string()),
        }
    }
}

impl From<ChatGptOAuthError> for CommandError {
    fn from(err: ChatGptOAuthError) -> Self {
        match err {
            ChatGptOAuthError::KeyringUnavailable => {
                Self::new(ErrorKind::Credential, err.to_string())
            }
            ChatGptOAuthError::InvalidEndpoint => {
                Self::new(ErrorKind::InvalidInput, err.to_string())
            }
            ChatGptOAuthError::LoopbackBindFailed
            | ChatGptOAuthError::BrowserOpenFailed
            | ChatGptOAuthError::CallbackTimeout
            | ChatGptOAuthError::StateMismatch
            | ChatGptOAuthError::AuthorizationDenied
            | ChatGptOAuthError::MissingCode
            | ChatGptOAuthError::TokenExchangeFailed
            | ChatGptOAuthError::CallbackClientIdInvalid
            | ChatGptOAuthError::TokenEndpointRejected { .. }
            | ChatGptOAuthError::IdTokenVerificationFailed
            | ChatGptOAuthError::JwksFetchFailed
            | ChatGptOAuthError::TokenRefreshFailed
            | ChatGptOAuthError::TokenRefreshTransient
            | ChatGptOAuthError::ReauthorizationRequired
            | ChatGptOAuthError::ResponseTooLarge
            | ChatGptOAuthError::NotConnected
            | ChatGptOAuthError::OtherInstance
            | ChatGptOAuthError::RevocationUnconfirmed
            | ChatGptOAuthError::Cancelled => Self::new(ErrorKind::Request, err.to_string()),
        }
    }
}

impl From<WebError> for CommandError {
    fn from(err: WebError) -> Self {
        match err {
            WebError::InvalidUrl(_) | WebError::BlockedHost => {
                Self::new(ErrorKind::InvalidInput, err.to_string())
            }
            WebError::UnsupportedMediaType | WebError::UnsupportedContentEncoding => {
                Self::new(ErrorKind::UnsupportedFormat, err.to_string())
            }
            WebError::DnsResolutionFailed
            | WebError::RedirectDisallowed
            | WebError::ResponseTooLarge
            | WebError::DecompressedTooLarge
            | WebError::DecompressionFailed
            | WebError::HttpStatus { .. }
            | WebError::Timeout
            | WebError::Cancelled
            | WebError::Transport(_) => Self::new(ErrorKind::Request, err.to_string()),
        }
    }
}

impl From<WebSearchError> for CommandError {
    fn from(err: WebSearchError) -> Self {
        match err {
            WebSearchError::InvalidQuery(_) | WebSearchError::InvalidConfig(_) => {
                Self::new(ErrorKind::InvalidInput, err.to_string())
            }
            WebSearchError::CredentialStoreUnavailable => {
                Self::new(ErrorKind::Credential, err.to_string())
            }
            WebSearchError::MissingApiKey(_)
            | WebSearchError::RateLimitedOrBlocked(_)
            | WebSearchError::HttpStatus { .. }
            | WebSearchError::ParseFailed(_)
            | WebSearchError::Timeout
            | WebSearchError::Cancelled
            | WebSearchError::Transport(_) => Self::new(ErrorKind::Request, err.to_string()),
            WebSearchError::Web(web_err) => Self::from(web_err),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::execution::ExecutorError;

    /// A provider call cancelled in flight reaches the frontend through the
    /// classified chain (`ExecutorError::Cancelled` → `RequestError::Execution`
    /// → [`CommandError`]): the mapping is total over the error taxonomy, the
    /// kind stays `Request`, and the message is the fixed category text —
    /// never a credential, payload, or body fragment.
    #[test]
    fn cancelled_execution_maps_to_secret_free_request_error() {
        const SECRET_SENTINELS: [&str; 4] = ["sk-", "secret", "credential", "api_key"];
        let err = CommandError::from(RequestError::Execution {
            name: "openai".into(),
            message: ExecutorError::Cancelled.to_string(),
        });
        assert_eq!(err.kind, ErrorKind::Request);
        assert_eq!(
            err.message,
            "the AI provider 'openai' failed: \
             the AI provider request was cancelled before it completed"
        );
        for sentinel in SECRET_SENTINELS {
            assert!(
                !err.message.to_lowercase().contains(sentinel),
                "cancelled mapping must stay secret-free, found {sentinel:?}"
            );
        }
    }

    /// Raw `SQLite` failures stay secret-free across the command boundary
    /// (NEX-SEC-011): the frontend text is fixed, and the failure carries no
    /// SQL or stored value even when the rusqlite detail quotes both.
    #[test]
    fn database_error_mapping_is_secret_free_and_classified() {
        const SENTINELS: [&str; 4] = ["sk-", "secret", "select", "credential"];
        let raw = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(1),
            Some("SELECT secret FROM users WHERE api_key='sk-live-sentinel-1'".to_string()),
        );
        let err = CommandError::from(crate::infrastructure::database::DatabaseError::Sqlite(raw));
        assert_eq!(err.kind, ErrorKind::Database);
        assert_eq!(
            err.message,
            "a database operation failed; no data was changed"
        );
        for sentinel in SENTINELS {
            assert!(
                !err.message.to_lowercase().contains(sentinel),
                "database mapping must stay secret-free, found {sentinel:?}"
            );
        }
        // The typed lock and gap errors map through the same fixed text.
        for typed in [
            crate::infrastructure::database::DatabaseError::Lock("boom".to_string()),
            crate::infrastructure::database::DatabaseError::SchemaGap { missing: 6 },
        ] {
            let err = CommandError::from(typed);
            assert_eq!(err.kind, ErrorKind::Database);
            assert_eq!(
                err.message,
                "a database operation failed; no data was changed"
            );
        }
    }

    #[test]
    fn chatgpt_oauth_error_mapping_is_classified_and_secret_free() {
        let keyring_err = CommandError::from(ChatGptOAuthError::KeyringUnavailable);
        assert_eq!(keyring_err.kind, ErrorKind::Credential);

        let endpoint_err = CommandError::from(ChatGptOAuthError::InvalidEndpoint);
        assert_eq!(endpoint_err.kind, ErrorKind::InvalidInput);

        for req_err in [
            ChatGptOAuthError::StateMismatch,
            ChatGptOAuthError::CallbackTimeout,
            ChatGptOAuthError::TokenExchangeFailed,
            ChatGptOAuthError::CallbackClientIdInvalid,
            ChatGptOAuthError::TokenEndpointRejected { status: 400 },
            ChatGptOAuthError::IdTokenVerificationFailed,
            ChatGptOAuthError::JwksFetchFailed,
            ChatGptOAuthError::TokenRefreshFailed,
            ChatGptOAuthError::TokenRefreshTransient,
            ChatGptOAuthError::ReauthorizationRequired,
        ] {
            let mapped = CommandError::from(req_err);
            assert_eq!(mapped.kind, ErrorKind::Request);
            let lower = mapped.message.to_lowercase();
            assert!(!lower.contains("sk-"));
            assert!(!lower.contains("bearer"));
        }
    }
}
