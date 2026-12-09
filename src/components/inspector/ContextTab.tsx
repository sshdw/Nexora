//! Context tab inside RightOverviewPanel (Stage 13 UI-PR 5, `#28`).
//! Reuses `conversationContextStats`, `compactConversationContext`, and
//! `ContextPanel` to present token usage, System / Messages / Tools breakdown,
//! context budget slider, and one-click `Compact now` inside the right panel.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  compactConversationContext,
  conversationContextStats,
  type CompactionResult,
  type ConversationContextStats,
} from "../../lib/tauri";
import { useStrings } from "../../lib/useLocale";
import Button from "../Button";
import ContextPanel from "../ContextPanel";
import { formatCompactTokens, formatUsagePercent } from "../ContextRing";
import LoadingIndicator from "../LoadingIndicator";
import { GaugeIcon } from "../icons";
import PanelEmptyState from "./PanelEmptyState";

export interface ContextTabProps {
  conversationId: number | null;
  selectedConnectionId?: string | null;
  selectedModel?: string | null;
  revision?: string;
  onCompacted?: (result: CompactionResult) => void;
}

export default function ContextTab({
  conversationId,
  selectedConnectionId = null,
  selectedModel = null,
  revision = "",
  onCompacted,
}: ContextTabProps) {
  const { t } = useStrings();
  const [stats, setStats] = useState<ConversationContextStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: "status" | "error";
    text: string;
  } | null>(null);

  const activeConversationIdRef = useRef<number | null>(conversationId);
  activeConversationIdRef.current = conversationId;
  const prevConversationIdRef = useRef<number | null>(conversationId);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchStats = useCallback(async () => {
    if (conversationId === null) return null;
    const hasSelection = Boolean(selectedConnectionId && selectedModel);
    return hasSelection
      ? conversationContextStats(conversationId, {
          connectionId: selectedConnectionId,
          modelId: selectedModel,
        })
      : conversationContextStats(conversationId);
  }, [conversationId, selectedConnectionId, selectedModel]);

  useEffect(() => {
    const conversationChanged =
      prevConversationIdRef.current !== conversationId;
    prevConversationIdRef.current = conversationId;
    if (conversationChanged) {
      setStats(null);
      setFeedback(null);
      setCompacting(false);
    }
    if (conversationId === null) {
      setStats(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    fetchStats()
      .then((next) => {
        if (!cancelled) setStats(next);
      })
      .catch(() => {
        if (!cancelled) setStats(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, fetchStats, revision]);

  const handleCompact = useCallback(async () => {
    if (compacting || conversationId === null) return;
    const targetConversationId = conversationId;
    setCompacting(true);
    setFeedback(null);
    try {
      const hasSelection = Boolean(selectedConnectionId && selectedModel);
      const result = hasSelection
        ? await compactConversationContext(targetConversationId, {
            connectionId: selectedConnectionId,
            modelId: selectedModel,
          })
        : await compactConversationContext(targetConversationId);
      if (
        !mountedRef.current ||
        activeConversationIdRef.current !== targetConversationId
      ) {
        return;
      }
      if (result.status === "scheduled") {
        setFeedback({ kind: "status", text: t("ctx.compactedScheduled") });
      } else if (result.status === "nothing_to_compact") {
        setFeedback({ kind: "status", text: t("ctx.compactedNothing") });
      } else {
        setFeedback({
          kind: "status",
          text: t("ctx.compactedNotice", {
            summarized: result.summarized_messages,
            retained: result.retained_messages,
          }),
        });
      }
      onCompacted?.(result);
      const nextStats = await fetchStats().catch(() => null);
      if (
        !mountedRef.current ||
        activeConversationIdRef.current !== targetConversationId
      ) {
        return;
      }
      if (nextStats) setStats(nextStats);
    } catch {
      if (
        mountedRef.current &&
        activeConversationIdRef.current === targetConversationId
      ) {
        setFeedback({ kind: "error", text: t("ctx.compactFailed") });
      }
    } finally {
      if (
        mountedRef.current &&
        activeConversationIdRef.current === targetConversationId
      ) {
        setCompacting(false);
      }
    }
  }, [
    compacting,
    conversationId,
    fetchStats,
    onCompacted,
    selectedConnectionId,
    selectedModel,
    t,
  ]);

  if (conversationId === null) {
    return (
      <div className="nex-inspector-scroll">
        <PanelEmptyState
          icon={<GaugeIcon size={20} />}
          title={t("inspector.contextEmptyTitle")}
          description={t("inspector.contextNoConversation")}
        />
      </div>
    );
  }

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
  const known =
    stats !== null && stats.has_token_data && resolvedWindow !== null;

  return (
    <div className="nex-inspector-scroll">
      <div className="nex-context-inspector-head">
        <div className="nex-context-inspector-summary">
          <span className="nex-context-inspector-headline">
            {known && stats !== null && resolvedWindow !== null
              ? `${formatCompactTokens(stats.total_tokens)} / ${formatCompactTokens(resolvedWindow)} (${formatUsagePercent(stats.usage_percent)}%)`
              : stats?.has_token_data
                ? `${formatCompactTokens(stats.total_tokens)} / ${t("ctx.windowUnknown")}`
                : t("ctx.noTokenData")}
          </span>
          <span className="nex-context-inspector-sub">
            {t("conv.contextWindow")}
          </span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          disabled={compacting || stats === null}
          onClick={() => void handleCompact()}
        >
          {compacting
            ? t("ctx.compacting")
            : t("inspector.contextCompactNow")}
        </Button>
      </div>

      {feedback && (
        <p
          className={
            feedback.kind === "error"
              ? "nex-composer-error"
              : "nex-context-compact-feedback"
          }
          role={feedback.kind === "error" ? "alert" : "status"}
        >
          {feedback.text}
        </p>
      )}

      {loading && stats === null ? (
        <LoadingIndicator label={t("inspector.contextLoading")} size="sm" />
      ) : (
        <ContextPanel conversationId={conversationId} stats={stats} />
      )}
    </div>
  );
}
