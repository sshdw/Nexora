//! Stable, secret-free error responses returned by Desktop IPC.
//!
//! The taxonomy lives in `nexora-core`. `nexora-runtime` maps application
//! and infrastructure errors into that taxonomy.

pub(crate) use nexora_core::error::{CoreError as CommandError, CoreErrorKind as ErrorKind};

#[cfg(test)]
use crate::application::execution::RequestError;
#[cfg(test)]
use crate::infrastructure::providers::chatgpt_oauth::ChatGptOAuthError;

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
