//! Right-edge Message Scrubber (`CFS-2`, `#14`).
//!
//! Renders a compact vertical rail of up to 32 ticks along the right edge of
//! the conversation thread for threads with >= 3 turns. Hovering or focusing a
//! tick opens a 260px monochrome preview card to the left of the rail showing
//! `"5 of 8 · HH:MM"` and a 2-line turn snippet; clicking smoothly jumps to
//! that turn (instant under `prefers-reduced-motion`).

import { memo, useMemo, useRef, useState } from "react";

import { formatClockTime } from "../lib/format";
import type { Message } from "../lib/tauri";
import { useStrings } from "../lib/useLocale";

export const MAX_SCRUBBER_TICKS = 32;
export const MIN_SCRUBBER_TURNS = 3;

export interface ScrubberTurn {
  /** Persisted message ID that clicking this tick jumps to. */
  id: number;
  /** All message IDs covered by this turn (user + paired assistant). */
  messageIds: number[];
  /** 1-based index in the full conversation turn list. */
  turnIndex: number;
  /** Total turn count in the conversation. */
  totalTurns: number;
  /** Primary snippet (bold 2-line preview). */
  prompt: string;
  /** Optional secondary assistant summary snippet. */
  summary: string | null;
  /** Unix seconds timestamp. */
  createdAt: number;
  role: "user" | "assistant";
}

function cleanSnippet(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/[#>*_`[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Group chronological persisted messages into user/assistant turns for the
 *  right-edge scrubber so each tick corresponds to one conversational turn. */
export function buildScrubberTurns(messages: readonly Message[]): ScrubberTurn[] {
  const raw: Array<Omit<ScrubberTurn, "turnIndex" | "totalTurns">> = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === "user") {
      const next = messages[i + 1];
      if (next && next.role === "assistant") {
        raw.push({
          id: msg.id,
          messageIds: [msg.id, next.id],
          prompt: cleanSnippet(msg.content),
          summary: cleanSnippet(next.content) || null,
          createdAt: msg.created_at,
          role: "user",
        });
        i += 1;
      } else {
        raw.push({
          id: msg.id,
          messageIds: [msg.id],
          prompt: cleanSnippet(msg.content),
          summary: null,
          createdAt: msg.created_at,
          role: "user",
        });
      }
    } else {
      raw.push({
        id: msg.id,
        messageIds: [msg.id],
        prompt: cleanSnippet(msg.content),
        summary: null,
        createdAt: msg.created_at,
        role: "assistant",
      });
    }
  }
  const totalTurns = raw.length;
  return raw.map((item, idx) => ({
    ...item,
    turnIndex: idx + 1,
    totalTurns,
  }));
}

/** Sample turns evenly down to at most `maxTicks` stops while preserving the
 *  first and last turns so long threads stay bounded (`<= 32` ticks). */
export function sampleScrubberTicks(
  turns: readonly ScrubberTurn[],
  maxTicks = MAX_SCRUBBER_TICKS
): ScrubberTurn[] {
  if (turns.length <= maxTicks) return [...turns];
  const limit = Math.max(2, maxTicks);
  const sampled: ScrubberTurn[] = [];
  const last = turns.length - 1;
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i / (limit - 1)) * last);
    const candidate = turns[idx];
    if (sampled[sampled.length - 1]?.id !== candidate.id) {
      sampled.push(candidate);
    }
  }
  return sampled;
}

export interface MessageScrubberProps {
  turns: readonly ScrubberTurn[];
  activeMessageId: number | null;
  onJumpToMessage: (messageId: number) => void;
}

function MessageScrubber({
  turns,
  activeMessageId,
  onJumpToMessage,
}: MessageScrubberProps) {
  const { t } = useStrings();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [warm, setWarm] = useState(false);
  const navRef = useRef<HTMLElement>(null);

  const ticks = useMemo(() => sampleScrubberTicks(turns), [turns]);

  const activeTickIndex = useMemo(() => {
    if (ticks.length === 0) return -1;
    if (activeMessageId === null) return ticks.length - 1;
    const matchedTurn = turns.find((turn) =>
      turn.messageIds.includes(activeMessageId)
    );
    if (!matchedTurn) return ticks.length - 1;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < ticks.length; i += 1) {
      const dist = Math.abs(ticks[i].turnIndex - matchedTurn.turnIndex);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  }, [activeMessageId, ticks, turns]);

  if (turns.length < MIN_SCRUBBER_TURNS) return null;

  const previewTick = hoveredIdx !== null ? (ticks[hoveredIdx] ?? null) : null;
  const previewTopPercent =
    hoveredIdx !== null && ticks.length > 1
      ? Math.min(88, Math.max(12, (hoveredIdx / (ticks.length - 1)) * 100))
      : 50;

  const handleEnterTick = (idx: number) => {
    setWarm(hoveredIdx !== null);
    setHoveredIdx(idx);
  };

  const handleLeaveRail = () => {
    setHoveredIdx(null);
    setWarm(false);
  };

  return (
    <nav
      ref={navRef}
      className="nex-scrubber"
      aria-label={t("conv.scrubberAria")}
      onMouseLeave={handleLeaveRail}
      onBlur={(event) => {
        if (!navRef.current?.contains(event.relatedTarget as Node | null)) {
          handleLeaveRail();
        }
      }}
    >
      <div className="nex-scrubber-rail">
        {ticks.map((tick, idx) => {
          const isActive = idx === activeTickIndex;
          const isHovered = idx === hoveredIdx;
          return (
            <button
              key={tick.id}
              type="button"
              className={
                "nex-scrubber-tick" +
                (isActive ? " is-active" : "") +
                (isHovered ? " is-hovered" : "")
              }
              aria-label={t("conv.scrubberJumpAria", {
                current: tick.turnIndex,
                total: tick.totalTurns,
              })}
              aria-current={isActive ? "true" : undefined}
              onMouseEnter={() => handleEnterTick(idx)}
              onFocus={() => handleEnterTick(idx)}
              onClick={() => onJumpToMessage(tick.id)}
            >
              <span className="nex-scrubber-tick-bar" aria-hidden="true" />
            </button>
          );
        })}
      </div>

      {previewTick && (
        <div
          className="nex-scrubber-preview"
          role="tooltip"
          data-instant={warm ? "true" : undefined}
          style={{ top: `${previewTopPercent}%` }}
        >
          {previewTick.prompt && (
            <p className="nex-scrubber-preview-prompt">{previewTick.prompt}</p>
          )}
          {previewTick.summary && (
            <p className="nex-scrubber-preview-summary">
              {previewTick.summary}
            </p>
          )}
          <div className="nex-scrubber-preview-meta">
            <span>
              {t("conv.scrubberCounter", {
                current: previewTick.turnIndex,
                total: previewTick.totalTurns,
              })}
              {" · "}
              <time
                dateTime={new Date(previewTick.createdAt * 1000).toISOString()}
              >
                {formatClockTime(previewTick.createdAt)}
              </time>
            </span>
          </div>
        </div>
      )}
    </nav>
  );
}

export default memo(MessageScrubber);
