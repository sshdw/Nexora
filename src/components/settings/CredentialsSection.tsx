//! Credentials section (AC-208 split, per the review §3.1 plan — JSX moved
//! verbatim from `SettingsView.tsx`). The typed key drafts stay in the
//! parent (and are cleared only on a successful connect), so a section
//! round trip preserves them exactly as before the split.

import { useEffect, useState } from "react";

import {
  openExternalUrl,
  testProviderConnection,
  type ConnectionTestResult,
  type SupportedProvider,
} from "../../lib/tauri";
import {
  CHATGPT_PLAN_PROVIDER,
  isLocalProvider,
  type ProvidersStore,
} from "../../lib/useProviders";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import IconButton from "../IconButton";
import { ChatGptMarkIcon, TrashIcon } from "../icons";
import { Checkbox } from "../ui/checkbox";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings";

export interface CredentialsSectionProps {
  store: ProvidersStore;
  draftKeys: Record<string, string>;
  onDraftChange: (name: string, value: string) => void;
  onConnect: (definition: SupportedProvider) => void;
  onDisconnect: (definition: SupportedProvider) => void;
}

export default function CredentialsSection({
  store,
  draftKeys,
  onDraftChange,
  onConnect,
  onDisconnect,
}: CredentialsSectionProps) {
  const { t } = useStrings();
  const [oauthOptInAck, setOauthOptInAck] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, ConnectionTestResult>
  >({});

  // Clear scoped ChatGPT OAuth errors when leaving the Credentials section so
  // they never linger across tab/modal switches.
  const clearOAuthError = store.clearChatGptOAuthError;
  useEffect(() => {
    return () => {
      clearOAuthError?.();
    };
  }, [clearOAuthError]);

  const apiProviders = store.providers.filter(
    ({ supported }) =>
      supported.name !== CHATGPT_PLAN_PROVIDER &&
      !isLocalProvider(supported.name)
  );
  const oauthConnected = Boolean(store.chatgptOAuth?.connected);
  const oauthCleanupRequired =
    store.chatgptOAuth?.problem === "cleanup_required";
  const oauthReauthRequired =
    store.chatgptOAuth?.problem === "reauthorization_required";
  const oauthOtherInstance = store.chatgptOAuth?.problem === "other_instance";
  const oauthHasRefresh = Boolean(store.chatgptOAuth?.has_refresh_token);
  const oauthBusy = Boolean(store.chatgptOAuthWorking) || store.working;

  const handleTestProvider = async (name: string) => {
    setTestingId(name);
    try {
      const result = await testProviderConnection(name, null);
      setTestResults((prev) => ({ ...prev, [name]: result }));
    } catch {
      setTestResults((prev) => ({
        ...prev,
        [name]: {
          ok: false,
          latency_ms: 0,
          discovered_count: 0,
          category: "http_error",
          hint: t("common.backendUnreachable"),
        },
      }));
    } finally {
      setTestingId((current) => (current === name ? null : current));
    }
  };

  return (
    <section
      className="nex-settings-section"
      aria-labelledby="providers-heading"
    >
      <div className="nex-settings-section-head">
        <h3 id="providers-heading" className="nex-settings-heading">
          {t("settings.searchProviderCreds")}
        </h3>
        <p className="nex-settings-hint">{t("settings.credentialsHint")}</p>
      </div>

      {store.startChatGptOAuth && (
        <section
          className="nex-optin-card"
          aria-labelledby="chatgpt-oauth-heading"
        >
          <div className="nex-optin-header">
            <div className="nex-provider-meta">
              <h4 id="chatgpt-oauth-heading" className="nex-provider-name">
                {t("settings.chatgptOAuthHeading")}
              </h4>
              {oauthConnected && (
                <>
                  <span
                    className="nex-provider-dot is-ok"
                    aria-hidden="true"
                  />
                  <span className="nex-provider-meta-sub">
                    {t("settings.chatgptOAuthConnected")}
                  </span>
                </>
              )}
              {(oauthOtherInstance ||
                oauthCleanupRequired ||
                oauthReauthRequired) && (
                <span className="nex-provider-meta-sub is-warn">
                  {oauthOtherInstance
                    ? t("settings.chatgptOAuthOtherInstance")
                    : oauthCleanupRequired
                      ? t("settings.chatgptOAuthCleanupRequired")
                      : t("settings.chatgptOAuthReauthRequired")}
                </span>
              )}
            </div>
            {oauthOtherInstance ? (
              <Button
                variant="quiet"
                size="sm"
                disabled={store.loading}
                onClick={() => void store.reload()}
              >
                {t("settings.chatgptOAuthCheckAgain")}
              </Button>
            ) : (
              <div className="nex-optin-actions">
                {(!oauthConnected && !oauthCleanupRequired) ||
                oauthReauthRequired ? (
                  <button
                    type="button"
                    className="nex-siwc-btn"
                    disabled={
                      oauthBusy || (!oauthReauthRequired && !oauthOptInAck)
                    }
                    onClick={() => {
                      setOauthOptInAck(false);
                      void store.startChatGptOAuth?.();
                    }}
                  >
                    <ChatGptMarkIcon size={16} />
                    {store.chatgptOAuthWorking ? (
                      <span className="nex-siwc-label" role="status">
                        {t("settings.chatgptOAuthSigningIn")}
                      </span>
                    ) : (
                      <span className="nex-siwc-label">
                        {t("settings.chatgptOAuthSignIn")}
                      </span>
                    )}
                  </button>
                ) : null}
                {oauthConnected &&
                  oauthHasRefresh &&
                  store.refreshChatGptOAuth && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={oauthBusy}
                      onClick={() => void store.refreshChatGptOAuth?.()}
                    >
                      {t("settings.chatgptOAuthRefresh")}
                    </Button>
                  )}
                {(oauthConnected ||
                  oauthCleanupRequired ||
                  oauthReauthRequired) &&
                  store.disconnectChatGptOAuth && (
                    <Button
                      variant="quiet"
                      size="sm"
                      className="nex-provider-remove"
                      disabled={oauthBusy}
                      onClick={() => void store.disconnectChatGptOAuth?.()}
                    >
                      {oauthCleanupRequired
                        ? t("settings.chatgptOAuthRetryCleanup")
                        : t("settings.chatgptOAuthDisconnect")}
                    </Button>
                  )}
              </div>
            )}
          </div>
          <p className="nex-optin-notice" role="note">
            {t("settings.chatgptOAuthNotice")}
          </p>
          {oauthConnected ? (
            <p className="nex-settings-hint">
              {t("settings.chatgptOAuthActiveHint")}{" "}
              <a
                href={CHATGPT_MANAGE_USAGE_URL}
                rel="noreferrer noopener"
                className="nex-optin-link"
                onClick={(event) => {
                  event.preventDefault();
                  void openExternalUrl(CHATGPT_MANAGE_USAGE_URL).catch(
                    () => {}
                  );
                }}
              >
                {t("settings.chatgptOAuthManageUsage")}
              </a>
            </p>
          ) : oauthCleanupRequired ? (
            <p className="nex-settings-hint" role="status">
              {t("settings.chatgptOAuthCleanupHint")}
            </p>
          ) : oauthReauthRequired ? (
            <p className="nex-settings-hint" role="status">
              {t("settings.chatgptOAuthReauthHint")}
            </p>
          ) : oauthOtherInstance ? null : (
            <label className="nex-capabilities-check">
              <Checkbox
                checked={oauthOptInAck}
                disabled={oauthBusy}
                onCheckedChange={(checked) => setOauthOptInAck(checked)}
              />
              <span>{t("settings.chatgptOAuthOptInLabel")}</span>
            </label>
          )}
          {store.chatgptOAuthError && (
            <p
              id="nex-chatgpt-oauth-error"
              className="nex-settings-error nex-fade-in"
              role="alert"
            >
              {store.chatgptOAuthError.message}
            </p>
          )}
        </section>
      )}

      <ul className="nex-provider-list">
        {apiProviders.map(({ supported, credentialed, available }) => {
          const testRes = testResults[supported.name] ?? null;
          const isTesting = testingId === supported.name;
          return (
            <li key={supported.name} className="nex-provider-row">
              <div className="nex-provider-meta">
                <span className="nex-provider-name">
                  {supported.display_name}
                </span>
                {(available || credentialed) && (
                  <>
                    <span
                      className="nex-provider-dot is-ok"
                      aria-hidden="true"
                    />
                    <span className="sr-only">
                      {available
                        ? t("settings.connected")
                        : t("settings.credentialSaved")}
                    </span>
                  </>
                )}
              </div>

              <input
                className="nex-input nex-provider-key-input"
                type="password"
                autoComplete="new-password"
                placeholder={
                  credentialed
                    ? t("settings.apiKeyUpdatePh")
                    : t("settings.apiKeyPh")
                }
                aria-label={t("settings.apiKeyAria", {
                  name: supported.display_name,
                })}
                aria-describedby={
                  store.error ? "nex-settings-store-error" : undefined
                }
                value={draftKeys[supported.name] ?? ""}
                disabled={store.working}
                onChange={(event) =>
                  onDraftChange(supported.name, event.target.value)
                }
              />

              <div className="nex-provider-actions">
                <Button
                  variant={credentialed ? "secondary" : "primary"}
                  size="sm"
                  disabled={store.working || !draftKeys[supported.name]?.trim()}
                  onClick={() => onConnect(supported)}
                >
                  {credentialed ? t("settings.update") : t("settings.connect")}
                </Button>
                {credentialed && (
                  <>
                    <Button
                      variant="quiet"
                      size="sm"
                      disabled={store.working || isTesting}
                      aria-label={t("settings.localTestConnection")}
                      onClick={() => void handleTestProvider(supported.name)}
                    >
                      {isTesting ? "…" : t("settings.localTestConnection").split(" ")[0]}
                    </Button>
                    <IconButton
                      size="sm"
                      danger
                      tooltipPortal
                      label={t("settings.disconnect")}
                      disabled={store.working}
                      onClick={() => onDisconnect(supported)}
                    >
                      <TrashIcon size={16} />
                    </IconButton>
                  </>
                )}
              </div>

              {testRes && (
                <p
                  className={
                    "nex-provider-test-result" +
                    (testRes.ok ? " is-ok" : " is-error")
                  }
                  role={testRes.ok ? "status" : "alert"}
                >
                  {testRes.ok
                    ? `${testRes.latency_ms} ms · ${testRes.hint}`
                    : testRes.hint}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
