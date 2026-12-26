//! Model picker (Stage 16 PR 07 — `#71`, `#78`, `#89`).
//!
//! Behaviour:
//!   - connection-grouped model list with strong headers and visible dividers;
//!   - searchable by display label, connection name, connection ID, and exact
//!     model ID (case-insensitively);
//!   - keeps distinguishing suffixes (`Super`, `Ultra`, `Pro`, etc.) legible
//!     even alongside long model IDs and capability metadata;
//!   - surfaces unavailable / stale / saved-but-missing selections cleanly with
//!     an explicit recovery cue rather than silently substituting another model;
//!   - pins a clean, stable Effort row outside and beneath the scrolling model
//!     list ONLY when the active `(connectionId, modelId)` reports supported
//!     effort levels (never a slider inside the list, never fabricated from a
//!     generic thinking flag);
//!   - ArrowUp/Down/Home/End move the active option (the search input keeps
//!     focus and `aria-activedescendant` names the row); Enter picks, Escape
//!     closes and returns focus to the trigger;
//!   - Portal-anchored via a static non-scaling `<PopoverAnchor>` wrapper so
//!     trigger `:active scale(0.97)` never wobbles the popover (#31).

import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";

import { useComposerPopoverLayout } from "../lib/composerPopover";
import type {
  CapabilityProvenance,
  ConnectionModelCapabilities,
} from "../lib/tauri";
import { isLocalProvider } from "../lib/useProviders";
import { useStrings, type Strings } from "../lib/useLocale";
import { formatCompactTokens } from "./ContextRing";
import { Button } from "./ui/button";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "./ui/popover";
import { CheckIcon, ChevronDownIcon, SearchIcon } from "./icons";

export interface ModelConnectionGroup {
  connectionId: string;
  connectionName: string;
  models: readonly string[];
  /** Optional display labels keyed by model slug (e.g. ChatGPT account catalog or personal providers). */
  modelLabels?: Readonly<Record<string, string>>;
  /** True when discovery metadata for this connection is visibly stale. */
  isStale?: boolean;
}

export interface ModelPickerProps {
  /** Selected model, or null when none is configured. */
  selectedModel: string | null;
  /** Models offered by the selected provider. */
  models: readonly string[];
  /** Optional display labels keyed by model slug for flat mode. */
  modelLabels?: Readonly<Record<string, string>>;
  /** Persist a model choice. The provider store owns the result. */
  onSelectModel: (model: string) => void;
  /** Optional connection-grouped model catalog. */
  connectionGroups?: readonly ModelConnectionGroup[];
  /** Active connection ID when multiple connections are shown. */
  selectedConnectionId?: string | null;
  /** Optional concise reason why the persisted connection is unavailable. */
  selectionUnavailableReason?: string | null;
  /** Persist both connection & model when choosing from a connection group. */
  onSelectConnectionModel?: (connectionId: string, model: string) => void;
  /** Capabilities for the currently selected `(connection_id, model_id)`. */
  capabilities?: ConnectionModelCapabilities | null;
  /** Capabilities lookup keyed by `${connectionId}::${modelId}`. */
  capabilitiesByKey?: ReadonlyMap<string, ConnectionModelCapabilities>;
  /** Selected reasoning effort level (`low`, `medium`, `high`, `xhigh`, `max`). */
  selectedEffort?: string | null;
  /** Persist or clear the reasoning effort level. */
  onSelectEffort?: (effort: string | null) => void;
  /** Last model-selection failure, surfaced inside the popover. */
  modelError?: string | null;
  /** Deep link to the provider section of Settings. */
  onOpenSettings: () => void;
}

