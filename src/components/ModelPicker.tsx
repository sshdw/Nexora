//! Model picker (R6-02 / Stage 13 UI-PR 3).
//!
//! Behaviour:
//!   - clean provider-grouped model list only (Effort slider & step buttons
//!     removed per Stage 13 #31);
//!   - the search field filters model ids (and connection names) case-insensitively;
//!   - ArrowUp/Down/Home/End move the active option (the input keeps
//!     focus and `aria-activedescendant` names the row);
//!   - Enter picks the active row, Escape closes;
//!   - clicking a row picks it and closes;
//!   - Portal-anchored via a static non-scaling `<PopoverAnchor>` wrapper so
//!     trigger `:active scale(0.97)` never wobbles the popover (#31).

import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useComposerPopoverLayout } from "../lib/composerPopover";
import type { ConnectionModelCapabilities } from "../lib/tauri";
import { useStrings } from "../lib/useLocale";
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
  /** Optional display labels keyed by model slug (e.g. ChatGPT account catalog). */
  modelLabels?: Readonly<Record<string, string>>;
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
  /** Persist both connection & model when choosing from a connection group. */
  onSelectConnectionModel?: (connectionId: string, model: string) => void;
  /** Capabilities for the currently selected `(connection_id, model_id)`. */
  capabilities?: ConnectionModelCapabilities | null;
  /** Capabilities lookup keyed by `${connectionId}::${modelId}`. */
  capabilitiesByKey?: ReadonlyMap<string, ConnectionModelCapabilities>;
  /** Selected reasoning effort level (`low`, `medium`, `high`, `xhigh`). */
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
}

