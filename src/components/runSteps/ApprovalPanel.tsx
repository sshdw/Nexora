//! Compact approval prompt for a parked agent run (`#24`, Stage 13 UI-PR 4).
//!
//! Pinned above the Composer in `.nex-composer-adjacent` (or inline if rendered
//! directly). Shows a human-readable title + 1-block command/target + compact
//! `Deny [Esc]` and monochrome primary `Allow once [↵]` (with a split `⌄`
//! dropdown offering `Always in this conversation` strictly when backend M04
//! rules allow reuse — never for `execute_command`, `web_search`, or `web_fetch`).

import { memo, useEffect, useState } from "react";

import type { AgentRunView } from "../../lib/useAgentRun";
import { useStrings } from "../../lib/useLocale";
import { useReducedMotion } from "../../lib/useReducedMotion";
import {
  ChevronDownIcon,
  FileTextIcon,
  GlobeIcon,
  HandIcon,
  TerminalIcon,
} from "../icons";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "../ui/popover";
import { formatApprovalTarget, formatCountdown, remainingSecs } from "./labels";

function ApprovalToolIcon({ name }: { name: string }) {
  if (name === "execute_command") return <TerminalIcon size={16} />;
  if (name === "web_search" || name === "web_fetch") {
    return <GlobeIcon size={16} />;
  }
  if (name === "write_file" || name === "edit_file") {
    return <FileTextIcon size={16} />;
  }
  return <HandIcon size={16} />;
}

function approvalHeadline(
  pending: NonNullable<AgentRunView["pending_approval"]>,
  t: ReturnType<typeof useStrings>["t"]
): string {
  if (pending.name === "execute_command") {
    return t("agent.approvalAllowCommandTitle");
  }
  if (pending.name === "web_search" || pending.name === "web_fetch") {
    return t("agent.approvalAllowWebTitle");
  }
  if (pending.metadata?.sensitive_write) {
    return t("agent.approvalAllowSensitiveWriteTitle");
  }
  if (pending.name === "write_file" || pending.name === "edit_file") {
    return t("agent.approvalAllowWriteTitle");
  }
  return t("agent.approvalAllowToolTitle", { name: pending.name });
}

export interface ApprovalPanelProps {
  run: AgentRunView;
  onResolveApproval: (
    runId: number,
    callId: string,
    approved: boolean,
    scope?: "single" | "group"
  ) => void;
}

