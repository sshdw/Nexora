//! Advanced section: feature flags as editable toggles plus the read-only
//! routing-profile / MCP-server / agent-preset summaries, collapsed behind
//! details (AC-208 split, per the review §3.1 plan — JSX moved verbatim from
//! `SettingsView.tsx`; summaries come from `settings/model.ts`). The loaded
//! power-key values stay in the parent (once-per-mount fetch).

import type { Locale } from "../../lib/strings";
import type { ResolvedSettingEntry } from "../../lib/tauri";
import { useStrings } from "../../lib/useLocale";
import {
  FLAG_DEFS,
  MCP_SERVERS_KEY,
  PRESET_KEY,
  ROUTING_AGENT_KEY,
  ROUTING_CHAT_KEY,
  summarizeMcpServers,
  summarizeRoutingProfile,
} from "./model";
import { Switch } from "../ui/switch";
import SettingSourceBadge from "./SettingSourceBadge";

function formatFlagLabel(name: string): string {
  const spaced = name.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export interface AdvancedSectionProps {
  locale: Locale;
  /** Power-key raw values loaded once on mount; `null` = still loading. */
  advancedValues: Record<string, string | null> | null;
  advancedError: string | null;
  flagValues: Record<string, boolean>;
  /** The flag whose toggle is being persisted (disables the whole group). */
  flagsSaving: string | null;
  flagsError: string | null;
  onFlagToggle: (name: string, next: boolean) => void;
  resolvedEntries?: Record<string, ResolvedSettingEntry> | null;
}

export default function AdvancedSection({
  locale,
  advancedValues,
  advancedError,
  flagValues,
  flagsSaving,
  flagsError,
  onFlagToggle,
  resolvedEntries,
}: AdvancedSectionProps) {
  const { t } = useStrings();
  const resolvePowerVal = (key: string): string | null => {
    const layered = resolvedEntries?.[key];
    if (
      layered &&
      (layered.source === "project" ||
        layered.source === "session" ||
        layered.source === "personal")
    ) {
      return layered.value;
    }
    return advancedValues?.[key] ?? layered?.value ?? null;
  };
  // Advanced: power keys, demarked and collapsed. Flags are simple booleans
  // (same true/false domain the backend gate accepts) so they get toggles;
  // routing profiles, MCP servers, and the agent preset are complex JSON
  // the UI does not edit — they stay visible but read-only.
  return (
    <section
      className="nex-settings-section"
      aria-labelledby="advanced-heading"
    >
      <div className="nex-settings-section-head">
        <h3 id="advanced-heading" className="nex-settings-heading">
          {t("settings.sectionAdvanced")}
        </h3>
        <p className="nex-settings-hint">{t("settings.advancedHint")}</p>
      </div>
      {advancedError && (
        <p className="nex-settings-error nex-fade-in" role="alert">
          {advancedError}
        </p>
      )}

      <div className="nex-settings-field">
        <span className="nex-settings-label" id="flags-label">
          {t("settings.flagsLabel")}
        </span>
        <p className="nex-settings-hint">{t("settings.flagsHint")}</p>
        <div
          className="nex-settings-group nex-flag-list"
          role="group"
          aria-labelledby="flags-label"
        >
          {FLAG_DEFS.map((flag) => {
            const label = formatFlagLabel(flag.name);
            return (
              <div key={flag.name} className="nex-settings-row">
                <div className="nex-settings-row-info">
                  <label
                    className="nex-settings-row-title nex-flag-title"
                    htmlFor={`flag-${flag.name}`}
                  >
                    {label}
                  </label>
                  <p
                    id={`flag-${flag.name}-hint`}
                    className="nex-settings-row-desc"
                  >
                    {t(flag.descriptionKey)}
                  </p>
                </div>
                <div className="nex-settings-row-control nex-flag-control">
                  <span className="nex-flag-status">
                    {flag.enforced
                      ? t("settings.enforced")
                      : t("settings.resolvedOnly")}
                  </span>
                  <Switch
                    id={`flag-${flag.name}`}
                    checked={flagValues[flag.name] ?? true}
                    disabled={flagsSaving !== null}
                    onCheckedChange={(checked) =>
                      onFlagToggle(flag.name, checked)
                    }
                    aria-describedby={`flag-${flag.name}-hint`}
                  />
                </div>
              </div>
            );
          })}
        </div>
        {flagsError && (
          <p className="nex-settings-error nex-fade-in" role="alert">
            {flagsError}
          </p>
        )}
      </div>

      <div className="nex-settings-subsections">
        <div className="nex-settings-subsection">
          <div className="nex-settings-subsection-head">
            <h4 className="nex-settings-subsection-title">
              {t("settings.routingTitle")}
            </h4>
            <p className="nex-settings-subsection-hint">
              {t("settings.routingHint")}
            </p>
          </div>
          <div className="nex-settings-kv-row">
            <div className="nex-settings-label-row">
              <span className="nex-settings-label">
                {t("settings.chatProfile")}
              </span>
              <SettingSourceBadge entry={resolvedEntries?.[ROUTING_CHAT_KEY]} />
            </div>
            <p className="nex-settings-value nex-settings-kv-value">
              {advancedValues === null
                ? t("common.loading")
                : summarizeRoutingProfile(
                    resolvePowerVal(ROUTING_CHAT_KEY),
                    locale
                  )}
            </p>
          </div>
          <div className="nex-settings-kv-row">
            <div className="nex-settings-label-row">
              <span className="nex-settings-label">
                {t("settings.agentProfile")}
              </span>
              <SettingSourceBadge
                entry={resolvedEntries?.[ROUTING_AGENT_KEY]}
              />
            </div>
            <p className="nex-settings-value nex-settings-kv-value">
              {advancedValues === null
                ? t("common.loading")
                : summarizeRoutingProfile(
                    resolvePowerVal(ROUTING_AGENT_KEY),
                    locale
                  )}
            </p>
          </div>
        </div>

        <div className="nex-settings-subsection">
          <div className="nex-settings-subsection-head">
            <h4 className="nex-settings-subsection-title">
              {t("settings.mcpTitle")}
            </h4>
            <p className="nex-settings-subsection-hint">
              {t("settings.mcpHint")}
            </p>
          </div>
          <div className="nex-settings-kv-row">
            <div className="nex-settings-label-row">
              <span className="nex-settings-label">
                {t("settings.mcpServers")}
              </span>
              <SettingSourceBadge entry={resolvedEntries?.[MCP_SERVERS_KEY]} />
            </div>
            <p className="nex-settings-value nex-settings-kv-value">
              {advancedValues === null
                ? t("common.loading")
                : summarizeMcpServers(
                    resolvePowerVal(MCP_SERVERS_KEY),
                    locale
                  )}
            </p>
          </div>
        </div>

        <div className="nex-settings-subsection">
          <div className="nex-settings-subsection-head">
            <h4 className="nex-settings-subsection-title">
              {t("settings.presetTitle")}
            </h4>
            <p className="nex-settings-subsection-hint">
              {t("settings.presetHint")}
            </p>
          </div>
          <div className="nex-settings-kv-row">
            <div className="nex-settings-label-row">
              <span className="nex-settings-label">
                {t("settings.presetLabel")}
              </span>
              <SettingSourceBadge entry={resolvedEntries?.[PRESET_KEY]} />
            </div>
            <p className="nex-settings-value nex-settings-kv-value">
              {advancedValues === null
                ? t("common.loading")
                : (resolvePowerVal(PRESET_KEY) ?? t("settings.presetUnset"))}
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
