//! Agent section: autonomy mode + run cost limit (AC-208 split, per the
//! review §3.1 plan — JSX moved verbatim from `SettingsView.tsx`). The
//! spend draft state stays in the parent so a section round trip preserves
//! it exactly as before the split.

import type { AccessProfile, ResolvedSettingEntry } from "../../lib/tauri";
import type { AutonomyStore } from "../../lib/useAutonomy";
import type { SpendLimitStore } from "../../lib/useSpendLimit";
import { useStrings } from "../../lib/useLocale";
import AccessProfileControl from "../AccessProfileControl";
import SegmentedGroup from "../SegmentedGroup";
import { AUTONOMY_LABELS, AUTONOMY_MODES } from "./model";
import SettingSourceBadge from "./SettingSourceBadge";

export interface AgentSectionProps {
  autonomy: AutonomyStore;
  /** Per-run spend guard store (its error renders under the field). */
  spendLimit: SpendLimitStore;
  /** Persisted limit as displayed (draft when the parent holds one). */
  spendValue: string;
  onSpendDraftChange: (value: string) => void;
  onSpendCommit: () => void;
  onAutonomyChange: (mode: AutonomyStore["mode"]) => void;
  effectiveAccessProfile?: AccessProfile;
  onAccessProfileChange?: (
    profile: AccessProfile,
    options?: { acknowledgeFullAccess?: boolean }
  ) => Promise<string | null> | void;
  effectiveAutonomy?: AutonomyStore["mode"];
  resolvedEntries?: Record<string, ResolvedSettingEntry> | null;
}

export default function AgentSection({
  autonomy,
  spendLimit,
  spendValue,
  onSpendDraftChange,
  onSpendCommit,
  onAutonomyChange,
  effectiveAccessProfile,
  onAccessProfileChange,
  effectiveAutonomy,
  resolvedEntries,
}: AgentSectionProps) {
  const { t } = useStrings();
  const accessStore =
    effectiveAccessProfile !== undefined || onAccessProfileChange !== undefined
      ? {
          ...autonomy.access,
          profile: effectiveAccessProfile ?? autonomy.access.profile,
          setProfile: async (
            profile: AccessProfile,
            options?: { acknowledgeFullAccess?: boolean }
          ) => {
            if (onAccessProfileChange) {
              const result = await onAccessProfileChange(profile, options);
              return result ?? null;
            }
            return autonomy.access.setProfile(profile, options);
          },
        }
      : autonomy.access;

  return (
    <section className="nex-settings-section" aria-labelledby="agent-heading">
      <div className="nex-settings-section-head">
        <h3 id="agent-heading" className="nex-settings-heading">
          {t("settings.sectionAgent")}
        </h3>
        <p className="nex-settings-hint">{t("settings.agentHint")}</p>
      </div>

      <div className="nex-settings-group">
        <div className="nex-settings-row">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <span className="nex-settings-row-title">{t("access.label")}</span>
              <SettingSourceBadge
                entry={resolvedEntries?.["agent.access_profile"]}
              />
            </div>
          </div>
          <div className="nex-settings-row-control">
            <AccessProfileControl store={accessStore} showLabel={false} />
          </div>
        </div>

        <div className="nex-settings-row">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <span className="nex-settings-row-title" id="autonomy-label">
                {t("settings.autonomyLabel")}
              </span>
              <SettingSourceBadge entry={resolvedEntries?.["agent.autonomy"]} />
            </div>
            <p className="nex-settings-row-desc">{t("settings.autonomyHint")}</p>
            {autonomy.error && (
              <p className="nex-settings-error nex-fade-in" role="alert">
                {autonomy.error}
              </p>
            )}
          </div>
          <div className="nex-settings-row-control">
            <SegmentedGroup
              labelledBy="autonomy-label"
              value={effectiveAutonomy ?? autonomy.mode}
              onChange={(mode) => void onAutonomyChange(mode)}
              options={AUTONOMY_MODES.map((mode) => ({
                value: mode,
                label: t(AUTONOMY_LABELS[mode]),
              }))}
            />
          </div>
        </div>

        <div className="nex-settings-row">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <label className="nex-settings-row-title" htmlFor="spend-limit">
                {t("settings.spendLabel")}
              </label>
              <SettingSourceBadge
                entry={resolvedEntries?.["agent.spend_limit_micro_usd"]}
              />
            </div>
            <p className="nex-settings-row-desc">{t("settings.spendHint")}</p>
            {spendLimit.error && (
              <p className="nex-settings-error nex-fade-in" role="alert">
                {spendLimit.error.message}
              </p>
            )}
          </div>
          <div className="nex-settings-row-control">
            <input
              id="spend-limit"
              className="nex-input nex-settings-num-lg nex-settings-num-wide"
              type="text"
              value={spendValue}
              placeholder={t("settings.spendPh")}
              onChange={(event) => onSpendDraftChange(event.target.value)}
              onBlur={onSpendCommit}
              onKeyDown={(event) => {
                // shortcut:settings.spend-commit.
                if (event.key === "Enter") onSpendCommit();
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