function ApprovalPanel({ run, onResolveApproval }: ApprovalPanelProps) {
  const { locale, t } = useStrings();
  const reduceMotion = useReducedMotion();
  const pending = run.status === "interrupted" ? null : run.pending_approval;
  const pendingDeadline = pending && pending.timeout_secs > 0 ? pending : null;
  const pendingId = pending?.call_id ?? null;

  const [menuOpen, setMenuOpen] = useState(false);
  const [now, setNow] = useState<number>(() => Date.now() / 1000);
  useEffect(() => {
    setNow(Date.now() / 1000);
    setMenuOpen(false);
  }, [pendingId]);

  const remaining = pendingDeadline
    ? remainingSecs(
        pendingDeadline.timeout_secs,
        pendingDeadline.requested_at,
        now
      )
    : null;
  const underMinute = remaining !== null && remaining <= 60;

  useEffect(() => {
    if (!pendingDeadline || reduceMotion) return;
    const intervalMs = underMinute ? 1000 : 30000;
    const id = window.setInterval(() => setNow(Date.now() / 1000), intervalMs);
    return () => window.clearInterval(id);
  }, [pendingDeadline, pendingId, reduceMotion, underMinute]);

  useEffect(() => {
    if (!pendingDeadline || !reduceMotion) return;
    if (remaining === null || remaining <= 0) return;
    const id = window.setTimeout(
      () => setNow(Date.now() / 1000),
      remaining * 1000
    );
    return () => window.clearTimeout(id);
  }, [pendingDeadline, pendingId, reduceMotion, remaining]);

  const approvalElapsed = remaining !== null && remaining <= 0;
  const [elapsedSeen, setElapsedSeen] = useState(false);
  useEffect(() => {
    if (approvalElapsed) setElapsedSeen(true);
  }, [approvalElapsed]);
  useEffect(() => {
    if (pendingId !== null) setElapsedSeen(false);
  }, [pendingId]);

  if (!pending) {
    if (run.status === "cancelled" && elapsedSeen) {
      return (
        <p
          className="nex-agent-approval-timeout nex-agent-approval-timeout-confirmed"
          role="status"
        >
          {t("agent.approvalExpired")}
        </p>
      );
    }
    return null;
  }

  const targetSummary = formatApprovalTarget(pending.arguments);
  const canAllowForRun =
    pending.name !== "execute_command" &&
    pending.name !== "web_search" &&
    pending.name !== "web_fetch" &&
    Boolean(pending.metadata?.allow_for_run);

  const metaParts: string[] = [];
  if (pending.metadata?.shell) {
    metaParts.push(t(`agent.category.${pending.metadata.shell.category}`));
    metaParts.push(
      pending.metadata.shell.sandbox_posture === "Verified"
        ? t("sandbox.verified")
        : t("agent.shellFallback")
    );
    if (pending.metadata.shell.packages.length > 0) {
      metaParts.push(pending.metadata.shell.packages.join(", "));
    }
    if (
      pending.metadata.shell.category === "DependencyInstall" &&
      !pending.metadata.shell.packages_exact
    ) {
      metaParts.push(t("agent.packagesUnknown"));
    }
    if (pending.metadata.shell.uncertain) {
      metaParts.push(t("agent.shellUncertain"));
    }
  }
  if (pending.metadata?.sensitive_write) {
    metaParts.push(t("agent.sensitiveWrite"));
  }
  if (pending.metadata?.web_target_host) {
    metaParts.push(
      t("agent.webReadOnlyMeta", { host: pending.metadata.web_target_host })
    );
  }

  const compactCountdown =
    pendingDeadline && remaining !== null && !approvalElapsed
      ? remaining > 60
        ? `${Math.ceil(remaining / 60)}m`
        : formatCountdown(remaining, locale)
      : null;

  const handleAllowOnce = () => {
    setMenuOpen(false);
    onResolveApproval(run.run_id, pending.call_id, true);
  };

  const handleAllowConversation = () => {
    setMenuOpen(false);
    onResolveApproval(run.run_id, pending.call_id, true, "group");
  };

  const handleDeny = () => {
    setMenuOpen(false);
    onResolveApproval(run.run_id, pending.call_id, false);
  };

  return (
    <div
      className="nex-agent-approval nex-fade-in"
      role="region"
      aria-label={t("agent.approvalTitle")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !approvalElapsed && !menuOpen) {
          event.preventDefault();
          handleDeny();
        }
      }}
    >
      <div className="nex-agent-approval-head">
        <span className="nex-agent-approval-eyebrow">
          <ApprovalToolIcon name={pending.name} />
          <span>{t("agent.permissionsBadge")}</span>
        </span>
        {compactCountdown !== null && (
          <span
            className="nex-agent-approval-countdown"
            title={t("agent.approvalTimeoutNotice")}
          >
            {compactCountdown}
          </span>
        )}
      </div>

      <div className="nex-agent-approval-text">
        <div className="nex-agent-approval-headline">
          {approvalHeadline(pending, t)}
        </div>
        {metaParts.length > 0 && (
          <div className="nex-agent-approval-subtitle">
            {metaParts.map((part, idx) => (
              <span key={`${idx}-${part}`} className="nex-agent-approval-meta-item">
                {idx > 0 && (
                  <span
                    className="nex-agent-approval-meta-sep"
                    aria-hidden="true"
                  >
                    {" · "}
                  </span>
                )}
                <span>{part}</span>
              </span>
            ))}
          </div>
        )}
        {targetSummary ? (
          <div className="nex-agent-approval-target nex-tag-mono">
            {targetSummary}
          </div>
        ) : pending.arguments && pending.arguments !== "{}" ? (
          <pre className="nex-agent-approval-target nex-tag-mono">
            {pending.arguments}
          </pre>
        ) : null}
      </div>

      {approvalElapsed ? (
        <p
          className="nex-agent-approval-timeout nex-agent-approval-timeout-expired"
          role="status"
        >
          {t("agent.approvalElapsed")}
        </p>
      ) : (
        <div className="nex-agent-approval-actions">
          <button
            type="button"
            className="nex-agent-approval-deny"
            aria-label={t("agent.deny")}
            onClick={handleDeny}
          >
            <span>{t("agent.deny")}</span>
            <kbd className="nex-kbd-hint" aria-hidden="true">
              Esc
            </kbd>
          </button>

          {canAllowForRun ? (
            <Popover open={menuOpen} onOpenChange={setMenuOpen}>
              <PopoverAnchor asChild>
                <div className="nex-agent-approval-split">
                  <button
                    type="button"
                    className="nex-agent-approval-primary"
                    aria-label={t("agent.allowOnce")}
                    onClick={handleAllowOnce}
                  >
                    <span>{t("agent.allowOnce")}</span>
                    <kbd className="nex-kbd-hint is-primary" aria-hidden="true">
                      ↵
                    </kbd>
                  </button>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className="nex-agent-approval-split-toggle"
                      aria-label={t("agent.approvalMoreOptions")}
                    >
                      <ChevronDownIcon size={16} />
                    </button>
                  </PopoverTrigger>
                </div>
              </PopoverAnchor>
              <PopoverContent
                align="end"
                side="top"
                sideOffset={6}
                className="nex-agent-approval-menu"
              >
                <button
                  type="button"
                  className="nex-agent-approval-menu-item"
                  onClick={handleAllowOnce}
                >
                  {t("agent.allowOnce")}
                </button>
                <button
                  type="button"
                  className="nex-agent-approval-menu-item"
                  onClick={handleAllowConversation}
                >
                  {t("agent.allowConversation")}
                </button>
              </PopoverContent>
            </Popover>
          ) : (
            <button
              type="button"
              className="nex-agent-approval-primary is-single"
              aria-label={t("agent.allowOnce")}
              onClick={handleAllowOnce}
            >
              <span>{t("agent.allowOnce")}</span>
              <kbd className="nex-kbd-hint is-primary" aria-hidden="true">
                ↵
              </kbd>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ApprovalPanel);
