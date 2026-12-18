//! Provider & model section (AC-208 split, per the review §3.1 plan — JSX
//! moved verbatim from `SettingsView.tsx`). The custom-model draft state and
//! the handlers stay in the parent so a section round trip preserves the
//! typed draft exactly as before the split.

import { useState } from "react";

import {
  testProviderConnection,
  type CompatConfig,
  type CompatStatus,
  type ConnectionModelCapabilities,
  type ConnectionTestResult,
  type ResolvedSettingEntry,
  type SettingScope,
  type SupportedProvider,
} from "../../lib/tauri";
import {
  CHATGPT_PLAN_PROVIDER,
  LOCAL_PROVIDER_DEFAULT_URLS,
  isLocalProvider,
  validateCompatBaseUrl,
  type CompatConfigLoadProblem,
  type LocalProviderId,
  type ProvidersStore,
} from "../../lib/useProviders";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import IconButton from "../IconButton";
import { RefreshIcon } from "../icons";
import { Checkbox } from "../ui/checkbox";
import { Select } from "../ui/select";
import CatalogCheckFeedback from "./CatalogCheckFeedback";
import SettingSourceBadge from "./SettingSourceBadge";

export interface ProviderSectionProps {
  store: ProvidersStore;
  compatContextKey?: string | null;
  showCompatEndpointEditor: boolean;
  compatFormConfig?: CompatConfig | null;
  compatFormStatus?: CompatStatus | null;
  compatScopePending?: boolean;
  compatConfigLoadProblem?: CompatConfigLoadProblem;
  onRetryCompatConfig?: () => void;
  providerScopeReadFailed?: boolean;
  providerScopeRetrying?: boolean;
  onRetryProviderScope?: () => void;
  selectedDefinition: SupportedProvider | null;
  selectedModels: string[];
  /** Persisted model when it is in the selected provider's offered list. */
  effectiveModel: string | null;
  selectedModelId: string | null;
  providerEditorKey: string;
  selectionSaving: boolean;
  /** Non-null means the Custom… option is active. */
  customActive: boolean;
  customValue: string;
  onProviderChange: (name: string) => void;
  onModelSelect: (value: string) => void;
  onCustomDraftChange: (value: string) => void;
  onCustomCommit: () => void;
  saveScope?: SettingScope;
  hasProjectWorkspace?: boolean;
  resolvedEntries?: Record<string, ResolvedSettingEntry> | null;
  onCapabilitySaved?: () => void;
  onScopeBlockedError?: (message: string) => void;
}