interface PickerEntry {
  key: string;
  model: string;
  label: string;
  connectionId: string | null;
  connectionName: string | null;
  groupStale: boolean;
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

const DISTINGUISHING_SUFFIX_RE =
  /([-_\s/](?:super|ultra|pro|max|mini|nano|lite|flash|lightning|reasoner|thinking|preview|turbo|opus|sonnet|haiku|codex|plus|fast|free)(?:[-_.:][a-z0-9]+)*)$/i;

/** Split a long model label/ID into a truncatable head and a non-truncating
 *  distinguishing suffix (`Super`, `Ultra`, `Pro`, etc.) while keeping
 *  `head + tail === label` exact so accessible names and copy stay untouched. */
export function splitDistinguishingLabel(
  label: string
): { head: string; tail: string } | null {
  if (label.length <= 24) return null;
  const variantMatch = DISTINGUISHING_SUFFIX_RE.exec(label);
  if (variantMatch && variantMatch.index >= 6) {
    const tail = variantMatch[1]!;
    if (tail.length >= 2 && tail.length <= 22) {
      return {
        head: label.slice(0, variantMatch.index),
        tail,
      };
    }
  }
  // Fallback for very long IDs without a named tier keyword: preserve the
  // trailing variant segment after the last separator (`-`, `:`, or space).
  if (label.length > 32) {
    const sepIndex = Math.max(
      label.lastIndexOf("-"),
      label.lastIndexOf(":"),
      label.lastIndexOf(" ")
    );
    if (sepIndex >= 8) {
      const tail = label.slice(sepIndex);
      if (tail.length >= 3 && tail.length <= 18) {
        return { head: label.slice(0, sepIndex), tail };
      }
    }
  }
  return null;
}

function orderSupportedEfforts(levels: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of levels) {
    const trimmed = raw.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return unique.sort((a, b) => {
    const ai = EFFORT_ORDER.indexOf(a as (typeof EFFORT_ORDER)[number]);
    const bi = EFFORT_ORDER.indexOf(b as (typeof EFFORT_ORDER)[number]);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return a.localeCompare(b);
  });
}

function formatEffortLabel(level: string, t: Strings["t"]): string {
  switch (level) {
    case "low":
      return t("conv.effortLevel.low");
    case "medium":
      return t("conv.effortLevel.medium");
    case "high":
      return t("conv.effortLevel.high");
    case "xhigh":
      return t("conv.effortLevel.xhigh");
    case "max":
      return t("conv.effortLevel.max");
    default:
      return level;
  }
}

function formatProvenanceLabel(
  provenance: CapabilityProvenance,
  isStale: boolean,
  t: Strings["t"]
): string {
  const source =
    provenance === "manual_override"
      ? t("conv.provenance.manual_override")
      : provenance === "api_metadata"
        ? t("conv.provenance.api_metadata")
        : provenance === "built_in_catalog"
          ? t("conv.provenance.built_in_catalog")
          : t("conv.provenance.unknown");
  return isStale
    ? t("conv.effortSourceStale", { source })
    : t("conv.effortSource", { source });
}

export default function ModelPicker({
  selectedModel,
  models,
  modelLabels,
  onSelectModel,
  connectionGroups,
  selectedConnectionId = null,
  selectionUnavailableReason = null,
  onSelectConnectionModel,
  capabilities = null,
  capabilitiesByKey,
  selectedEffort = null,
  onSelectEffort,
  modelError = null,
  onOpenSettings,
}: ModelPickerProps) {
  const { t } = useStrings();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const effortButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const layout = useComposerPopoverLayout(open);
  const listId = useId();
  const effortLabelId = useId();
  const optionId = (index: number): string => `${listId}-option-${index}`;

  const groupedMode =
    connectionGroups !== undefined && connectionGroups.length > 0;

  const entries = useMemo<PickerEntry[]>(() => {
    if (groupedMode && connectionGroups) {
      const out: PickerEntry[] = [];
      for (const group of connectionGroups) {
        for (const model of group.models) {
          out.push({
            key: `${group.connectionId}::${model}`,
            model,
            label: group.modelLabels?.[model] ?? modelLabels?.[model] ?? model,
            connectionId: group.connectionId,
            connectionName: group.connectionName,
            groupStale: Boolean(group.isStale),
          });
        }
      }
      return out;
    }
    return models.map((model) => ({
      key: model,
      model,
      label: modelLabels?.[model] ?? model,
      connectionId: selectedConnectionId,
      connectionName: null,
      groupStale: false,
    }));
  }, [groupedMode, connectionGroups, models, modelLabels, selectedConnectionId]);

  const duplicateModelIds = useMemo(() => {
    if (!groupedMode) return new Set<string>();
    const connectionsByModel = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (!entry.connectionId) continue;
      let set = connectionsByModel.get(entry.model);
      if (!set) {
        set = new Set<string>();
        connectionsByModel.set(entry.model, set);
      }
      set.add(entry.connectionId);
    }
    const duplicates = new Set<string>();
    for (const [model, conns] of connectionsByModel) {
      if (conns.size > 1) duplicates.add(model);
    }
    return duplicates;
  }, [entries, groupedMode]);

