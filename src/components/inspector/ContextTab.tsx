//! Context tab inside RightOverviewPanel (Stage 13 UI-PR 5, `#28`).
//! Reuses `conversationContextStats`, `compactConversationContext`, and
//! `ContextPanel` to present token usage, System / Messages / Tools breakdown,
//! context budget slider, and one-click `Compact now` inside the right panel.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  isFallbackContextWindow,
  resolveContextWindow,
  resolveUsagePercent,
} from "../../lib/contextUsage";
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

  const resolvedWindow = resolveContextWindow(stats);
  const fallbackWindow = isFallbackContextWindow(stats);
  const usagePercent = resolveUsagePercent(stats, resolvedWindow);
  const bd = stats?.category_breakdown;
  const estimatedTotal = bd
    ? bd.system_skills_tokens +
      bd.messages_tokens +
      bd.attachments_tokens +
      bd.tool_output_tokens
    : 0;
  const modelName = selectedModel ?? stats?.model ?? null;
  const windowLabel =
    resolvedWindow !== null
      ? t("ctx.windowLabel", { window: formatCompactTokens(resolvedWindow) })
      : null;
  const modelParts = [modelName, windowLabel].filter(
    (part): part is string => Boolean(part)
  );

  let headlineText = t("ctx.noTokenDataYet");
  let percentText: string | null = null;
  if (stats !== null) {
    if (stats.has_token_data && resolvedWindow !== null) {
      headlineText = t("ctx.usedReading", {
        used: formatCompactTokens(stats.total_tokens),
        limit: formatCompactTokens(resolvedWindow),
      });
      if (usagePercent !== null) {
        percentText = `${formatUsagePercent(usagePercent)}%`;
      }
    } else if (stats.has_token_data) {
      headlineText = `${formatCompactTokens(stats.total_tokens)} / ${t("ctx.windowUnknown")}`;
    } else if (estimatedTotal > 0) {
      headlineText =
        resolvedWindow !== null
          ? t("ctx.estimatedReading", {
              used: formatCompactTokens(estimatedTotal),
              limit: formatCompactTokens(resolvedWindow),
            })
          : t("ctx.estimatedReadingOnly", {
              used: formatCompactTokens(estimatedTotal),
            });
      if (resolvedWindow !== null) {
        percentText = `~${formatUsagePercent((estimatedTotal / resolvedWindow) * 100)}%`;
      }
    }
  }

  return (
    <div className="nex-inspector-scroll">
      <div className="nex-context-inspector-head">
        <div className="nex-context-inspector-top">
          <div className="nex-context-inspector-title-group">
            <h2 className="nex-context-inspector-title">
              {t("inspector.tabContext")}
            </h2>
            {modelParts.length > 0 && (
              <span
                className="nex-context-inspector-sub"
                title={
                  fallbackWindow ? t("ctx.windowModelDefault") : undefined
                }
              >
                {modelParts.join(" · ")}
              </span>
            )}
          </div>
          <Button
            variant="secondary"
            size="sm"
            className="nex-context-compact-btn"
            disabled={compacting || stats === null}
            onClick={() => void handleCompact()}
          >
            {compacting
              ? t("ctx.compacting")
              : t("inspector.contextCompactNow")}
          </Button>
        </div>

        {stats !== null && (
          <div className="nex-context-inspector-reading">
            <span
              className={
                "nex-context-inspector-headline" +
                (!stats.has_token_data && estimatedTotal === 0
                  ? " is-empty"
                  : "")
              }
            >
              {headlineText}
            </span>
            {percentText !== null && (
              <span className="nex-context-inspector-percent">
                {percentText}
              </span>
            )}
          </div>
        )}
      </div>

      {feedback && (
        <p
          className={
            "nex-context-compact-feedback" +
            (feedback.kind === "error" ? " is-error" : " is-ok")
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
