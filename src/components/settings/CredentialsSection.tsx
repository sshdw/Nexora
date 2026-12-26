//! Credentials section (`Stage 16 PR 06`: `#70`, `#72`, `#73`, `#75`).
//!
//! Aligns ChatGPT OAuth into the same horizontal grid as API providers, renders
//! accurate connection/discovery status indicators (never equating a saved key
//! with verified access), provides unified connection editing for legacy
//! `openai_compat`, and manages personal declarative custom connections
//! (`providers.json`) with add, edit, rename, delete, reload, and JSON import.

import { useEffect, useMemo, useRef, useState } from "react";

import {
  openExternalUrl,
  type CompatConfig,
  type CompatStatus,
  type SupportedProvider,
} from "../../lib/tauri";
import {
  CHATGPT_PLAN_PROVIDER,
  isLocalProvider,
  OPENAI_COMPAT_PROVIDER,
  type CompatConfigLoadProblem,
  type ProvidersStore,
} from "../../lib/useProviders";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import IconButton from "../IconButton";
import {
  ChatGptMarkIcon,
  ImportIcon,
  MoreHorizontalIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
} from "../icons";
import { Checkbox } from "../ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import ConnectionEditor, {
  ConnectionStatusIndicator,
} from "./ConnectionEditor";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings";

export interface CredentialsSectionProps {
  store: ProvidersStore;
  draftKeys: Record<string, string>;
  onDraftChange: (name: string, value: string) => void;
  onConnect: (definition: SupportedProvider) => void;
  onDisconnect: (definition: SupportedProvider) => void;
  compatFormConfig?: CompatConfig | null;
  compatFormStatus?: CompatStatus | null;
  compatScopePending?: boolean;
  compatConfigLoadProblem?: CompatConfigLoadProblem;
  onRetryCompatConfig?: () => void;
  providerScopeReadFailed?: boolean;
  onCompatEditorOpenChange?: (open: boolean) => void;
}

