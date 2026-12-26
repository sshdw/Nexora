//! Unified Connection Editor (`Stage 16 PR 06`: `#70`, `#72`, `#73`).
//!
//! Accessible from BOTH `Credentials` and `Provider & model`. Supports:
//! - Personal declarative multi-provider connections (`providers.json`, PR 05)
//!   with explicit `Base URL` vs `Full URL` endpoint mode, live secret-free
//!   destination preview via `previewPersonalProviderEndpoint`, manual +
//!   discovered models, and destination-validated API key provisioning.
//! - Legacy `openai_compat` connections preserving exact full-URL semantics
//!   (`openai.rs:283-289`) while showing effective destination, model, and
//!   credential status in one unified flow.

import { useEffect, useId, useMemo, useRef, useState } from "react";

import type {
  CompatConfig,
  CompatStatus,
  EndpointMode,
  PersonalEndpointPreview,
  PersonalModelSpec,
  PersonalProviderView,
} from "../../lib/tauri";
import {
  computeLocalEndpointPreview,
  OPENAI_COMPAT_PROVIDER,
  providerStatusLabel,
  providerStatusTone,
  validateCompatBaseUrl,
  type CompatConfigLoadProblem,
  type ProvidersStore,
  type ProviderStatus,
} from "../../lib/useProviders";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import IconButton from "../IconButton";
import { CloseIcon, RefreshIcon, TrashIcon } from "../icons";
import SegmentedGroup from "../SegmentedGroup";
import { Checkbox } from "../ui/checkbox";

const CONNECTION_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;

/** Derive a safe candidate connection ID slug from a display name. */
export function slugifyConnectionId(displayName: string): string {
  const slug = displayName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 64);
  return slug;
}

/** Parse comma- or newline-separated manual model IDs into deduplicated specs. */
export function parseManualModelSpecs(raw: string): PersonalModelSpec[] {
  const seen = new Set<string>();
  const specs: PersonalModelSpec[] = [];
  for (const token of raw.split(/[\r\n,]+/)) {
    const id = token.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    specs.push({ id });
  }
  return specs;
}

export interface ConnectionStatusIndicatorProps {
  entry: ProviderStatus;
  /** Set `false` inside editors that own their own loading `role="status"` slot. */
  asStatusRole?: boolean;
  className?: string;
}

/** Accurate ten-state + stale + reconnect auth/discovery status indicator.
 *  Never paints `.is-ok` for a merely saved key, public catalog, or stale state. */
export function ConnectionStatusIndicator({
  entry,
  asStatusRole = true,
  className = "",
}: ConnectionStatusIndicatorProps) {
  const { t } = useStrings();
  const tone = providerStatusTone(entry);
  const label = providerStatusLabel(entry, t);
  const resolvedStatus = entry.checking
    ? "checking"
    : entry.personalProvider?.requires_reconnect ||
        entry.discovery?.origin_requires_reconnect
      ? "reconnect_required"
      : (entry.discovery?.authorization_failure ??
        entry.discovery?.status ??
        (entry.credentialed ? "saved" : "no_credentials"));

  const dotClass =
    tone === "verified"
      ? "nex-provider-dot is-ok"
      : tone === "checking"
        ? "nex-provider-dot is-checking"
        : tone === "saved"
          ? "nex-provider-dot is-neutral"
          : tone === "warn"
            ? "nex-provider-dot is-warn"
            : tone === "error"
              ? "nex-provider-dot is-err"
              : null;

  const textClass = [
    "nex-provider-meta-sub",
    tone === "warn" ? "is-warn" : "",
    tone === "error" ? "is-err" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span
      className={textClass}
      role={asStatusRole ? "status" : undefined}
      data-status={resolvedStatus}
      data-tone={tone}
      data-stale={entry.discovery?.is_stale ? "true" : undefined}
    >
      {dotClass && <span className={dotClass} aria-hidden="true" />}
      {label}
    </span>
  );
}

export interface PersonalConnectionEditorProps {
  mode: "personal";
  store: ProvidersStore;
  /** Existing connection to edit, or `null`/`undefined` to create a new one. */
  initialConnection?: PersonalProviderView | null;
  onSaved?: (savedId: string) => void;
  onDeleted?: (deletedId: string) => void;
  onClose?: () => void;
}

