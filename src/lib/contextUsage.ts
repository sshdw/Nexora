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
 *  positive `context_window` and falling back to a positive `context_limit`. */
export function resolveContextWindow(
  stats: ConversationContextStats | null
): number | null {
  if (!stats) return null;
  const win = stats.context_window;
  if (win !== undefined && win !== null && win > 0) return win;
  return stats.context_limit > 0 ? stats.context_limit : null;
}

/** True when `resolveContextWindow(stats)` fell back to `stats.context_limit`
 *  because `stats.context_window` was absent, `null`, or non-positive. */
export function isFallbackContextWindow(
  stats: ConversationContextStats | null
): boolean {
  if (!stats) return false;
  const win = stats.context_window;
  const hasExplicit = win !== undefined && win !== null && win > 0;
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