  const selectedEntry = useMemo(() => {
    if (selectedModel === null) return null;
    return (
      entries.find(
        (entry) =>
          entry.model === selectedModel &&
          (!groupedMode ||
            (selectedConnectionId !== null &&
              entry.connectionId === selectedConnectionId))
      ) ?? null
    );
  }, [entries, groupedMode, selectedConnectionId, selectedModel]);

  const selectedModelLabel = useMemo(() => {
    if (selectedModel === null) return null;
    if (selectedEntry) return selectedEntry.label;
    return modelLabels?.[selectedModel] ?? selectedModel;
  }, [selectedEntry, modelLabels, selectedModel]);

  const selectionUnavailable =
    selectedModel !== null &&
    (Boolean(selectionUnavailableReason) || selectedEntry === null);

  const fallbackEntry = useMemo(() => {
    if (
      !selectionUnavailable ||
      Boolean(selectionUnavailableReason) ||
      !selectedConnectionId
    ) {
      return null;
    }
    return (
      entries.find((entry) => entry.connectionId === selectedConnectionId) ??
      null
    );
  }, [entries, selectedConnectionId, selectionUnavailable, selectionUnavailableReason]);

  // Resolve capabilities strictly for the active `(connectionId, modelId)` pair
  // so stale capabilities from a previously selected connection/model never leak.
  const activeCapabilities = useMemo(() => {
    if (selectedModel === null || selectionUnavailable) return null;
    if (
      capabilities &&
      capabilities.model_id === selectedModel &&
      (groupedMode
        ? selectedConnectionId !== null &&
          capabilities.connection_id === selectedConnectionId
        : !selectedConnectionId ||
          capabilities.connection_id === selectedConnectionId)
    ) {
      return capabilities;
    }
    if (selectedConnectionId && capabilitiesByKey) {
      return (
        capabilitiesByKey.get(`${selectedConnectionId}::${selectedModel}`) ??
        null
      );
    }
    return null;
  }, [
    capabilities,
    capabilitiesByKey,
    groupedMode,
    selectedConnectionId,
    selectedModel,
    selectionUnavailable,
  ]);

  const supportedEfforts = useMemo(
    () =>
      activeCapabilities
        ? orderSupportedEfforts(activeCapabilities.supported_efforts)
        : [],
    [activeCapabilities]
  );

  const showEffortRow =
    selectedModel !== null &&
    !selectionUnavailable &&
    supportedEfforts.length > 0 &&
    onSelectEffort !== undefined;

  const selectedEffortUnsupported =
    showEffortRow &&
    selectedEffort !== null &&
    !supportedEfforts.includes(selectedEffort);

  const effectiveEffort =
    showEffortRow &&
    selectedEffort !== null &&
    supportedEfforts.includes(selectedEffort)
      ? selectedEffort
      : null;

  const effortOptions = useMemo(
    () => [
      {
        value: null as string | null,
        label: t("conv.effortLevel.default"),
        title: t("conv.effortDefaultHint"),
      },
      ...supportedEfforts.map((level) => ({
        value: level as string | null,
        label: formatEffortLabel(level, t),
        title: undefined as string | undefined,
      })),
    ],
    [supportedEfforts, t]
  );