export default function ModelPicker({
  selectedModel,
  models,
  modelLabels,
  onSelectModel,
  connectionGroups,
  selectedConnectionId = null,
  onSelectConnectionModel,
  capabilities,
  capabilitiesByKey,
  modelError = null,
  onOpenSettings,
}: ModelPickerProps) {
  const { t } = useStrings();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const layout = useComposerPopoverLayout(open);
  const listId = useId();
  const optionId = (index: number): string => `${listId}-option-${index}`;

  const groupedMode = connectionGroups !== undefined;

  const entries = useMemo<PickerEntry[]>(() => {
    if (groupedMode && connectionGroups) {
      const out: PickerEntry[] = [];
      for (const group of connectionGroups) {
        for (const model of group.models) {
          out.push({
            key: JSON.stringify([group.connectionId, model]),
            model,
            label: group.modelLabels?.[model] ?? model,
            connectionId: group.connectionId,
            connectionName: group.connectionName,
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
    }));
  }, [
    groupedMode,
    connectionGroups,
    models,
    modelLabels,
    selectedConnectionId,
  ]);

  const selection = entries.find(
    (entry) =>
      entry.model === selectedModel &&
      (!groupedMode || entry.connectionId === selectedConnectionId)
  );
  const selectedModelLabel = selection?.label ?? selectedModel;
  const unavailable = selectedModel !== null && !selection;
  const routeName =
    connectionGroups?.find(
      (group) => group.connectionId === selectedConnectionId
    )?.connectionName ?? selectedConnectionId;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle === "") return entries;
    return entries.filter(
      (entry) =>
        entry.label.toLowerCase().includes(needle) ||
        entry.model.toLowerCase().includes(needle) ||
        (entry.connectionName !== null &&
          entry.connectionName.toLowerCase().includes(needle))
    );
  }, [entries, query]);

  const active =
    cursor === null
      ? Math.max(
          0,
          filtered.findIndex((entry) => entry === selection)
        )
      : filtered.findIndex((entry) => entry.key === cursor);
  const activeId = filtered[active] ? optionId(active) : undefined;
  useEffect(() => {
    if (open && activeId)
      document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeId, filtered]);

  const groups = new Map<
    string | null,
    { entry: PickerEntry; index: number }[]
  >();
  filtered.forEach((entry, index) => {
    const group = groups.get(entry.connectionId);
    if (group) group.push({ entry, index });
    else groups.set(entry.connectionId, [{ entry, index }]);
  });

  const handleOpenChange = (next: boolean) => {
    // Measure before the content mounts, so the first paint already has the
    // card-relative offset and height cap (R6-02 defect fix).
    if (next) layout.measure();
    setOpen(next);
    if (!next) setQuery("");
    setCursor(null);
  };

  const pick = (entry: PickerEntry) => {
    if (entry.connectionId && onSelectConnectionModel) {
      onSelectConnectionModel(entry.connectionId, entry.model);
    } else if (!groupedMode || entry.connectionId === selectedConnectionId) {
      onSelectModel(entry.model);
    } else {
      return;
    }
    setOpen(false);
    setQuery("");
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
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
        setCursor(filtered[(active + 1) % filtered.length]!.key);
        break;
      case "ArrowUp":
        event.preventDefault();
        setCursor(
          filtered[
            (Math.max(0, active) - 1 + filtered.length) % filtered.length
          ]!.key
        );
        break;
      case "Home":
        event.preventDefault();
        setCursor(filtered[0]!.key);
        break;
      case "End":
        event.preventDefault();
        setCursor(filtered[filtered.length - 1]!.key);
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

  const noModels = entries.length === 0;
  const showSearch = !noModels || (groupedMode && unavailable);
  const noMatch = !noModels && filtered.length === 0;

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
              aria-description={
                unavailable
                  ? t("conv.modelUnavailable", { model: selectedModel })
                  : (selectedModelLabel ?? undefined)
              }
              title={selectedModelLabel ?? t("conv.modelTagTitle")}
            >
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
          if (showSearch) {
            event.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        <PopoverHeader>
          <PopoverTitle>{t("conv.modelSection")}</PopoverTitle>
        </PopoverHeader>

        {showSearch && (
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
              aria-controls={filtered.length ? listId : undefined}
              aria-activedescendant={activeId}
              onChange={(event) => {
                setQuery(event.target.value);
                setCursor(null);
              }}
              onKeyDown={onKeyDown}
            />
          </div>
        )}

        {unavailable && (
          <p role="status" className="nex-composer-model-empty">
            {t("conv.modelUnavailable", {
              model: [routeName, selectedModel].filter(Boolean).join(" · "),
            })}
          </p>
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
            {Array.from(groups, ([id, rows]) => (
              <li
                key={id ?? ""}
                role={groupedMode ? "group" : "presentation"}
                aria-label={
                  groupedMode
                    ? (rows[0]?.entry.connectionName ?? id ?? undefined)
                    : undefined
                }
              >
                {groupedMode && (
                  <div
                    className="nex-composer-model-group-header"
                    aria-hidden="true"
                  >
                    {rows[0]?.entry.connectionName ?? id}
                  </div>
                )}
                {rows.map(({ entry, index }) => {
                  const lookup = capabilitiesByKey?.get(
                    `${entry.connectionId}::${entry.model}`
                  );
                  // Never render another route's metadata, even for identical slugs.
                  const cap = [lookup, capabilities].find(
                    (c) =>
                      c &&
                      c.connection_id === entry.connectionId &&
                      c.model_id === entry.model
                  );
                  const limit = cap?.context_window;
                  const context =
                    limit != null && limit > 0
                      ? formatCompactTokens(limit)
                      : t("common.unknown");
                  const details = [
                    cap?.field_sources?.context_window === "fallback_hint" &&
                    limit != null &&
                    limit > 0
                      ? t("conv.modelFallbackLimit", { value: context })
                      : context,
                    cap?.supports_tools && t("conv.capTools"),
                    cap?.supports_attachments && t("conv.capVision"),
                    cap?.supports_thinking && t("conv.capThinking"),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const description = [
                    entry.connectionName,
                    entry.model !== entry.label && entry.model,
                    t("conv.contextWindow") + ": " + details,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  const disabled =
                    groupedMode &&
                    !onSelectConnectionModel &&
                    entry.connectionId !== selectedConnectionId;
                  return (
                    <div
                      key={entry.key}
                      id={optionId(index)}
                      role="option"
                      aria-label={entry.label}
                      aria-description={description}
                      aria-selected={entry === selection}
                      aria-disabled={disabled || undefined}
                      data-active={index === active ? "true" : undefined}
                      data-connection-id={entry.connectionId ?? undefined}
                      className="nex-composer-model-option"
                      onMouseEnter={() => setCursor(entry.key)}
                      onClick={() => pick(entry)}
                    >
                      <div className="nex-composer-model-option-body">
                        <span
                          className="nex-composer-model-option-name"
                          title={entry.label}
                        >
                          {entry.label}
                        </span>
                        {entry.model !== entry.label && (
                          <span className="nex-composer-model-option-id">
                            {entry.model}
                          </span>
                        )}
                        {(groupedMode || cap) && (
                          <span
                            className="nex-composer-model-option-meta"
                            title={t("conv.contextWindow")}
                          >
                            {details}
                          </span>
                        )}
                      </div>
                      {entry === selection && (
                        <CheckIcon
                          className="nex-composer-model-option-check"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  );
                })}
              </li>
            ))}
          </ul>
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