export default function CredentialsSection({
  store,
  draftKeys,
  onDraftChange,
  onConnect,
  onDisconnect,
  compatFormConfig,
  compatFormStatus,
  compatScopePending,
  compatConfigLoadProblem,
  onRetryCompatConfig,
  providerScopeReadFailed,
  onCompatEditorOpenChange,
}: CredentialsSectionProps) {
  const { t } = useStrings();
  const [oauthOptInAck, setOauthOptInAck] = useState(false);
  const [oauthMenuOpen, setOauthMenuOpen] = useState(false);
  const oauthMenuRef = useRef<HTMLDivElement | null>(null);

  // Unified Connection Editor state in Credentials.
  const [editingCompat, setEditingCompat] = useState(false);
  const [personalEditorTarget, setPersonalEditorTarget] = useState<
    null | "new" | string
  >(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importDraft, setImportDraft] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  // Clear scoped ChatGPT OAuth errors when leaving the Credentials section so
  // they never linger across tab/modal switches.
  const clearOAuthError = store.clearChatGptOAuthError;
  useEffect(() => {
    return () => {
      clearOAuthError?.();
      onCompatEditorOpenChange?.(false);
    };
  }, [clearOAuthError, onCompatEditorOpenChange]);

  const toggleCompatEditor = (nextOpen: boolean) => {
    setEditingCompat(nextOpen);
    onCompatEditorOpenChange?.(nextOpen);
  };

  const personalProviders = useMemo(
    () => store.personalProviders ?? [],
    [store.personalProviders]
  );
  const personalIds = useMemo(
    () => new Set(personalProviders.map((item) => item.id)),
    [personalProviders]
  );

  const apiProviders = store.providers.filter(
    ({ supported }) =>
      supported.name !== CHATGPT_PLAN_PROVIDER &&
      !isLocalProvider(supported.name) &&
      !personalIds.has(supported.name)
  );

  const oauthConnected = Boolean(store.chatgptOAuth?.connected);
  const oauthCleanupRequired =
    store.chatgptOAuth?.problem === "cleanup_required";
  const oauthReauthRequired =
    store.chatgptOAuth?.problem === "reauthorization_required";
  const oauthOtherInstance = store.chatgptOAuth?.problem === "other_instance";
  const oauthHasRefresh = Boolean(store.chatgptOAuth?.has_refresh_token);
  const oauthBusy = Boolean(store.chatgptOAuthWorking) || store.working;

  const editingPersonalConnection =
    personalEditorTarget && personalEditorTarget !== "new"
      ? (personalProviders.find((item) => item.id === personalEditorTarget) ??
        null)
      : null;

  const handleOAuthMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = oauthMenuRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitem"]:not([disabled])'
    );
    if (!items || items.length === 0) return;
    const list = Array.from(items);
    const currentIndex = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      list[(currentIndex + 1 + list.length) % list.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      list[(currentIndex - 1 + list.length) % list.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      list[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      list[list.length - 1]?.focus();
    }
  };

  const handleImportSubmit = async () => {
    if (!store.importPersonalProvidersJson || importing) return;
    const trimmed = importDraft.trim();
    if (!trimmed) {
      setImportError(t("settings.connEditorErrJsonEmpty"));
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      const result = await store.importPersonalProvidersJson(trimmed);
      if (!result.ok) {
        setImportError(result.error?.message ?? t("common.backendUnreachable"));
        return;
      }
      setImportDraft("");
      setImportOpen(false);
    } finally {
      setImporting(false);
    }
  };

  const showPersonalSection = Boolean(
    store.upsertPersonalProvider ||
      store.reloadPersonalProviders ||
      personalProviders.length > 0 ||
      store.personalProvidersLoadError
  );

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
          className="nex-oauth-block"
          aria-labelledby="chatgpt-oauth-heading"
        >
          <div className="nex-oauth-row">
            <div className="nex-provider-meta">
              <h4 id="chatgpt-oauth-heading" className="nex-provider-name">
                {t("settings.chatgptOAuthHeading")}
              </h4>
              {store.chatgptOAuthWorking ? (
                <span className="nex-provider-meta-sub" role="status">
                  <span
                    className="nex-provider-dot is-checking"
                    aria-hidden="true"
                  />
                  {t("settings.chatgptOAuthSigningIn")}
                </span>
              ) : oauthConnected ? (
                <span
                  className="nex-provider-meta-sub"
                  data-status="connected"
                >
                  <span
                    className="nex-provider-dot is-ok"
                    aria-hidden="true"
                  />
                  {t("settings.chatgptOAuthConnected")}
                </span>
              ) : oauthOtherInstance ||
                oauthCleanupRequired ||
                oauthReauthRequired ? (
                <span
                  className="nex-provider-meta-sub is-warn"
                  data-status={store.chatgptOAuth?.problem ?? "warn"}
                >
                  <span
                    className="nex-provider-dot is-warn"
                    aria-hidden="true"
                  />
                  {oauthOtherInstance
                    ? t("settings.chatgptOAuthOtherInstance")
                    : oauthCleanupRequired
                      ? t("settings.chatgptOAuthCleanupRequired")
                      : t("settings.chatgptOAuthReauthRequired")}
                </span>
              ) : null}
            </div>

            <div className="nex-oauth-middle">
              {oauthConnected ? (
                <p className="nex-oauth-summary">
                  {t("settings.chatgptOAuthSessionSummary")}
                </p>
              ) : oauthCleanupRequired ? (
                <p className="nex-oauth-summary" role="status">
                  {t("settings.chatgptOAuthCleanupHint")}
                </p>
              ) : oauthReauthRequired ? (
                <p className="nex-oauth-summary" role="status">
                  {t("settings.chatgptOAuthReauthHint")}
                </p>
              ) : oauthOtherInstance ? null : (
                <label className="nex-capabilities-check nex-oauth-optin-check">
                  <Checkbox
                    checked={oauthOptInAck}
                    disabled={oauthBusy}
                    onCheckedChange={(checked) => setOauthOptInAck(checked)}
                  />
                  <span>{t("settings.chatgptOAuthOptInLabel")}</span>
                </label>
              )}
            </div>

            <div className="nex-provider-actions nex-oauth-actions">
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
                <>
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
                      <span className="nex-siwc-label">
                        {store.chatgptOAuthWorking
                          ? t("settings.chatgptOAuthSigningIn")
                          : t("settings.chatgptOAuthSignIn")}
                      </span>
                    </button>
                  ) : null}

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

                  {oauthConnected && (
                    <Popover
                      open={oauthMenuOpen}
                      onOpenChange={setOauthMenuOpen}
                    >
                      <PopoverTrigger asChild>
                        <button
                          type="button"
                          className="nex-oauth-menu-trigger"
                          aria-label={t("settings.chatgptOAuthMoreActions")}
                          aria-haspopup="menu"
                          aria-expanded={oauthMenuOpen}
                          disabled={oauthBusy}
                        >
                          <MoreHorizontalIcon size={16} />
                        </button>
                      </PopoverTrigger>
                      <PopoverContent
                        align="end"
                        sideOffset={4}
                        className="nex-oauth-menu"
                        onOpenAutoFocus={(event) => {
                          event.preventDefault();
                          oauthMenuRef.current
                            ?.querySelector<HTMLElement>('[role="menuitem"]')
                            ?.focus();
                        }}
                      >
                        <div
                          ref={oauthMenuRef}
                          role="menu"
                          aria-label={t("settings.chatgptOAuthMoreActions")}
                          className="nex-oauth-menu-list"
                          onKeyDown={handleOAuthMenuKeyDown}
                        >
                          {oauthHasRefresh && store.refreshChatGptOAuth && (
                            <button
                              type="button"
                              role="menuitem"
                              className="nex-oauth-menu-item"
                              disabled={oauthBusy}
                              onClick={() => {
                                setOauthMenuOpen(false);
                                void store.refreshChatGptOAuth?.();
                              }}
                            >
                              <RefreshIcon size={16} />
                              <span>{t("settings.chatgptOAuthRefresh")}</span>
                            </button>
                          )}
                          <a
                            href={CHATGPT_MANAGE_USAGE_URL}
                            role="menuitem"
                            rel="noreferrer noopener"
                            className="nex-oauth-menu-item nex-oauth-menu-link"
                            onClick={(event) => {
                              event.preventDefault();
                              setOauthMenuOpen(false);
                              void openExternalUrl(
                                CHATGPT_MANAGE_USAGE_URL
                              ).catch(() => {});
                            }}
                          >
                            <span>{t("settings.chatgptOAuthManageUsage")}</span>
                          </a>
                          <div className="nex-oauth-menu-divider" />
                          <p className="nex-oauth-menu-note" role="note">
                            {t("settings.chatgptOAuthActiveHint")}{" "}
                            {t("settings.chatgptOAuthNotice")}
                          </p>
                        </div>
                      </PopoverContent>
                    </Popover>
                  )}
                </>
              )}
            </div>
          </div>

          {!oauthConnected && !oauthOtherInstance && (
            <p className="nex-optin-notice" role="note">
              {t("settings.chatgptOAuthNotice")}
            </p>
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
        {apiProviders.map((entry) => {
          const { supported, credentialed, discovery } = entry;
          const isCompat = supported.name === OPENAI_COMPAT_PROVIDER;
          const isTesting = entry.checking || discovery?.status === "checking";

          if (isCompat) {
            const compatEndpointUrl =
              compatFormConfig?.base_url?.trim() ||
              store.compatConfig?.base_url?.trim() ||
              "";
            const compatModel =
              compatFormConfig?.model?.trim() ||
              store.compatConfig?.model?.trim() ||
              "";
            const compatSummary = compatEndpointUrl
              ? compatModel
                ? `${compatEndpointUrl} · ${compatModel}`
                : compatEndpointUrl
              : store.compatStatus?.has_base_url
                ? t("settings.compatReady")
                : t("settings.compatEndpointUnset");

            return (
              <li
                key={supported.name}
                className="nex-provider-row nex-provider-row-compat"
              >
                <div className="nex-provider-meta">
                  <span className="nex-provider-name">
                    {supported.display_name}
                  </span>
                  <ConnectionStatusIndicator entry={entry} />
                </div>

                <div className="nex-conn-row-endpoint" title={compatSummary}>
                  <span className="nex-conn-row-url">{compatSummary}</span>
                </div>

                <div className="nex-provider-actions">
                  <Button
                    variant={editingCompat ? "secondary" : "primary"}
                    size="sm"
                    aria-expanded={editingCompat}
                    onClick={() => toggleCompatEditor(!editingCompat)}
                  >
                    {editingCompat
                      ? t("settings.customConnectionsClose")
                      : t("settings.customConnectionsConfigure")}
                  </Button>
                  {credentialed && (
                    <>
                      <Button
                        variant="quiet"
                        size="sm"
                        disabled={store.working || isTesting}
                        aria-label={t("settings.localTestConnection")}
                        onClick={() =>
                          void store.refreshModelMetadata(supported.name)
                        }
                      >
                        {isTesting ? "…" : t("settings.connEditorTest")}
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

                {editingCompat && (
                  <div className="nex-provider-row-editor">
                    <ConnectionEditor
                      mode="legacy_compat"
                      store={store}
                      compatFormConfig={compatFormConfig}
                      compatFormStatus={compatFormStatus}
                      compatScopePending={compatScopePending}
                      compatConfigLoadProblem={compatConfigLoadProblem}
                      onRetryCompatConfig={onRetryCompatConfig}
                      providerScopeReadFailed={providerScopeReadFailed}
                      draftKey={draftKeys[supported.name] ?? ""}
                      onDraftKeyChange={(val) =>
                        onDraftChange(supported.name, val)
                      }
                      onConnectKey={() => onConnect(supported)}
                      onDisconnectKey={() => onDisconnect(supported)}
                      showKeyControls
                      onClose={() => toggleCompatEditor(false)}
                    />
                  </div>
                )}
              </li>
            );
          }

          return (
            <li key={supported.name} className="nex-provider-row">
              <div className="nex-provider-meta">
                <span className="nex-provider-name">
                  {supported.display_name}
                </span>
                <ConnectionStatusIndicator entry={entry} />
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
                      onClick={() =>
                        void store.refreshModelMetadata(supported.name)
                      }
                    >
                      {isTesting
                        ? "…"
                        : t("settings.localTestConnection").split(" ")[0]}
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
            </li>
          );
        })}
      </ul>

      {showPersonalSection && (
        <section
          className="nex-custom-conn-section"
          aria-labelledby="custom-connections-heading"
        >
          <div className="nex-custom-conn-head">
            <div className="nex-settings-row-info">
              <h4
                id="custom-connections-heading"
                className="nex-settings-subsection-title"
              >
                {t("settings.customConnectionsHeading")}
              </h4>
              <p className="nex-settings-hint">
                {t("settings.customConnectionsHint")}
              </p>
            </div>
            <div className="nex-custom-conn-toolbar">
              {store.upsertPersonalProvider && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={store.personalProvidersSaving}
                  onClick={() => {
                    setImportOpen(false);
                    setPersonalEditorTarget((current) =>
                      current === "new" ? null : "new"
                    );
                  }}
                >
                  <PlusIcon size={16} />
                  {t("settings.customConnectionsAdd")}
                </Button>
              )}
              {store.reloadPersonalProviders && (
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={store.personalProvidersSaving}
                  onClick={() => void store.reloadPersonalProviders?.()}
                >
                  <RefreshIcon size={16} />
                  {t("settings.customConnectionsReload")}
                </Button>
              )}
              {store.importPersonalProvidersJson && (
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={store.personalProvidersSaving}
                  onClick={() => {
                    setPersonalEditorTarget(null);
                    setImportError(null);
                    setImportOpen((open) => !open);
                  }}
                >
                  <ImportIcon size={16} />
                  {t("settings.customConnectionsImport")}
                </Button>
              )}
            </div>
          </div>

          {store.personalProvidersLoadError && (
            <p className="nex-settings-error" role="alert">
              {store.personalProvidersLoadError.field
                ? `${store.personalProvidersLoadError.field}: ${store.personalProvidersLoadError.message}`
                : store.personalProvidersLoadError.message}
            </p>
          )}

          {importOpen && (
            <div className="nex-conn-import">
              <div className="nex-settings-field">
                <label
                  className="nex-settings-label"
                  htmlFor="personal-providers-json-import"
                >
                  {t("settings.customConnectionsImportTitle")}
                </label>
                <p className="nex-settings-hint">
                  {t("settings.customConnectionsImportHint")}
                </p>
                <textarea
                  id="personal-providers-json-import"
                  className="nex-input nex-conn-import-textarea"
                  rows={5}
                  value={importDraft}
                  placeholder={t("settings.customConnectionsImportPh")}
                  disabled={importing}
                  onChange={(event) => {
                    setImportDraft(event.target.value);
                    setImportError(null);
                  }}
                />
                {importError && (
                  <p className="nex-settings-error" role="alert">
                    {importError}
                  </p>
                )}
              </div>
              <div className="nex-capabilities-actions">
                <Button
                  variant="primary"
                  size="sm"
                  loading={importing}
                  disabled={importing}
                  onClick={() => void handleImportSubmit()}
                >
                  {t("settings.customConnectionsImportApply")}
                </Button>
                <Button
                  variant="quiet"
                  size="sm"
                  disabled={importing}
                  onClick={() => setImportOpen(false)}
                >
                  {t("settings.customConnectionsClose")}
                </Button>
              </div>
            </div>
          )}

          {personalEditorTarget === "new" && (
            <ConnectionEditor
              key="new"
              mode="personal"
              store={store}
              initialConnection={null}
              onSaved={() => setPersonalEditorTarget(null)}
              onClose={() => setPersonalEditorTarget(null)}
            />
          )}

          {personalProviders.length === 0 ? (
            <p className="nex-settings-hint">
              {t("settings.customConnectionsEmpty")}
            </p>
          ) : (
            <ul className="nex-custom-conn-list">
              {personalProviders.map((conn) => {
                const entry = store.providers.find(
                  (p) => p.supported.name === conn.id
                ) ?? {
                  supported: {
                    name: conn.id,
                    display_name: conn.name,
                    models: conn.models.map((m) => m.id),
                  },
                  configured: true,
                  credentialed: conn.has_credential,
                  available: conn.has_credential && !conn.requires_reconnect,
                  personalProvider: conn,
                };
                const isEditingThis = editingPersonalConnection?.id === conn.id;
                const isTesting = Boolean(
                  entry.checking || entry.discovery?.status === "checking"
                );
                return (
                  <li
                    key={conn.id}
                    className="nex-provider-row nex-custom-conn-row"
                    data-personal-provider={conn.id}
                  >
                    <div className="nex-provider-meta">
                      <span className="nex-provider-name">{conn.name}</span>
                      <ConnectionStatusIndicator entry={entry} />
                    </div>

                    <div
                      className="nex-conn-row-endpoint"
                      title={conn.effective_chat_url}
                    >
                      <span className="nex-conn-row-url">
                        {conn.effective_chat_url}
                      </span>
                      <span className="nex-conn-row-meta">
                        {conn.id}
                        {conn.models.length > 0
                          ? ` · ${conn.models[0]!.id}${conn.models.length > 1 ? ` +${conn.models.length - 1}` : ""}`
                          : ""}
                      </span>
                    </div>

                    <div className="nex-provider-actions">
                      <Button
                        variant={isEditingThis ? "secondary" : "quiet"}
                        size="sm"
                        aria-expanded={isEditingThis}
                        onClick={() =>
                          setPersonalEditorTarget(isEditingThis ? null : conn.id)
                        }
                      >
                        {isEditingThis
                          ? t("settings.customConnectionsClose")
                          : t("settings.customConnectionsEdit")}
                      </Button>
                      {entry.credentialed && !conn.requires_reconnect && (
                        <Button
                          variant="quiet"
                          size="sm"
                          disabled={store.working || isTesting}
                          onClick={() =>
                            void store.refreshModelMetadata(conn.id)
                          }
                        >
                          {isTesting ? "…" : t("settings.connEditorTest")}
                        </Button>
                      )}
                    </div>

                    {isEditingThis && (
                      <div className="nex-provider-row-editor">
                        <ConnectionEditor
                          key={conn.id}
                          mode="personal"
                          store={store}
                          initialConnection={conn}
                          onSaved={() => setPersonalEditorTarget(null)}
                          onDeleted={() => setPersonalEditorTarget(null)}
                          onClose={() => setPersonalEditorTarget(null)}
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
