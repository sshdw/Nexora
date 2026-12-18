import type { StringKey } from "../../lib/strings";
import type { CatalogObservation, ConnectionTestResult } from "../../lib/tauri";
import { useStrings } from "../../lib/useLocale";

const failures: Partial<Record<ConnectionTestResult["category"], StringKey>> = {
  forbidden: "settings.catalogForbidden",
  auth_failed: "settings.catalogAuthFailed",
  rate_limited: "settings.catalogLimited",
  listing_unavailable: "settings.catalogMissing",
};

export default function CatalogCheckFeedback({
  check,
  fixedRoute = true,
  observation,
}: {
  check?: ConnectionTestResult | "pending";
  fixedRoute?: boolean;
  observation?: CatalogObservation;
}) {
  const { t } = useStrings();
  const observationLabel = observation ? t(`settings.catalogObservation.${observation.freshness}`) : null;
  const observedTime = observation?.observed_at
    ? new Date(observation.observed_at * 1000).toLocaleString()
    : null;
  const stamp = observationLabel && (
    <p className="nex-settings-hint">
      {observedTime ? t("settings.catalogObservedAt", { state: observationLabel, time: observedTime }) : observationLabel}
    </p>
  );
  if (!check) return stamp;
  if (check === "pending") {
    return <p role="status">{t("settings.catalogSavedChecking")}</p>;
  }
  const failure = failures[check.category] ?? "settings.catalogFailed";
  return (
    <>
    <p
      className={"nex-provider-test-result" + (check.ok ? " is-ok" : " is-error")}
      role={check.ok ? "status" : "alert"}
    >
      {check.ok
        ? t("settings.catalogReachable", { count: check.discovered_count, ms: check.latency_ms })
        : fixedRoute ? t(failure) : check.hint}
    </p>
    {stamp}
    </>
  );
}
