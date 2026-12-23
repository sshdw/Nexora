//! Shared context-window resolution helpers (Stage 14 PR 8, `#38`).
//!
//! Rust serializes `context_window: Option<u64>` without `skip_serializing_if`,
//! so an unknown capability window arrives as `null` while `context_limit`
//! always carries the backend fallback (`context_limit_for`). All three
//! context surfaces (`ContextPanel`, `ContextTab`, `ContextRing`) resolve
//! the effective window through this single helper so they never drift or
//! misreport a known `context_limit` as "Unknown".

import type { ConversationContextStats } from "./tauri";

/** Resolve the effective context window in tokens, preferring an explicit
 *  non-negative `safe_input_capacity` (aligned with compaction, preserving
 *  known zero), then `context_window`, and falling back to a positive `context_limit`. */
export function resolveContextWindow(
  stats: ConversationContextStats | null
): number | null {
  if (!stats) return null;
  const safe = stats.safe_input_capacity;
  if (safe !== undefined && safe !== null && safe >= 0) return safe;
  const win = stats.context_window;
  if (win !== undefined && win !== null && win > 0) return win;
  return stats.context_limit > 0 ? stats.context_limit : null;
}

/** True when `resolveContextWindow(stats)` fell back to `stats.context_limit`
 *  because neither `stats.safe_input_capacity` nor `stats.context_window` was available. */
export function isFallbackContextWindow(
  stats: ConversationContextStats | null
): boolean {
  if (!stats) return false;
  const safe = stats.safe_input_capacity;
  const win = stats.context_window;
  const hasExplicit =
    (safe !== undefined && safe !== null && safe >= 0) ||
    (win !== undefined && win !== null && win > 0);
  return !hasExplicit && stats.context_limit > 0;
}

/** Resolve usage percentage against `resolvedWindow`. Uses `stats.usage_percent`
 *  when present and consistent, or derives `total_tokens / resolvedWindow * 100`
 *  when `usage_percent` was left at 0 for non-zero tokens. */
export function resolveUsagePercent(
  stats: ConversationContextStats | null,
  resolvedWindow: number | null = resolveContextWindow(stats)
): number | null {
  if (
    !stats ||
    !stats.has_token_data ||
    resolvedWindow === null ||
    resolvedWindow <= 0
  ) {
    return null;
  }
  if (
    stats.total_tokens > 0 &&
    (!Number.isFinite(stats.usage_percent) || stats.usage_percent <= 0)
  ) {
    return (stats.total_tokens / resolvedWindow) * 100;
  }
  return stats.usage_percent;
}

export type ContextPresentation =
  | { kind: "unavailable" }
  | { kind: "no_usage"; resolvedWindow: number | null }
  | { kind: "unknown_capacity"; usedTokens: number }
  | {
      kind: "zero_capacity";
      hasTokenData: boolean;
      usedTokens: number;
    }
  | {
      kind: "positive_capacity";
      usedTokens: number;
      resolvedWindow: number;
      percent: number;
    };

/** Resolve the explicit Context Ring presentation state so known-zero
 *  input capacity renders truthfully as exhausted rather than degrading to
 *  missing-usage (`n/a`) or raw-window fallback. */
export function resolveContextPresentation(
  stats: ConversationContextStats | null
): ContextPresentation {
  if (!stats) return { kind: "unavailable" };
  const resolvedWindow = resolveContextWindow(stats);
  if (resolvedWindow === 0) {
    return {
      kind: "zero_capacity",
      hasTokenData: stats.has_token_data,
      usedTokens: stats.total_tokens,
    };
  }
  if (!stats.has_token_data) {
    return { kind: "no_usage", resolvedWindow };
  }
  if (resolvedWindow === null || resolvedWindow < 0) {
    return { kind: "unknown_capacity", usedTokens: stats.total_tokens };
  }
  const percent = resolveUsagePercent(stats, resolvedWindow);
  if (percent === null) {
    return { kind: "no_usage", resolvedWindow };
  }
  return {
    kind: "positive_capacity",
    usedTokens: stats.total_tokens,
    resolvedWindow,
    percent,
  };
}
