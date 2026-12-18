//! Agent section: access profile + run cost limit (AC-208 split, Stage 15 #54 / E3).
//! The spend draft state stays in the parent so a section round trip preserves
//! it cleanly.

import type { Locale } from "../../lib/strings";
import type { AccessProfile, ResolvedSettingEntry } from "../../lib/tauri";
import type { SetAccessProfileOptions } from "../../lib/useAccessProfile";
import type { AutonomyStore } from "../../lib/useAutonomy";
import type { SpendLimitStore } from "../../lib/useSpendLimit";
import { useStrings } from "../../lib/useLocale";
import AccessProfileControl from "../AccessProfileControl";
import SandboxStatusBadge from "../SandboxStatusBadge";
import SettingSourceBadge from "./SettingSourceBadge";

export interface AgentSectionProps {
  autonomy: AutonomyStore;
  /** Per-run spend guard store (its error renders under the field). */
  spendLimit: SpendLimitStore;
  /** Persisted limit as displayed (draft when the parent holds one). */
  spendValue: string;
  onSpendDraftChange: (value: string) => void;
  onSpendCommit: () => void;
  accessWriteLocked?: boolean;
  accessFeedback?: {
    saving: boolean;
    error: string | null;
    scope: string | object;
    completionId?: number;
    onCompletionShown: (id: number) => void;
  };
  effectiveAccessProfile?: AccessProfile;
  onAccessProfileChange?: (
    profile: AccessProfile,
    options?: SetAccessProfileOptions
  ) => Promise<string | null> | void;
  resolvedEntries?: Record<string, ResolvedSettingEntry> | null;
  workspaceRoot: string | null;
  locale: Locale;
}

export default function AgentSection({
  autonomy,
  spendLimit,
  spendValue,
  onSpendDraftChange,
  onSpendCommit,
  accessWriteLocked,
  accessFeedback,
  effectiveAccessProfile,
  onAccessProfileChange,
  resolvedEntries,
  workspaceRoot,
  locale,
}: AgentSectionProps) {
  const { t } = useStrings();
  const accessStore =
    effectiveAccessProfile !== undefined || onAccessProfileChange !== undefined
      ? {
          ...autonomy.access,
          ...accessFeedback,
          profile: effectiveAccessProfile ?? autonomy.access.profile,
          setProfile: async (
            profile: AccessProfile,
            options?: SetAccessProfileOptions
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

      <div className="nex-settings-status-row">
        <SandboxStatusBadge workspaceRoot={workspaceRoot} locale={locale} />
      </div>

      <div className="nex-settings-group">
        <div className="nex-settings-row nex-settings-row-stacked">
          <div className="nex-settings-row-info">
            <div className="nex-settings-label-row">
              <span className="nex-settings-row-title">{t("access.label")}</span>
              <SettingSourceBadge
                entry={resolvedEntries?.["agent.access_profile"]}
              />
            </div>
          </div>
          <div className="nex-settings-row-control">
            <AccessProfileControl
              store={accessStore}
              showLabel={false}
              activationLocked={accessWriteLocked}
              feedbackScope={accessFeedback?.scope}
              saveCompletionId={accessFeedback?.completionId}
              onSaveCompletionShown={accessFeedback?.onCompletionShown}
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