export default function ProviderSection({
  store,
  compatContextKey,
  showCompatEndpointEditor,
  compatFormConfig,
  compatFormStatus,
  compatScopePending,
  compatConfigLoadProblem,
  onRetryCompatConfig,
  providerScopeReadFailed = false,
  providerScopeRetrying = false,
  onRetryProviderScope,
  selectedDefinition,
  selectedModels,
  effectiveModel,
  selectedModelId,
  providerEditorKey,
  selectionSaving,
  customActive,
  customValue,
  onProviderChange,
  onModelSelect,
  onCustomDraftChange,
  onCustomCommit,
  saveScope = "personal",
  hasProjectWorkspace = true,
  resolvedEntries,
  onCapabilitySaved,
  onScopeBlockedError,
}: ProviderSectionProps) {
  const { t } = useStrings();
  // Draft custom IDs are not committed model choices. Resolve only the
  // displayed persisted pair, including the historical selected cache
  // when that cache itself belongs to this exact connection and model.
  const activeModelId = selectedModelId;
  const selectionEntry = (key: "provider.selected" | "provider.model") => {
    const entry = resolvedEntries?.[key];
    return saveScope === "personal" &&
      (entry?.source === "project" || entry?.source === "session") ? undefined : entry;
  };
  const matchesRoute = (cap: ConnectionModelCapabilities) =>
    cap.connection_id === selectedDefinition?.name && cap.model_id === activeModelId;
  const cached = store.selectedCapabilities;
  const activeCapabilities = selectedDefinition && activeModelId
    ? store.capabilities?.find(matchesRoute) ?? (cached && matchesRoute(cached) ? cached : null)
    : null;

  const catalogCheck = selectedDefinition?.fixed_catalog_route
    ? store.catalogChecks?.[selectedDefinition.name]
    : undefined;
  const renderMetadataRefresh = (compact = false) =>
    selectedDefinition && selectedDefinition.name !== CHATGPT_PLAN_PROVIDER && (
      <>
        <Button
          variant="quiet"
          size={compact ? "sm" : undefined}
          disabled={store.working || catalogCheck === "pending"}
          onClick={() => void store.refreshModelMetadata(selectedDefinition.name)}
        >
          {t("settings.capabilitiesRefreshMeta")}
        </Button>
        <CatalogCheckFeedback
          check={catalogCheck}
          observation={store.catalogObservations?.[selectedDefinition.name]}
        />
      </>
    );

  const capabilityKey = JSON.stringify([providerEditorKey, activeModelId]);
  const [capabilityDraft, setCapabilityDraft] = useState<{
    key: string;
    source: ConnectionModelCapabilities;
    fields: {
      context: string;
      efforts: string[];
      thinking: boolean;
      tools: boolean;
      attachments: boolean;
    };
  } | null>(null);
  // Recompute from the exact snapshot whenever either the route or evidence
  // changes. There is no effect or render that can show another route's edits.
  const detectedValues = {
    context: String(activeCapabilities?.context_window ?? ""),
    efforts: activeCapabilities?.supported_efforts ?? [],
    thinking: activeCapabilities?.supports_thinking ?? false,
    tools: activeCapabilities?.supports_tools ?? false,
    attachments: activeCapabilities?.supports_attachments ?? false,
  };
  const initialFields = (draft: typeof capabilityDraft) =>
    draft?.key === capabilityKey && draft.source === activeCapabilities
      ? draft.fields : detectedValues;
  const ctxDraft = initialFields(capabilityDraft);
  const updateCapabilityDraft = (change:
    Partial<typeof detectedValues> | ((current: typeof detectedValues) => Partial<typeof detectedValues>)
  ) => {
    if (!activeCapabilities) return;
    setCapabilityDraft((prior) => {
      const current = initialFields(prior);
      return {
        key: capabilityKey,
        source: activeCapabilities,
        fields: { ...current, ...(typeof change === "function" ? change(current) : change) },
      };
    });
  };

  const isCompat = selectedDefinition?.name === "openai_compat";
  const isPlan = selectedDefinition?.name === CHATGPT_PLAN_PROVIDER;
  const isLocalSelected = isLocalProvider(selectedDefinition?.name);
  const localProviders = store.providers.filter(
    (entry): entry is typeof entry & { supported: SupportedProvider & { name: LocalProviderId } } =>
      isLocalProvider(entry.supported.name)
  );
  const [localUrlDrafts, setLocalUrlDrafts] = useState<
    Partial<Record<LocalProviderId, string>>
  >({});
  const [localTestingId, setLocalTestingId] = useState<LocalProviderId | null>(
    null
  );
  const [localRefreshingId, setLocalRefreshingId] =
    useState<LocalProviderId | null>(null);
  const [localTestResults, setLocalTestResults] = useState<
    Partial<Record<LocalProviderId, ConnectionTestResult>>
  >({});
  const toggleEffort = (level: string) => updateCapabilityDraft((draft) => ({
    efforts: draft.efforts.includes(level)
      ? draft.efforts.filter((item) => item !== level)
      : [...draft.efforts, level],
  }));

  const handleSaveOverride = async () => {
    if (selectionSaving || !selectedDefinition || !activeModelId ||
        !activeCapabilities || !store.setCapabilityOverride) {
      return;
    }
    if (saveScope === "project" && !hasProjectWorkspace) {
      onScopeBlockedError?.(t("settings.capabilitiesScopeMissingWorkspace"));
      return;
    }
    const parsedCtx = Number.parseInt(ctxDraft.context.trim(), 10);
    const updated = await store.setCapabilityOverride(
      selectedDefinition.name,
      activeModelId,
      {
        context_window:
          Number.isFinite(parsedCtx) && parsedCtx > 0 ? parsedCtx : null,
        supported_efforts: ctxDraft.efforts,
        supports_thinking: ctxDraft.thinking,
        supports_tools: ctxDraft.tools,
        supports_attachments: ctxDraft.attachments,
      },
      saveScope
    );
    if (updated) onCapabilitySaved?.();
  };

  const handleClearOverride = async () => {
    if (selectionSaving || !selectedDefinition || !activeModelId || !activeCapabilities) {
      return;
    }
    if (saveScope === "project" && !hasProjectWorkspace) {
      onScopeBlockedError?.(t("settings.capabilitiesScopeMissingWorkspace"));
      return;
    }
    const clearFn =
      store.clearCapabilityOverride ??
      (store.setCapabilityOverride
        ? (conn: string, mod: string, scope?: SettingScope) =>
            store.setCapabilityOverride(conn, mod, null, scope)
        : null);
    if (!clearFn) return;
    const updated = await clearFn(
      selectedDefinition.name,
      activeModelId,
      saveScope
    );
    if (updated) onCapabilitySaved?.();
  };

  const getLocalEndpointValue = (id: LocalProviderId): string => {
    if (localUrlDrafts[id] !== undefined) return localUrlDrafts[id];
    return store.localEndpoints?.[id] ?? LOCAL_PROVIDER_DEFAULT_URLS[id];
  };

  const handleSaveLocalEndpoint = async (
    id: LocalProviderId
  ): Promise<boolean> => {
    const raw = getLocalEndpointValue(id).trim();
    if (raw !== "" && validateCompatBaseUrl(raw) !== null) return false;
    if (!store.saveLocalEndpoint) return true;
    const saved = await store.saveLocalEndpoint(id, raw);
    if (saved) {
      setLocalUrlDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    return saved;
  };

  const handleTestLocal = async (id: LocalProviderId) => {
    const raw = getLocalEndpointValue(id).trim();
    if (raw !== "" && validateCompatBaseUrl(raw) !== null) return;
    setLocalTestingId(id);
    try {
      if (localUrlDrafts[id] !== undefined && store.saveLocalEndpoint) {
        await handleSaveLocalEndpoint(id);
      }
      const result = store.testLocalConnection
        ? await store.testLocalConnection(id, raw || null)
        : await testProviderConnection(id, raw || null);
      setLocalTestResults((prev) => ({ ...prev, [id]: result }));
    } catch {
      setLocalTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          latency_ms: 0,
          discovered_count: 0,
          category: "http_error",
          hint: t("common.backendUnreachable"),
        },
      }));
    } finally {
      setLocalTestingId((current) => (current === id ? null : current));
    }
  };

  const handleRefreshLocal = async (id: LocalProviderId) => {
    const raw = getLocalEndpointValue(id).trim();
    if (raw !== "" && validateCompatBaseUrl(raw) !== null) return;
    setLocalRefreshingId(id);
    try {
      if (localUrlDrafts[id] !== undefined && store.saveLocalEndpoint) {
        const saved = await handleSaveLocalEndpoint(id);
        if (!saved) return;
      }
      await store.refreshModelMetadata(id);
    } finally {
      setLocalRefreshingId((current) => (current === id ? null : current));
    }
  };

  const provenanceLabel = (
    p: ConnectionModelCapabilities["provenance"]
  ): string => {
    switch (p) {
      case "manual_override":
        return t("conv.provenance.manual_override");
      case "api_metadata":
        return t("conv.provenance.api_metadata");
      case "built_in_catalog":
        return t("conv.provenance.built_in_catalog");
      default:
        return t("conv.provenance.unknown");
    }
  };
  return (
    <section
      className="nex-settings-section"
      aria-labelledby="selection-heading"
    >
      <div className="nex-settings-section-head">
        <h3 id="selection-heading" className="nex-settings-heading">
          {t("settings.sectionProvider")}
        </h3>
        <p className="nex-settings-hint">{t("settings.providerHint")}</p>
        <p className="nex-settings-hint">{t("settings.providerStaleHint")}</p>
        {providerScopeReadFailed && (
          <>
            <p className="nex-settings-error" role="alert">{t("settings.providerScopeLoadFailed")}</p>
            {onRetryProviderScope && (
              <Button variant="secondary" disabled={providerScopeRetrying} onClick={onRetryProviderScope}>
                {t(providerScopeRetrying ? "common.loading" : "common.retry")}
              </Button>
            )}
          </>
        )}
      </div>

      <div className="nex-settings-group">
        <div className="nex-settings-row">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <label className="nex-settings-row-title" htmlFor="provider-select">
                {t("settings.providerLabel")}
              </label>
              <SettingSourceBadge entry={selectionEntry("provider.selected")} />
            </div>
          </div>
          <div className="nex-settings-row-control nex-settings-select-wide">
            <Select
              id="provider-select"
              disabled={selectionSaving}
              value={selectedDefinition?.name ?? ""}
              placeholder={t("settings.selectProvider")}
              options={[
                {
                  value: "",
                  label: t("settings.selectProvider"),
                  disabled: true,
                },
                ...store.providers.map(({ supported, available }) => ({
                  value: supported.name,
                  label: `${supported.display_name}${
                    available
                      ? t("settings.readySuffix")
                      : t("settings.notConnectedSuffix")
                  }`,
                })),
              ]}
              onChange={onProviderChange}
            />
          </div>
        </div>

        <div className="nex-settings-row">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <label className="nex-settings-row-title" htmlFor="model-select">
                {t("settings.modelLabel")}
              </label>
              <SettingSourceBadge entry={selectionEntry("provider.model")} />
            </div>
            {!isPlan &&
              selectedDefinition &&
              !(activeModelId && activeCapabilities) && (
                <div className="nex-capabilities-actions">
                  {renderMetadataRefresh(true)}
                </div>
              )}
          </div>
          <div className="nex-settings-row-control nex-settings-select-wide">
            <Select
              id="model-select"
              value={
                !isPlan && customActive
                  ? "__custom__"
                  : (effectiveModel ?? "")
              }
              placeholder={t("conv.modelNone")}
              disabled={selectionSaving || selectedModels.length === 0}
              options={[
                ...(selectedModels.length === 0
                  ? [
                      {
                        value: "",
                        label: isLocalSelected
                          ? t("settings.localNoModelsYet")
                          : isCompat
                            ? t("settings.compatNoModelsYet")
                            : t("settings.selectProviderFirst"),
                      },
                    ]
                  : []),
                ...selectedModels.map((model) => ({
                  value: model,
                  label:
                    (isPlan &&
                      store.chatgptOAuth?.models?.find(
                        (item) => item.slug === model
                      )?.display_name) ||
                    model,
                })),
                ...(!isPlan && selectedModels.length > 0
                  ? [{ value: "__custom__", label: t("settings.customOpt") }]
                  : []),
              ]}
              onChange={onModelSelect}
            />
          </div>
        </div>

        {!isPlan && customActive && selectedModels.length > 0 && (
          <div className="nex-settings-row">
            <div className="nex-settings-row-info">
              <label className="nex-settings-row-title" htmlFor="model-custom">
                {t("settings.customModelLabel")}
              </label>
              <p className="nex-settings-row-desc">
                {t("settings.customModelHint")}
              </p>
            </div>
            <div className="nex-settings-row-control nex-settings-select-wide">
              <input
                id="model-custom"
                className="nex-input"
                type="text"
                value={customValue}
                disabled={selectionSaving}
                placeholder={t("settings.customModelPh")}
                onChange={(event) => onCustomDraftChange(event.target.value)}
                onBlur={onCustomCommit}
                onKeyDown={(event) => {
                  // shortcut:settings.custom-model-commit.
                  if (event.key === "Enter") onCustomCommit();
                }}
              />
            </div>
          </div>
        )}
      </div>

      {isPlan && store.chatgptOAuth?.connected && (
        <p className="nex-optin-notice" role="status">
          {t("settings.chatgptOAuthProviderNote")}
        </p>
      )}

      {showCompatEndpointEditor && (
        // Only the scope-bound editor should reset when its ownership changes.
        <CompatEndpointEditor
          key={compatContextKey ?? undefined}
          store={store}
          compatFormConfig={compatFormConfig}
          compatFormStatus={compatFormStatus}
          compatScopePending={compatScopePending}
          compatConfigLoadProblem={compatConfigLoadProblem}
          onRetryCompatConfig={onRetryCompatConfig}
          providerScopeReadFailed={providerScopeReadFailed}
        />
      )}

      {selectedDefinition && activeModelId && !activeCapabilities && (
        <p className="nex-settings-hint" role="status">{t("settings.capabilitiesUnknown")}</p>
      )}

      {selectedDefinition && activeModelId && activeCapabilities && (
        <details className="nex-settings-details nex-capabilities-details">
          <summary>{t("settings.capabilitiesHeading")}</summary>
          <div className="nex-capabilities-panel">
            <div className="nex-capabilities-meta">
              <span className="nex-settings-hint">
                {t("settings.capabilitiesProvenance", {
                  source: provenanceLabel(activeCapabilities.provenance),
                })}
              </span>
              <SettingSourceBadge
                entry={resolvedEntries?.["provider.capability_overrides"]}
              />
              {renderMetadataRefresh()}
            </div>

            <div className="nex-settings-field">
              <label
                className="nex-settings-label"
                htmlFor="cap-context-window"
              >
                {t("settings.capabilitiesContext")}
              </label>
              <input
                id="cap-context-window"
                className="nex-input"
                type="number"
                min={1}
                value={ctxDraft.context}
                onChange={(e) => updateCapabilityDraft({ context: e.target.value })}
              />
            </div>

            <div className="nex-settings-field">
              <span className="nex-settings-label">
                {t("settings.capabilitiesEfforts")}
              </span>
              <div className="nex-capabilities-efforts">
                {(["low", "medium", "high", "xhigh"] as const).map((level) => (
                  <label key={level} className="nex-capabilities-check">
                    <Checkbox
                      checked={ctxDraft.efforts.includes(level)}
                      onCheckedChange={() => toggleEffort(level)}
                    />
                    <span>{level}</span>
                  </label>
                ))}
              </div>
            </div>

            <div className="nex-capabilities-toggles">
              <label className="nex-capabilities-check">
                <Checkbox
                  checked={ctxDraft.thinking}
                  onCheckedChange={(value) => updateCapabilityDraft({ thinking: value })}
                />
                <span>{t("settings.capabilitiesThinking")}</span>
              </label>
              <label className="nex-capabilities-check">
                <Checkbox
                  checked={ctxDraft.tools}
                  onCheckedChange={(value) => updateCapabilityDraft({ tools: value })}
                />
                <span>{t("settings.capabilitiesTools")}</span>
              </label>
              <label className="nex-capabilities-check">
                <Checkbox
                  checked={ctxDraft.attachments}
                  onCheckedChange={(value) => updateCapabilityDraft({ attachments: value })}
                />
                <span>{t("settings.capabilitiesAttachments")}</span>
              </label>
            </div>

            <div className="nex-capabilities-actions">
              <Button
                variant="secondary"
                disabled={selectionSaving}
                onClick={() => void handleSaveOverride()}
              >
                {t("settings.capabilitiesSaveOverride")}
              </Button>
              {activeCapabilities.has_manual_override && (
                <Button
                  variant="quiet"
                  disabled={selectionSaving}
                  onClick={() => void handleClearOverride()}
                >
                  {t("settings.capabilitiesClearOverride")}
                </Button>
              )}
            </div>
          </div>
        </details>
      )}

      {localProviders.length > 0 && (
        <section
          className="nex-local-runtimes-card"
          aria-labelledby="local-runtimes-heading"
        >
          <div className="nex-optin-header">
            <h4 id="local-runtimes-heading" className="nex-settings-label">
              {t("settings.localRuntimesHeading")}
            </h4>
            <span className="nex-tag">{t("settings.localKeylessBadge")}</span>
          </div>
          <p className="nex-settings-hint">{t("settings.localRuntimesHint")}</p>

          <ul className="nex-local-runtime-list">
            {localProviders.map(({ supported }) => {
              const id = supported.name;
              const draftUrl = getLocalEndpointValue(id);
              const trimmedUrl = draftUrl.trim();
              const urlErr =
                trimmedUrl !== "" ? validateCompatBaseUrl(trimmedUrl) : null;
              const storedUrl =
                store.localEndpoints?.[id] ?? LOCAL_PROVIDER_DEFAULT_URLS[id];
              const isDirty =
                localUrlDrafts[id] !== undefined &&
                trimmedUrl !== storedUrl.trim();
              const testRes = localTestResults[id] ?? null;
              const discoveredCount = (store.capabilities ?? []).filter(
                (cap) => cap.connection_id === id
              ).length;
              const isTesting = localTestingId === id;
              const isRefreshing = localRefreshingId === id;
              const isConnected = Boolean(
                testRes?.ok || (!testRes && discoveredCount > 0)
              );

              return (
                <li
                  key={id}
                  className="nex-local-runtime-row"
                  data-local-provider={id}
                >
                  <div className="nex-local-runtime-meta">
                    <div className="nex-provider-meta">
                      <span className="nex-provider-name">
                        {supported.display_name}
                      </span>
                      {isConnected && (
                        <span
                          className="nex-provider-dot is-ok"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    {discoveredCount > 0 && (
                      <span className="nex-local-runtime-count">
                        {t("settings.localDiscoveredSummary", {
                          count: discoveredCount,
                        })}
                      </span>
                    )}
                  </div>

                  <input
                    id={`local-endpoint-${id}`}
                    className="nex-input nex-local-runtime-input"
                    type="url"
                    value={draftUrl}
                    placeholder={
                      LOCAL_PROVIDER_DEFAULT_URLS[id] ||
                      t("settings.localEndpointPh")
                    }
                    aria-label={t("settings.localEndpointLabel", {
                      name: supported.display_name,
                    })}
                    onChange={(event) =>
                      setLocalUrlDrafts((prev) => ({
                        ...prev,
                        [id]: event.target.value,
                      }))
                    }
                  />

                  <div className="nex-local-runtime-actions">
                    {isDirty && store.saveLocalEndpoint && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={urlErr !== null || isTesting || isRefreshing}
                        onClick={() => void handleSaveLocalEndpoint(id)}
                      >
                        {t("settings.localSaveEndpoint")}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={urlErr !== null || isTesting || isRefreshing}
                      aria-label={t("settings.localTestConnection")}
                      onClick={() => void handleTestLocal(id)}
                    >
                      {isTesting
                        ? t("settings.localTesting")
                        : t("settings.localTestConnection").split(" ")[0]}
                    </Button>
                    <IconButton
                      size="sm"
                      tooltipPortal
                      label={t("settings.localRefreshModels")}
                      disabled={urlErr !== null || isTesting || isRefreshing}
                      onClick={() => void handleRefreshLocal(id)}
                    >
                      <RefreshIcon size={16} />
                    </IconButton>
                  </div>

                  {urlErr && (
                    <p
                      className="nex-local-runtime-result is-error"
                      role="alert"
                    >
                      {t(urlErr)}
                    </p>
                  )}

                  {testRes && (
                    <p
                      className={
                        "nex-local-runtime-result" +
                        (testRes.ok ? " is-ok" : " is-error")
                      }
                      role={testRes.ok ? "status" : "alert"}
                    >
                      <span>
                        {t("settings.localLatencyCount", {
                          latency: testRes.latency_ms,
                          count: testRes.discovered_count,
                        })}
                      </span>
                      {" — "}
                      <span>{testRes.hint}</span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </section>
  );
}

type CompatEndpointEditorProps = Pick<
  ProviderSectionProps,
  | "store"
  | "compatFormConfig"
  | "compatFormStatus"
  | "compatScopePending"
  | "compatConfigLoadProblem"
  | "onRetryCompatConfig"
  | "providerScopeReadFailed"
>;

function CompatEndpointEditor({
  store,
  compatFormConfig = store.compatConfig,
  compatFormStatus = store.compatStatus,
  compatScopePending = false,
  compatConfigLoadProblem,
  onRetryCompatConfig,
  providerScopeReadFailed,
}: CompatEndpointEditorProps) {
  const { t } = useStrings();
  const [compatDraft, setCompatDraft] = useState<{
    baseUrl?: string;
    model?: string;
    organization?: string;
    supportsTools?: boolean;
  }>({});
  const [compatSubmitted, setCompatSubmitted] = useState(false);

  // A newly loaded config fills only pristine fields. Never copy it into
  // input state after the user has started editing.
  const compatBaseUrl = compatDraft.baseUrl ?? compatFormConfig?.base_url ?? "";
  const compatModel = compatDraft.model ?? compatFormConfig?.model ?? "";
  const compatOrg = compatDraft.organization ?? compatFormConfig?.organization ?? "";
  const compatSupportsTools = compatDraft.supportsTools ?? compatFormConfig?.supports_tools ?? true;

  const compatUrlError = validateCompatBaseUrl(compatBaseUrl);
  const compatModelError =
    compatModel.trim() === ""
      ? ("settings.compatErrMissingModel" as const)
      : null;
  const showCompatUrlError =
    compatUrlError !== null && (compatSubmitted || compatBaseUrl.trim() !== "");

  const updateCompatDraft = (update: typeof compatDraft) => {
    if (!compatScopePending) {
      setCompatDraft((current) => ({ ...current, ...update }));
    }
  };

  const handleSaveCompat = () => {
    const currentConfig = compatFormConfig;
    if (compatScopePending || !currentConfig || store.compatSaving) return;
    setCompatSubmitted(true);
    if (compatUrlError || compatModelError || !store.saveCompatConfig) {
      return;
    }
    const submittedDraft = compatDraft;
    void store.saveCompatConfig({
      ...currentConfig,
      base_url: compatBaseUrl.trim(),
      model: compatModel.trim(),
      organization: compatDraft.organization === undefined
        ? currentConfig.organization
        : compatOrg.trim() || null,
      supports_tools: compatSupportsTools,
    }).then((saved) => {
      if (!saved) return;
      setCompatDraft((current) => current === submittedDraft ? {} : current);
      setCompatSubmitted(false);
    });
  };

  return (
    <div className="nex-settings-details">
      <div className="nex-capabilities-panel">
        <h4 className="nex-settings-label">
          {t("settings.compatHeading")}
        </h4>
        {((compatScopePending && !providerScopeReadFailed) ||
          (onRetryCompatConfig && !compatFormConfig && !compatConfigLoadProblem)) && (
          <p className="nex-settings-hint" role="status">{t("common.loading")}</p>
        )}
        {compatConfigLoadProblem && (
          <>
            <p className="nex-settings-error" role="alert">
              {t(compatConfigLoadProblem === "invalidStoredData"
                ? "settings.compatLoadInvalid"
                : "settings.compatLoadFailed")}
            </p>
            {onRetryCompatConfig && (
              <Button variant="secondary" onClick={onRetryCompatConfig}>
                {t("common.retry")}
              </Button>
            )}
          </>
        )}
        {compatFormStatus && (
          <p className="nex-settings-hint">
            {compatFormStatus.ready
              ? t("settings.compatReady")
              : t("settings.compatNotReady")}
          </p>
        )}
        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor="compat-base-url">
            {t("settings.compatBaseUrl")}
          </label>
          <input
            id="compat-base-url"
            className="nex-input"
            type="url"
            value={compatBaseUrl}
            placeholder={t("settings.compatBaseUrlPh")}
            disabled={compatScopePending}
            onChange={(event) => updateCompatDraft({ baseUrl: event.target.value })}
          />
          {showCompatUrlError ? (
            <p className="nex-settings-error" role="alert">
              {t(compatUrlError)}
            </p>
          ) : (
            <p className="nex-settings-hint">
              {t("settings.compatBaseUrlHint")}
            </p>
          )}
        </div>

        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor="compat-model">
            {t("settings.compatModel")}
          </label>
          <input
            id="compat-model"
            className="nex-input"
            type="text"
            value={compatModel}
            placeholder={t("settings.compatModelPh")}
            disabled={compatScopePending}
            onChange={(event) => updateCompatDraft({ model: event.target.value })}
          />
          {compatSubmitted && compatModelError && (
            <p className="nex-settings-error" role="alert">
              {t(compatModelError)}
            </p>
          )}
        </div>

        <div className="nex-settings-field">
          <label
            className="nex-settings-label"
            htmlFor="compat-organization"
          >
            {t("settings.compatOrganization")}
          </label>
          <input
            id="compat-organization"
            className="nex-input"
            type="text"
            value={compatOrg}
            placeholder={t("settings.compatOrganizationPh")}
            disabled={compatScopePending}
            onChange={(event) => updateCompatDraft({ organization: event.target.value })}
          />
        </div>

        <div className="nex-settings-field">
          <label className="nex-capabilities-check">
            <Checkbox
              id="compat-supports-tools"
              checked={compatSupportsTools}
              disabled={compatScopePending}
              onCheckedChange={(supportsTools) => updateCompatDraft({ supportsTools })}
            />
            <span>{t("settings.compatSupportsTools")}</span>
          </label>
        </div>

        <div className="nex-capabilities-actions">
          <Button
            variant="secondary"
            disabled={compatScopePending || store.compatSaving || !compatFormConfig}
            onClick={handleSaveCompat}
          >
            {store.compatSaving
              ? t("settings.compatSaving")
              : t("settings.compatSave")}
          </Button>
        </div>
      </div>
    </div>
  );
}
