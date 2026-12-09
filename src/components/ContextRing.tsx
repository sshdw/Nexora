//! Context-window ring trigger (Stage 13 UI-PR 6).
//!
//! A compact donut in the composer's bottom row, left of the model trigger.
//! The source is `conversationContextStats`; the ring refreshes when the
//! conversation changes and whenever the pane's run revision moves (run
//! events), never on a timer.
//!
//! Hover shows a crisp 1-line `<Tooltip>` with current usage; clicking
//! toggles the Right Overview Panel directly to the `Context` tab (closing it
//! if already open on `Context`), eliminating the duplicated popover.
//!
//! `has_token_data: false` is a real state, not zero: the ring shows a
//! SOLID, faint boundary track and reads `n/a`. Nothing here estimates tokens,
//! cache hit rate, balance or quota.

import { useCallback, useEffect, useState } from "react";

import {
  conversationContextStats,
  type ConversationContextStats,
} from "../lib/tauri";
import { useStrings } from "../lib/useLocale";
import Tooltip from "./Tooltip";
import { Button } from "./ui/button";
import { ContextRingIcon } from "./icons";

export interface ContextRingProps {
  conversationId: number;
  /** Content signature from the pane: changes when a run event arrives. */
  revision: string;
  /** Optional active connection id for capability-backed window lookup. */
  selectedConnectionId?: string | null;
  /** Optional active model id for capability-backed window lookup. */
  selectedModel?: string | null;
  /** Toggle/open the Right Overview Panel directly on the Context tab. */
  onToggleContext?: () => void;
  /** Whether the Right Overview Panel is currently open on the Context tab. */
  contextOpen?: boolean;
}

/** Compact K/M formatting for context token counts. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  const abs = Math.abs(value);
  const trim = (n: number): string =>
    n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, "");
  if (abs < 1_000) return String(Math.round(value));
  if (abs < 1_000_000) return `${trim(value / 1_000)}K`;
  return `${trim(value / 1_000_000)}M`;
}

/** Format context usage percentage cleanly (`0.4` for sub-1%, integer for >=1%). */
export function formatUsagePercent(percent: number): string {
  if (!Number.isFinite(percent)) return "0";
  if (percent > 0 && percent < 1) {
    return percent < 0.1 ? "<0.1" : percent.toFixed(1);
  }
  return String(Math.round(percent));
}

export default function ContextRing({
  conversationId,
  revision,
  selectedConnectionId = null,
  selectedModel = null,
  onToggleContext,
  contextOpen = false,
}: ContextRingProps) {
  const { t } = useStrings();
  const [stats, setStats] = useState<ConversationContextStats | null>(null);

  const fetchStats = useCallback(async () => {
    const hasSelection = Boolean(selectedConnectionId && selectedModel);
    return hasSelection
      ? conversationContextStats(conversationId, {
          connectionId: selectedConnectionId,
          modelId: selectedModel,
        })
      : conversationContextStats(conversationId);
  }, [conversationId, selectedConnectionId, selectedModel]);

  useEffect(() => {
    let cancelled = false;
    fetchStats()
      .then((next) => {
        if (!cancelled) setStats(next);
      })
      .catch(() => {
        if (!cancelled) setStats(null);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchStats, revision]);

  const resolvedWindow =
    stats === null
      ? null
      : stats.context_window !== undefined
        ? stats.context_window !== null && stats.context_window > 0
          ? stats.context_window
          : null
        : stats.context_limit > 0
          ? stats.context_limit
          : null;
  const windowUnknown = stats !== null && resolvedWindow === null;
  const known = stats !== null && stats.has_token_data && !windowUnknown;
  const percent = known && stats !== null ? stats.usage_percent : null;
  const displayPercent =
    known && stats !== null ? formatUsagePercent(stats.usage_percent) : null;

  const tooltipLabel =
    known && stats !== null && resolvedWindow !== null && displayPercent !== null
      ? t("conv.contextTooltip", {
          used: formatCompactTokens(stats.total_tokens),
          limit: formatCompactTokens(resolvedWindow),
          percent: displayPercent,
        })
      : windowUnknown && stats !== null && stats.has_token_data
        ? t("conv.contextTooltipUnknown", {
            used: formatCompactTokens(stats.total_tokens),
          })
        : t("conv.contextTooltipNa");

  const label =
    known && displayPercent !== null
      ? t("conv.contextAria", { percent: displayPercent })
      : windowUnknown
        ? t("conv.contextAriaUnknown")
        : t("conv.contextAriaNa");

  return (
    <Tooltip label={tooltipLabel} side="top" align="end">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={
          "nex-composer-context-trigger" + (contextOpen ? " is-active" : "")
        }
        aria-label={label}
        aria-pressed={contextOpen || undefined}
        data-context={known ? "value" : windowUnknown ? "unknown" : "na"}
        onClick={onToggleContext}
      >
        <ContextRingIcon percent={percent} size={16} />
      </Button>
    </Tooltip>
  );
}
