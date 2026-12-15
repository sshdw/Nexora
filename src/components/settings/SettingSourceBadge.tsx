//! Provenance badge showing where a layered setting's effective value came
//! from (`Session` | `Project` | `Personal` | `Default`) and whether an
//! untrusted project `.nexora/` override was blocked by security policy.

import type { ResolvedSettingEntry, SettingSource } from "../../lib/tauri";
import type { StringKey } from "../../lib/strings";
import { useStrings } from "../../lib/useLocale";

const SOURCE_KEY: Record<SettingSource, StringKey> = {
  session: "settings.sourceSession",
  project: "settings.sourceProject",
  personal: "settings.sourcePersonal",
  default: "settings.sourceDefault",
};

export interface SettingSourceBadgeProps {
  entry?: ResolvedSettingEntry | null;
}

export default function SettingSourceBadge({ entry }: SettingSourceBadgeProps) {
  const { t } = useStrings();
  if (!entry) return null;
  const showSource = entry.source === "project" || entry.source === "session";
  const showBlocked = Boolean(entry.blocked_project_value);
  if (!showSource && !showBlocked) return null;
  return (
    <span className="nex-setting-provenance">
      {showSource && (
        <span className="nex-setting-source-badge" data-source={entry.source}>
          {t(SOURCE_KEY[entry.source])}
        </span>
      )}
      {showBlocked && (
        <span
          className="nex-setting-source-badge nex-setting-source-blocked"
          title={entry.blocked_reason ?? t("settings.sourceBlocked")}
        >
          {t("settings.sourceBlocked")}
        </span>
      )}
    </span>
  );
}