export interface LegacyCompatEditorProps {
  mode: "legacy_compat";
  store: ProvidersStore;
  compatFormConfig?: CompatConfig | null;
  compatFormStatus?: CompatStatus | null;
  compatScopePending?: boolean;
  compatConfigLoadProblem?: CompatConfigLoadProblem;
  onRetryCompatConfig?: () => void;
  providerScopeReadFailed?: boolean;
  draftKey?: string;
  onDraftKeyChange?: (value: string) => void;
  onConnectKey?: () => void;
  onDisconnectKey?: () => void;
  showKeyControls?: boolean;
  onClose?: () => void;
}

export type ConnectionEditorProps =
  | PersonalConnectionEditorProps
  | LegacyCompatEditorProps;

export default function ConnectionEditor(props: ConnectionEditorProps) {
  if (props.mode === "legacy_compat") {
    return <LegacyCompatConnectionEditor {...props} />;
  }
  return <PersonalConnectionEditor {...props} />;
}

function DestinationPreviewBox({
  baseUrl,
  preview,
  loading,
}: {
  baseUrl: string;
  preview: PersonalEndpointPreview | null;
  loading?: boolean;
}) {
  const { t } = useStrings();
  const trimmed = baseUrl.trim();
  const hasUrl = trimmed.length > 0;

  return (
    <div
      className="nex-conn-preview"
      aria-live="polite"
      data-valid={preview ? String(preview.valid) : "empty"}
    >
      <div className="nex-conn-preview-head">
        <span className="nex-conn-preview-title">
          {t("settings.connEditorPreviewLabel")}
        </span>
        {preview?.valid && preview.is_loopback && (
          <span className="nex-tag">{t("settings.connEditorPreviewLoopback")}</span>
        )}
      </div>

      {!hasUrl ? (
        <p className="nex-conn-preview-empty">
          {t("settings.connEditorPreviewEmpty")}
        </p>
      ) : preview && !preview.valid ? (
        <p className="nex-settings-error nex-conn-preview-error" role="alert">
          {preview.error?.message ?? t("settings.compatErrInvalidUrl")}
        </p>
      ) : preview?.valid ? (
        <dl className="nex-conn-preview-list">
          <div className="nex-conn-preview-item">
            <dt className="nex-conn-preview-key">
              {t("settings.connEditorPreviewChat")}
            </dt>
            <dd className="nex-conn-preview-val" data-preview-field="chat">
              {preview.effective_chat_url}
            </dd>
          </div>
          <div className="nex-conn-preview-item">
            <dt className="nex-conn-preview-key">
              {t("settings.connEditorPreviewModels")}
            </dt>
            <dd className="nex-conn-preview-val" data-preview-field="models">
              {preview.effective_models_url ?? (
                <span className="nex-conn-preview-muted">
                  {t("settings.connEditorPreviewModelsNone")}
                </span>
              )}
            </dd>
          </div>
        </dl>
      ) : loading ? (
        <p className="nex-conn-preview-empty">{t("common.loading")}</p>
      ) : (
        <p className="nex-conn-preview-empty">
          {t("settings.connEditorPreviewEmpty")}
        </p>
      )}
    </div>
  );
}

function scrollEditorIntoView(element: HTMLElement | null) {
  if (!element || typeof element.scrollIntoView !== "function") return;
  const prefersReduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({
    block: "nearest",
    behavior: prefersReduced ? "auto" : "smooth",
  });
}