  const effortProvenance = activeCapabilities
    ? (activeCapabilities.field_provenance?.supported_efforts ??
      activeCapabilities.provenance)
    : "unknown";

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return entries;
    return entries.filter(
      (entry) =>
        entry.label.toLowerCase().includes(needle) ||
        entry.model.toLowerCase().includes(needle) ||
        (entry.connectionName !== null &&
          entry.connectionName.toLowerCase().includes(needle)) ||
        (entry.connectionId !== null &&
          entry.connectionId.toLowerCase().includes(needle))
    );
  }, [entries, query]);

  // Opening (or changing the query) puts the active row on the current
  // selection when it survives the filter, otherwise on the first row.
  useEffect(() => {
    if (!open) return;
    const selected = filtered.findIndex(
      (entry) =>
        entry.model === selectedModel &&
        (!groupedMode ||
          (selectedConnectionId !== null &&
            entry.connectionId === selectedConnectionId))
    );
    setActive(selected >= 0 ? selected : 0);
  }, [open, filtered, selectedModel, groupedMode, selectedConnectionId]);

  const handleOpenChange = (next: boolean) => {
    // Measure before the content mounts, so the first paint already has the
    // card-relative offset and height cap (R6-02 defect fix).
    if (next) layout.measure();
    setOpen(next);
    if (!next) setQuery("");
  };

  const pick = (entry: PickerEntry) => {
    if (entry.connectionId && onSelectConnectionModel) {
      onSelectConnectionModel(entry.connectionId, entry.model);
    } else {
      onSelectModel(entry.model);
    }
    setOpen(false);
    setQuery("");
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (filtered.length === 0) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        setQuery("");
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setActive((index) => (index + 1) % filtered.length);
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((index) => (index - 1 + filtered.length) % filtered.length);
        break;
      case "Home":
        event.preventDefault();
        setActive(0);
        break;
      case "End":
        event.preventDefault();
        setActive(filtered.length - 1);
        break;
      case "Enter": {
        event.preventDefault();
        const entry = filtered[active];
        if (entry !== undefined) pick(entry);
        break;
      }
      case "Escape":
        event.preventDefault();
        setOpen(false);
        setQuery("");
        break;
    }
  };

  const onEffortKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    if (!onSelectEffort || effortOptions.length === 0) return;
    let nextIndex: number | null = null;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        nextIndex = (index + 1) % effortOptions.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        nextIndex = (index - 1 + effortOptions.length) % effortOptions.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = effortOptions.length - 1;
        break;
      case "Escape":
        event.preventDefault();
        setOpen(false);
        setQuery("");
        return;
      default:
        return;
    }
    event.preventDefault();
    const nextOption = effortOptions[nextIndex];
    if (nextOption) {
      onSelectEffort(nextOption.value);
      effortButtonRefs.current[nextIndex]?.focus();
    }
  };

  const noModels = entries.length === 0;
  const noMatch = !noModels && filtered.length === 0;

  const showTriggerConnection =
    selectedEntry?.connectionName != null &&
    selectedModel !== null &&
    duplicateModelIds.has(selectedModel);

  const triggerTitle =
    selectedModelLabel === null
      ? t("conv.modelTagTitle")
      : showTriggerConnection && selectedEntry?.connectionName
        ? `${selectedEntry.connectionName} · ${selectedModelLabel}`
        : selectedModelLabel;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverAnchor asChild>
        <span
          ref={layout.anchorRef}
          className="nex-composer-anchor-wrap shrink min-w-0"
        >
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              /* `shrink` is load-bearing, not decorative: see Composer.test.tsx. */
              className="nex-composer-model-trigger shrink"
              aria-label={t("conv.modePickerAria")}
              title={triggerTitle}
              data-selection-status={
                selectionUnavailable ? "unavailable" : undefined
              }
            >
              {showTriggerConnection && selectedEntry?.connectionName && (
                <span className="nex-composer-model-conn" aria-hidden="true">
                  {selectedEntry.connectionName}
                </span>
              )}
              <span
                className={
                  selectedModel === null
                    ? "nex-composer-model-name is-placeholder"
                    : "nex-composer-model-name"
                }
              >
                {selectedModelLabel ?? t("conv.modelNone")}
              </span>
              <ChevronDownIcon />
            </Button>
          </PopoverTrigger>
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        side={layout.side}
        sideOffset={layout.sideOffset}
        collisionPadding={8}
        className="nex-composer-model-menu"
        style={
          layout.maxHeight === undefined
            ? undefined
            : { maxHeight: layout.maxHeight }
        }
        onOpenAutoFocus={(event) => {
          if (!noModels) {
            event.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        <PopoverHeader>
          <PopoverTitle>{t("conv.modelSection")}</PopoverTitle>
        </PopoverHeader>

        {!noModels && (
          <div className="nex-composer-model-search">
            <SearchIcon
              className="nex-composer-model-search-icon"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="search"
              value={query}
              placeholder={t("conv.modelSearch")}
              aria-label={t("conv.modelSearch")}
              aria-controls={listId}
              aria-activedescendant={
                filtered.length > 0 ? optionId(active) : undefined
              }
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
            />
          </div>
        )}

        {selectionUnavailable && selectedModel !== null && (
          <div className="nex-composer-model-unavailable" role="status">
            <p className="nex-composer-model-unavailable-text">
              {selectionUnavailableReason
                ? t("conv.modelUnavailableConnection", {
                    model: selectedModel,
                    reason: selectionUnavailableReason,
                  })
                : t("conv.modelUnavailableBanner", { model: selectedModel })}
            </p>
            {fallbackEntry && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="nex-composer-model-recovery-btn"
                onClick={() => pick(fallbackEntry)}
              >
                {t("conv.modelSwitchAvailable", {
                  model: fallbackEntry.label,
                })}
              </Button>
            )}
          </div>
        )}

        {noModels ? (
          <p className="nex-composer-model-empty">{t("conv.modelEmpty")}</p>
        ) : noMatch ? (
          <p className="nex-composer-model-empty">{t("conv.modelNoMatch")}</p>
        ) : (
          <ul
            id={listId}
            role="listbox"
            aria-label={t("conv.modelSection")}
            className="nex-composer-model-list"
          >
            {filtered.map((entry, index) => {
              const previousConnectionId =
                index > 0 ? filtered[index - 1]?.connectionId : null;
              const showGroupHeader =
                groupedMode &&
                entry.connectionId !== null &&
                entry.connectionId !== previousConnectionId;
              const selected =
                entry.model === selectedModel &&
                (!groupedMode ||
                  (selectedConnectionId !== null &&
                    entry.connectionId === selectedConnectionId));
              const isActive = index === active;
              const isDuplicate = duplicateModelIds.has(entry.model);
              const entryCap =
                entry.connectionId && capabilitiesByKey
                  ? (capabilitiesByKey.get(
                      `${entry.connectionId}::${entry.model}`
                    ) ?? null)
                  : null;
              const metaParts: string[] = [];
              if (entryCap) {
                if (
                  entryCap.context_window !== null &&
                  entryCap.context_window > 0
                ) {
                  metaParts.push(formatCompactTokens(entryCap.context_window));
                } else if (isLocalProvider(entry.connectionId)) {
                  metaParts.push(t("common.na"));
                }
                if (entryCap.supports_tools) {
                  metaParts.push(t("conv.capTools"));
                }
                if (entryCap.supports_attachments) {
                  metaParts.push(t("conv.capVision"));
                }
                if (entryCap.supports_thinking) {
                  metaParts.push(t("conv.capThinking"));
                }
              }
              const splitLabel = splitDistinguishingLabel(entry.label);
              const showExactId =
                entry.label !== entry.model ||
                (isDuplicate && (selected || isActive));
              const showSubRow = showExactId || metaParts.length > 0;

              return (
                <Fragment key={entry.key}>
                  {showGroupHeader && (
                    <li
                      role="presentation"
                      className="nex-composer-model-group-header"
                      data-group-connection={entry.connectionId ?? undefined}
                      aria-hidden="true"
                    >
                      <span>{entry.connectionName ?? entry.connectionId}</span>
                      {entry.groupStale && (
                        <span className="nex-composer-model-group-stale">
                          {t("conv.modelGroupStale")}
                        </span>
                      )}
                    </li>
                  )}
                  <li
                    id={optionId(index)}
                    role="option"
                    aria-selected={selected}
                    data-active={isActive ? "true" : undefined}
                    data-connection-id={entry.connectionId ?? undefined}
                    data-model-id={entry.model}
                    className="nex-composer-model-option"
                    onMouseEnter={() => setActive(index)}
                    onClick={() => pick(entry)}
                  >
                    <div className="nex-composer-model-option-row">
                      <span
                        className="nex-composer-model-option-name"
                        title={entry.label}
                      >
                        {splitLabel ? (
                          <>
                            <span className="nex-composer-model-option-head">
                              {splitLabel.head}
                            </span>
                            <span className="nex-composer-model-option-tail">
                              {splitLabel.tail}
                            </span>
                          </>
                        ) : (
                          entry.label
                        )}
                      </span>
                      {selected && (
                        <CheckIcon
                          className="nex-composer-model-option-check"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    {showSubRow && (
                      <div
                        className="nex-composer-model-option-sub"
                        aria-hidden="true"
                      >
                        {showExactId && (
                          <span className="nex-composer-model-option-id">
                            {entry.label !== entry.model
                              ? entry.model
                              : `${entry.connectionName ?? entry.connectionId} · ${entry.model}`}
                          </span>
                        )}
                        {metaParts.length > 0 && (
                          <span className="nex-composer-model-option-meta">
                            {metaParts.join(" · ")}
                          </span>
                        )}
                      </div>
                    )}
                  </li>
                </Fragment>
              );
            })}
          </ul>
        )}

        {showEffortRow && (
          <div className="nex-composer-model-effort">
            <div className="nex-composer-model-effort-head">
              <span
                id={effortLabelId}
                className="nex-composer-model-effort-label"
              >
                {t("conv.effortLabel")}
              </span>
              <span
                className="nex-composer-model-effort-source"
                title={t("conv.effortPerRequestNote")}
              >
                {formatProvenanceLabel(
                  effortProvenance,
                  Boolean(activeCapabilities?.is_stale),
                  t
                )}
              </span>
            </div>
            <div
              role="radiogroup"
              aria-labelledby={effortLabelId}
              className="nex-composer-model-effort-options"
            >
              {effortOptions.map((opt, idx) => {
                const isSelected = effectiveEffort === opt.value;
                return (
                  <button
                    key={opt.value ?? "default"}
                    ref={(el) => {
                      effortButtonRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    title={opt.title}
                    data-effort={opt.value ?? "default"}
                    className="nex-composer-model-effort-btn"
                    onClick={() => onSelectEffort?.(opt.value)}
                    onKeyDown={(event) => onEffortKeyDown(event, idx)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {selectedEffortUnsupported && selectedEffort && (
              <p className="nex-composer-model-effort-fallback" role="status">
                {t("conv.effortUnsupportedFallback", {
                  level: formatEffortLabel(selectedEffort, t),
                })}
              </p>
            )}
          </div>
        )}

        {modelError && (
          <p className="nex-composer-model-empty" role="alert">
            {modelError || t("conv.modelSwitchFailed")}
          </p>
        )}

        <div className="nex-composer-model-footer">
          <Button variant="ghost" size="xs" onClick={onOpenSettings}>
            {t("conv.modelOpenSettings")}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