function PersonalConnectionEditor({
  store,
  initialConnection = null,
  onSaved,
  onDeleted,
  onClose,
}: PersonalConnectionEditorProps) {
  const { t } = useStrings();
  const uid = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isEditing = Boolean(initialConnection);

  useEffect(() => {
    scrollEditorIntoView(rootRef.current);
  }, []);

  const [name, setName] = useState(initialConnection?.name ?? "");
  const [id, setId] = useState(initialConnection?.id ?? "");
  const [idTouched, setIdTouched] = useState(isEditing);
  const [endpointMode, setEndpointMode] = useState<EndpointMode>(
    initialConnection?.endpoint_mode ?? "base_url"
  );
  const [baseUrl, setBaseUrl] = useState(initialConnection?.base_url ?? "");
  const [modelsText, setModelsText] = useState(
    initialConnection?.models.map((m) => m.id).join("\n") ?? ""
  );
  const [organization, setOrganization] = useState(
    initialConnection?.organization ?? ""
  );
  const [supportsTools, setSupportsTools] = useState(
    initialConnection?.supports_tools ?? true
  );
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [preview, setPreview] = useState<PersonalEndpointPreview | null>(() =>
    initialConnection?.base_url
      ? {
          valid: true,
          endpoint_mode: initialConnection.endpoint_mode,
          normalized_origin: null,
          effective_chat_url: initialConnection.effective_chat_url,
          effective_models_url: initialConnection.effective_models_url ?? null,
          is_loopback: /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(
            initialConnection.base_url
          ),
          error: null,
        }
      : null
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    id?: string;
    baseUrl?: string;
    general?: string;
  }>({});

  const previewSeq = useRef(0);
  const previewFn = store.previewPersonalProviderEndpoint;

  // Live secret-free effective destination preview (no network I/O, discards stale responses).
  useEffect(() => {
    const trimmed = baseUrl.trim();
    if (!trimmed) {
      previewSeq.current += 1;
      setPreview(null);
      setPreviewLoading(false);
      return;
    }
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    let cancelled = false;
    const run = async () => {
      const next = previewFn
        ? await previewFn(trimmed, endpointMode)
        : computeLocalEndpointPreview(trimmed, endpointMode);
      if (cancelled || seq !== previewSeq.current) return;
      setPreview(next);
      setPreviewLoading(false);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [baseUrl, endpointMode, previewFn]);

  const activeEntry = useMemo(
    () =>
      initialConnection
        ? (store.providers.find(
            (p) => p.supported.name === initialConnection.id
          ) ?? null)
        : null,
    [initialConnection, store.providers]
  );

  const discoveredModels = activeEntry?.discovery?.authoritative_models ?? null;
  const discoveryUnsupported =
    activeEntry?.discovery?.status === "unsupported_discovery";
  const credentialed = Boolean(
    activeEntry?.credentialed || initialConnection?.has_credential
  );
  const requiresReconnect = Boolean(
    initialConnection?.requires_reconnect ||
      activeEntry?.discovery?.origin_requires_reconnect
  );
  const isTesting = Boolean(
    activeEntry?.checking || activeEntry?.discovery?.status === "checking"
  );
  const destinationDirty =
    !isEditing ||
    baseUrl.trim() !== (initialConnection?.base_url ?? "").trim() ||
    endpointMode !== (initialConnection?.endpoint_mode ?? "base_url");

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!isEditing && !idTouched) {
      setId(slugifyConnectionId(nextName));
    }
    setFieldErrors((prev) => ({ ...prev, name: undefined, general: undefined }));
  };

  const handleIdChange = (nextId: string) => {
    setIdTouched(true);
    setId(nextId);
    setFieldErrors((prev) => ({ ...prev, id: undefined, general: undefined }));
  };

  const handleSave = async () => {
    if (saving || store.personalProvidersSaving || store.working) return;
    const trimmedName = name.trim();
    const trimmedId = (isEditing ? initialConnection!.id : id).trim();
    const trimmedUrl = baseUrl.trim();

    const nextErrors: typeof fieldErrors = {};
    if (!trimmedName) {
      nextErrors.name = t("settings.connEditorErrNameRequired");
    }
    if (!isEditing && !CONNECTION_ID_RE.test(trimmedId)) {
      nextErrors.id = t("settings.connEditorErrIdRequired");
    } else if (
      !isEditing &&
      (store.personalProviders?.some((item) => item.id === trimmedId) ?? false)
    ) {
      nextErrors.id = t("settings.connEditorErrIdDuplicate");
    }

    // Validate destination via authoritative preview BEFORE any save or credential write.
    const checkedPreview = trimmedUrl
      ? previewFn
        ? await previewFn(trimmedUrl, endpointMode)
        : computeLocalEndpointPreview(trimmedUrl, endpointMode)
      : computeLocalEndpointPreview("", endpointMode);
    setPreview(trimmedUrl ? checkedPreview : null);
    if (!checkedPreview.valid) {
      nextErrors.baseUrl =
        checkedPreview.error?.message ?? t("settings.compatErrInvalidUrl");
    }

    if (nextErrors.name || nextErrors.id || nextErrors.baseUrl) {
      setFieldErrors(nextErrors);
      return;
    }

    if (!store.upsertPersonalProvider) return;

    setSaving(true);
    setFieldErrors({});
    try {
      const result = await store.upsertPersonalProvider({
        id: trimmedId,
        name: trimmedName,
        protocol: "openai-chat",
        endpoint_mode: endpointMode,
        base_url: trimmedUrl,
        models: parseManualModelSpecs(modelsText),
        supports_tools: supportsTools,
        organization: organization.trim() || null,
      });

      if (!result.ok) {
        // Preserve ALL non-secret drafts on error; never store API key.
        setFieldErrors({
          general: result.error?.message ?? t("common.backendUnreachable"),
        });
        return;
      }

      const keyToSave = apiKeyDraft.trim();
      if (keyToSave) {
        const connected = await store.connect(trimmedId, trimmedName, keyToSave);
        if (!connected) {
          setFieldErrors({
            general: store.error?.message ?? t("common.backendUnreachable"),
          });
          return;
        }
        // Discard secret immediately after successful keyring write.
        setApiKeyDraft("");
      }

      onSaved?.(trimmedId);
    } finally {
      setSaving(false);
    }
  };

  const handleConnectExistingKey = async () => {
    if (
      !initialConnection ||
      destinationDirty ||
      !preview?.valid ||
      !apiKeyDraft.trim() ||
      store.working ||
      saving
    ) {
      return;
    }
    setFieldErrors((prev) => ({ ...prev, general: undefined }));
    const ok = await store.connect(
      initialConnection.id,
      name.trim() || initialConnection.name,
      apiKeyDraft.trim()
    );
    if (ok) {
      setApiKeyDraft("");
    } else if (store.error) {
      setFieldErrors((prev) => ({ ...prev, general: store.error?.message }));
    }
  };

  const handleDisconnectKey = async () => {
    if (!initialConnection || store.working || saving) return;
    await store.disconnect(initialConnection.id);
  };

  const handleDelete = async () => {
    if (!initialConnection || !store.deletePersonalProvider || deleting) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setDeleting(true);
    setFieldErrors({});
    try {
      const res = await store.deletePersonalProvider(initialConnection.id);
      if (!res.ok) {
        setFieldErrors({
          general: res.error?.message ?? t("common.backendUnreachable"),
        });
        setConfirmDelete(false);
        return;
      }
      onDeleted?.(initialConnection.id);
    } finally {
      setDeleting(false);
    }
  };

  const busy = saving || deleting || Boolean(store.personalProvidersSaving) || store.working;
  const hasKeyDraft = apiKeyDraft.trim().length > 0;
  const nameId = `${uid}-name`;
  const connIdInputId = `${uid}-id`;
  const modeLabelId = `${uid}-mode`;
  const urlId = `${uid}-url`;
  const modelsId = `${uid}-models`;
  const orgId = `${uid}-org`;
  const toolsId = `${uid}-tools`;
  const keyId = `${uid}-key`;

  return (
    <div
      ref={rootRef}
      className="nex-conn-editor"
      role="region"
      aria-label={
        isEditing
          ? t("settings.connEditorEditTitle")
          : t("settings.connEditorCreateTitle")
      }
      onKeyDown={(event) => {
        if (event.key === "Escape" && onClose) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="nex-conn-editor-head">
        <div className="nex-conn-editor-title-wrap">
          <h4 className="nex-conn-editor-title">
            {isEditing
              ? t("settings.connEditorEditTitle")
              : t("settings.connEditorCreateTitle")}
          </h4>
          {activeEntry && <ConnectionStatusIndicator entry={activeEntry} />}
        </div>
        {onClose && (
          <IconButton
            size="sm"
            label={t("settings.customConnectionsClose")}
            onClick={onClose}
          >
            <CloseIcon size={16} />
          </IconButton>
        )}
      </div>

      <div className="nex-conn-editor-grid">
        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor={nameId}>
            {t("settings.connEditorName")}
          </label>
          <input
            id={nameId}
            className="nex-input nex-settings-input"
            type="text"
            value={name}
            placeholder={t("settings.connEditorNamePh")}
            disabled={busy}
            aria-invalid={Boolean(fieldErrors.name) || undefined}
            onChange={(event) => handleNameChange(event.target.value)}
          />
          {fieldErrors.name && (
            <p className="nex-settings-error" role="alert">
              {fieldErrors.name}
            </p>
          )}
        </div>

        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor={connIdInputId}>
            {t("settings.connEditorId")}
          </label>
          <input
            id={connIdInputId}
            className="nex-input nex-settings-input nex-conn-mono-input"
            type="text"
            value={id}
            placeholder={t("settings.connEditorIdPh")}
            readOnly={isEditing}
            disabled={busy && !isEditing}
            aria-readonly={isEditing || undefined}
            aria-invalid={Boolean(fieldErrors.id) || undefined}
            onChange={(event) => handleIdChange(event.target.value)}
          />
          <p className="nex-settings-hint">
            {isEditing
              ? t("settings.connEditorIdReadOnlyHint")
              : t("settings.connEditorIdHint")}
          </p>
          {fieldErrors.id && (
            <p className="nex-settings-error" role="alert">
              {fieldErrors.id}
            </p>
          )}
        </div>
      </div>

      <div className="nex-conn-mode-row">
        <div className="nex-conn-mode-info">
          <span id={modeLabelId} className="nex-settings-label">
            {t("settings.connEditorModeLabel")}
          </span>
          <p className="nex-settings-hint">
            {endpointMode === "base_url"
              ? t("settings.connEditorModeBaseHint")
              : t("settings.connEditorModeFullHint")}
          </p>
        </div>
        <SegmentedGroup
          labelledBy={modeLabelId}
          value={endpointMode}
          disabled={busy}
          options={[
            { value: "base_url", label: t("settings.connEditorModeBase") },
            { value: "full_url", label: t("settings.connEditorModeFull") },
          ]}
          onChange={(nextMode) => {
            setEndpointMode(nextMode);
            setFieldErrors((prev) => ({
              ...prev,
              baseUrl: undefined,
              general: undefined,
            }));
          }}
        />
      </div>

      <div className="nex-settings-field">
        <label className="nex-settings-label" htmlFor={urlId}>
          {t("settings.connEditorUrlLabel")}
        </label>
        <input
          id={urlId}
          className="nex-input nex-settings-input nex-conn-mono-input"
          type="url"
          value={baseUrl}
          placeholder={
            endpointMode === "base_url"
              ? t("settings.connEditorUrlBasePh")
              : t("settings.connEditorUrlFullPh")
          }
          disabled={busy}
          aria-invalid={
            Boolean(fieldErrors.baseUrl) ||
            (preview !== null && !preview.valid) ||
            undefined
          }
          onChange={(event) => {
            setBaseUrl(event.target.value);
            setFieldErrors((prev) => ({
              ...prev,
              baseUrl: undefined,
              general: undefined,
            }));
          }}
        />
        {fieldErrors.baseUrl && preview === null && (
          <p className="nex-settings-error" role="alert">
            {fieldErrors.baseUrl}
          </p>
        )}
      </div>

      <DestinationPreviewBox
        baseUrl={baseUrl}
        preview={preview}
        loading={previewLoading}
      />

      <div className="nex-settings-field">
        <label className="nex-settings-label" htmlFor={modelsId}>
          {t("settings.connEditorModelsLabel")}
        </label>
        <textarea
          id={modelsId}
          className="nex-input nex-conn-models-input"
          rows={2}
          value={modelsText}
          placeholder={t("settings.connEditorModelsPh")}
          disabled={busy}
          onChange={(event) => setModelsText(event.target.value)}
        />
        <p className="nex-settings-hint">
          {discoveryUnsupported || preview?.effective_models_url === null
            ? t("settings.connEditorManualFallbackNote")
            : t("settings.connEditorModelsHint")}
        </p>
        {discoveredModels && discoveredModels.length > 0 && (
          <div className="nex-conn-discovered">
            <span className="nex-conn-discovered-label">
              {t("settings.connEditorDiscoveredModels", {
                count: discoveredModels.length,
              })}
            </span>
            <span className="nex-conn-discovered-list">
              {discoveredModels.slice(0, 6).join(", ")}
              {discoveredModels.length > 6
                ? ` (+${discoveredModels.length - 6})`
                : ""}
            </span>
          </div>
        )}
      </div>

      <div className="nex-conn-editor-grid">
        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor={orgId}>
            {t("settings.compatOrganization")}
          </label>
          <input
            id={orgId}
            className="nex-input nex-settings-input"
            type="text"
            value={organization}
            placeholder={t("settings.compatOrganizationPh")}
            disabled={busy}
            onChange={(event) => setOrganization(event.target.value)}
          />
        </div>

        <div className="nex-conn-checkbox-slot">
          <label className="nex-capabilities-check">
            <Checkbox
              id={toolsId}
              checked={supportsTools}
              disabled={busy}
              onCheckedChange={setSupportsTools}
            />
            <span>{t("settings.compatSupportsTools")}</span>
          </label>
        </div>
      </div>

      <div className="nex-conn-auth-box">
        <div className="nex-conn-auth-head">
          <span className="nex-settings-label">
            {t("settings.connEditorAuthLabel")}
          </span>
          {requiresReconnect && (
            <span className="nex-provider-meta-sub is-warn" role="status">
              {t("settings.connEditorReconnectWarn")}
            </span>
          )}
        </div>
        <div className="nex-conn-auth-controls">
          <input
            id={keyId}
            className="nex-input nex-provider-key-input"
            type="password"
            autoComplete="new-password"
            value={apiKeyDraft}
            placeholder={
              credentialed
                ? t("settings.apiKeyUpdatePh")
                : t("settings.apiKeyPh")
            }
            aria-label={t("settings.apiKeyAria", {
              name: name.trim() || id.trim() || t("settings.customConnectionsHeading"),
            })}
            disabled={busy}
            onChange={(event) => setApiKeyDraft(event.target.value)}
          />
          {isEditing && !destinationDirty && (
            <>
              <Button
                variant={credentialed ? "secondary" : "primary"}
                size="sm"
                disabled={busy || !hasKeyDraft || !preview?.valid}
                onClick={() => void handleConnectExistingKey()}
              >
                {credentialed ? t("settings.update") : t("settings.connect")}
              </Button>
              {credentialed && (
                <>
                  <Button
                    variant="quiet"
                    size="sm"
                    disabled={busy || isTesting}
                    onClick={() =>
                      void store.refreshModelMetadata(initialConnection!.id)
                    }
                  >
                    <RefreshIcon size={16} />
                    {isTesting
                      ? t("settings.localTesting")
                      : t("settings.connEditorRefreshModels")}
                  </Button>
                  <IconButton
                    size="sm"
                    danger
                    tooltipPortal
                    label={t("settings.disconnect")}
                    disabled={busy}
                    onClick={() => void handleDisconnectKey()}
                  >
                    <TrashIcon size={16} />
                  </IconButton>
                </>
              )}
            </>
          )}
        </div>
        {destinationDirty && hasKeyDraft && (
          <p className="nex-settings-hint">
            {t("settings.connEditorSaveFirstHint")}
          </p>
        )}
      </div>

      <div className="nex-conn-feedback" aria-live="polite">
        {fieldErrors.general && (
          <p className="nex-settings-error" role="alert">
            {fieldErrors.general}
          </p>
        )}
      </div>

      <div className="nex-conn-editor-footer">
        <div className="nex-conn-editor-footer-primary">
          <Button
            variant="primary"
            size="sm"
            loading={saving}
            disabled={busy}
            onClick={() => void handleSave()}
          >
            {destinationDirty && hasKeyDraft
              ? t("settings.connEditorSaveAndConnect")
              : t("settings.connEditorSave")}
          </Button>
          {onClose && (
            <Button variant="quiet" size="sm" disabled={busy} onClick={onClose}>
              {t("settings.customConnectionsClose")}
            </Button>
          )}
        </div>

        {isEditing && store.deletePersonalProvider && (
          <Button
            variant="destructive"
            filled={confirmDelete}
            size="sm"
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            {confirmDelete
              ? t("settings.customConnectionsDeleteConfirm")
              : t("settings.customConnectionsDelete")}
          </Button>
        )}
      </div>
    </div>
  );
}

function LegacyCompatConnectionEditor({
  store,
  compatFormConfig = store.compatConfig,
  compatFormStatus = store.compatStatus,
  compatScopePending = false,
  compatConfigLoadProblem,
  onRetryCompatConfig,
  providerScopeReadFailed,
  draftKey = "",
  onDraftKeyChange,
  onConnectKey,
  onDisconnectKey,
  showKeyControls = false,
  onClose,
}: LegacyCompatEditorProps) {
  const { t } = useStrings();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [compatDraft, setCompatDraft] = useState<{
    baseUrl?: string;
    model?: string;
    organization?: string;
    supportsTools?: boolean;
  }>({});
  const [compatSubmitted, setCompatSubmitted] = useState(false);

  useEffect(() => {
    if (onClose) {
      scrollEditorIntoView(rootRef.current);
    }
  }, [onClose]);

  // A newly loaded config fills only pristine fields. Never copy it into
  // input state after the user has started editing.
  const compatBaseUrl =
    compatDraft.baseUrl ?? compatFormConfig?.base_url ?? "";
  const compatModel = compatDraft.model ?? compatFormConfig?.model ?? "";
  const compatOrg =
    compatDraft.organization ?? compatFormConfig?.organization ?? "";
  const compatSupportsTools =
    compatDraft.supportsTools ?? compatFormConfig?.supports_tools ?? true;

  const compatUrlError = validateCompatBaseUrl(compatBaseUrl);
  const compatModelError =
    compatModel.trim() === ""
      ? ("settings.compatErrMissingModel" as const)
      : null;
  const showCompatUrlError =
    compatUrlError !== null &&
    (compatSubmitted || compatBaseUrl.trim() !== "");

  // Legacy openai_compat always uses exact full-URL semantics (openai.rs:283-289).
  const compatPreview = useMemo<PersonalEndpointPreview | null>(() => {
    if (!compatBaseUrl.trim()) return null;
    return computeLocalEndpointPreview(compatBaseUrl, "full_url");
  }, [compatBaseUrl]);

  const compatEntry = useMemo(
    () =>
      store.providers.find(
        (entry) => entry.supported.name === OPENAI_COMPAT_PROVIDER
      ) ?? null,
    [store.providers]
  );

  const isEndpointDirty =
    compatFormConfig != null &&
    (compatBaseUrl.trim() !== compatFormConfig.base_url.trim() ||
      compatModel.trim() !== compatFormConfig.model.trim());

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
    void store
      .saveCompatConfig({
        ...currentConfig,
        base_url: compatBaseUrl.trim(),
        model: compatModel.trim(),
        organization:
          compatDraft.organization === undefined
            ? currentConfig.organization
            : compatOrg.trim() || null,
        supports_tools: compatSupportsTools,
      })
      .then((saved) => {
        if (!saved) return;
        setCompatDraft((current) => (current === submittedDraft ? {} : current));
        setCompatSubmitted(false);
      });
  };

  const isLoadingConfig =
    (compatScopePending && !providerScopeReadFailed) ||
    Boolean(onRetryCompatConfig && !compatFormConfig && !compatConfigLoadProblem);

  const canConnectKey =
    !compatScopePending &&
    !store.working &&
    !store.compatSaving &&
    !isEndpointDirty &&
    compatUrlError === null &&
    compatModelError === null &&
    Boolean(compatFormConfig?.base_url?.trim()) &&
    Boolean(draftKey.trim());

  return (
    <div
      ref={rootRef}
      className="nex-settings-details nex-conn-editor-legacy"
      role="region"
      aria-label={t("settings.compatHeading")}
    >
      <div className="nex-capabilities-panel">
        <div className="nex-conn-editor-head">
          <div className="nex-conn-editor-title-wrap">
            <h4 className="nex-settings-label">{t("settings.compatHeading")}</h4>
            {compatEntry && (
              <ConnectionStatusIndicator
                entry={compatEntry}
                asStatusRole={false}
              />
            )}
          </div>
          {onClose && (
            <IconButton
              size="sm"
              label={t("settings.customConnectionsClose")}
              onClick={onClose}
            >
              <CloseIcon size={16} />
            </IconButton>
          )}
        </div>

        <p className="nex-settings-hint">
          {t("settings.connEditorModeLegacyFull")}
        </p>

        {isLoadingConfig && (
          <p className="nex-settings-hint" role="status">
            {t("common.loading")}
          </p>
        )}
        {compatConfigLoadProblem && (
          <>
            <p className="nex-settings-error" role="alert">
              {t(
                compatConfigLoadProblem === "invalidStoredData"
                  ? "settings.compatLoadInvalid"
                  : "settings.compatLoadFailed"
              )}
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
            className="nex-input nex-settings-input nex-conn-mono-input"
            type="url"
            value={compatBaseUrl}
            placeholder={t("settings.compatBaseUrlPh")}
            disabled={compatScopePending}
            onChange={(event) =>
              updateCompatDraft({ baseUrl: event.target.value })
            }
          />
          {showCompatUrlError ? (
            <p className="nex-settings-error" role="alert">
              {t(compatUrlError)}
            </p>
          ) : (
            <p className="nex-settings-hint">{t("settings.compatBaseUrlHint")}</p>
          )}
        </div>

        {compatPreview?.valid && (
          <DestinationPreviewBox
            baseUrl={compatBaseUrl}
            preview={compatPreview}
          />
        )}

        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor="compat-model">
            {t("settings.compatModel")}
          </label>
          <input
            id="compat-model"
            className="nex-input nex-settings-input"
            type="text"
            value={compatModel}
            placeholder={t("settings.compatModelPh")}
            disabled={compatScopePending}
            onChange={(event) =>
              updateCompatDraft({ model: event.target.value })
            }
          />
          {compatSubmitted && compatModelError && (
            <p className="nex-settings-error" role="alert">
              {t(compatModelError)}
            </p>
          )}
        </div>

        <div className="nex-settings-field">
          <label className="nex-settings-label" htmlFor="compat-organization">
            {t("settings.compatOrganization")}
          </label>
          <input
            id="compat-organization"
            className="nex-input nex-settings-input"
            type="text"
            value={compatOrg}
            placeholder={t("settings.compatOrganizationPh")}
            disabled={compatScopePending}
            onChange={(event) =>
              updateCompatDraft({ organization: event.target.value })
            }
          />
        </div>

        <div className="nex-settings-field">
          <label className="nex-capabilities-check">
            <Checkbox
              id="compat-supports-tools"
              checked={compatSupportsTools}
              disabled={compatScopePending}
              onCheckedChange={(supportsTools) =>
                updateCompatDraft({ supportsTools })
              }
            />
            <span>{t("settings.compatSupportsTools")}</span>
          </label>
        </div>

        <div className="nex-capabilities-actions">
          <Button
            variant="secondary"
            size="sm"
            disabled={
              compatScopePending || store.compatSaving || !compatFormConfig
            }
            onClick={handleSaveCompat}
          >
            {store.compatSaving
              ? t("settings.compatSaving")
              : t("settings.compatSave")}
          </Button>
          {compatEntry?.credentialed &&
            !isEndpointDirty &&
            compatUrlError === null && (
              <Button
                variant="quiet"
                size="sm"
                disabled={store.working || Boolean(compatEntry.checking)}
                onClick={() =>
                  void store.refreshModelMetadata(OPENAI_COMPAT_PROVIDER)
                }
              >
                <RefreshIcon size={16} />
                {t("settings.connEditorRefreshModels")}
              </Button>
            )}
        </div>

        {showKeyControls && onDraftKeyChange && onConnectKey && (
          <div className="nex-conn-auth-box">
            <span className="nex-settings-label">
              {t("settings.connEditorAuthLabel")}
            </span>
            <div className="nex-conn-auth-controls">
              <input
                className="nex-input nex-provider-key-input"
                type="password"
                autoComplete="new-password"
                value={draftKey}
                placeholder={
                  compatEntry?.credentialed
                    ? t("settings.apiKeyUpdatePh")
                    : t("settings.apiKeyPh")
                }
                aria-label={t("settings.apiKeyAria", {
                  name:
                    compatEntry?.supported.display_name ?? "OpenAI Compatible",
                })}
                disabled={store.working || compatScopePending}
                onChange={(event) => onDraftKeyChange(event.target.value)}
              />
              <Button
                variant={compatEntry?.credentialed ? "secondary" : "primary"}
                size="sm"
                disabled={!canConnectKey}
                onClick={onConnectKey}
              >
                {compatEntry?.credentialed
                  ? t("settings.update")
                  : t("settings.connect")}
              </Button>
              {compatEntry?.credentialed && onDisconnectKey && (
                <IconButton
                  size="sm"
                  danger
                  tooltipPortal
                  label={t("settings.disconnect")}
                  disabled={store.working}
                  onClick={onDisconnectKey}
                >
                  <TrashIcon size={16} />
                </IconButton>
              )}
            </div>
            {(isEndpointDirty ||
              compatUrlError !== null ||
              compatModelError !== null) && (
              <p className="nex-settings-hint">
                {t("settings.connEditorSaveFirstHint")}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
