import { describe, expect, it } from "vitest";

import {
  isFallbackContextWindow,
  resolveContextPresentation,
  resolveContextWindow,
  resolveUsagePercent,
} from "./contextUsage";
import type { ConversationContextStats } from "./tauri";

function makeStats(
  overrides: Partial<ConversationContextStats> = {}
): ConversationContextStats {
  return {
    conversation_id: 1,
    title: "Test",
    provider: "anthropic",
    provider_display: "Anthropic",
    model: "claude-sonnet-4",
    context_limit: 131_072,
    context_window: null,
    total_tokens: 286,
    input_tokens: 250,
    output_tokens: 36,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    has_token_data: true,
    total_cost_micro_usd: 0,
    usage_percent: (286 / 131_072) * 100,
    message_count: 2,
    user_message_count: 1,
    assistant_message_count: 1,
    tool_call_count: 0,
    other_step_count: 0,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_100,
    ...overrides,
  };
}

describe("contextUsage", () => {
  it("prefers positive context_window over context_limit", () => {
    const s = makeStats({ context_window: 200_000, context_limit: 128_000 });
    expect(resolveContextWindow(s)).toBe(200_000);
    expect(isFallbackContextWindow(s)).toBe(false);
  });

  it("falls back to context_limit when context_window is null or 0", () => {
    const nullWin = makeStats({ context_window: null, context_limit: 131_072 });
    expect(resolveContextWindow(nullWin)).toBe(131_072);
    expect(isFallbackContextWindow(nullWin)).toBe(true);

    const zeroWin = makeStats({ context_window: 0, context_limit: 131_072 });
    expect(resolveContextWindow(zeroWin)).toBe(131_072);
    expect(isFallbackContextWindow(zeroWin)).toBe(true);
  });

  it("returns null only when both context_window and context_limit are unavailable", () => {
    expect(resolveContextWindow(null)).toBeNull();
    expect(isFallbackContextWindow(null)).toBe(false);

    const unknown = makeStats({ context_window: null, context_limit: 0 });
    expect(resolveContextWindow(unknown)).toBeNull();
    expect(isFallbackContextWindow(unknown)).toBe(false);
  });

  it("derives usage_percent when backend left it at 0 for non-zero tokens", () => {
    const s = makeStats({
      context_window: null,
      context_limit: 131_072,
      total_tokens: 286,
      usage_percent: 0,
      has_token_data: true,
    });
    expect(resolveUsagePercent(s)).toBeCloseTo((286 / 131_072) * 100, 4);
    expect(resolveUsagePercent(makeStats({ has_token_data: false }))).toBeNull();
  });

  it("prefers safe_input_capacity over raw context_window so Context Ring matches compaction", () => {
    const gpt5 = makeStats({
      context_window: 400_000,
      context_limit: 400_000,
      safe_input_capacity: 272_000,
      total_tokens: 136_000,
      usage_percent: 0,
      has_token_data: true,
    });
    expect(resolveContextWindow(gpt5)).toBe(272_000);
    expect(isFallbackContextWindow(gpt5)).toBe(false);
    expect(resolveUsagePercent(gpt5)).toBeCloseTo(50.0, 2);
  });

  it("preserves known-zero safe_input_capacity instead of falling back to raw context_window", () => {
    const zeroCap = makeStats({
      context_window: 4_096,
      context_limit: 4_096,
      safe_input_capacity: 0,
      total_tokens: 500,
      usage_percent: 0,
      has_token_data: true,
    });
    expect(resolveContextWindow(zeroCap)).toBe(0);
    expect(isFallbackContextWindow(zeroCap)).toBe(false);
    expect(resolveUsagePercent(zeroCap)).toBeNull();
    expect(resolveContextPresentation(zeroCap)).toEqual({
      kind: "zero_capacity",
      hasTokenData: true,
      usedTokens: 500,
    });
  });

  it("preserves continuous safe_input_capacity across 20,000 -> 15,000 and 20,001 -> 15,001", () => {
    const w20000 = makeStats({
      context_window: 20_000,
      context_limit: 20_000,
      safe_input_capacity: 15_000,
      total_tokens: 7_500,
      usage_percent: 0,
      has_token_data: true,
    });
    const w20001 = makeStats({
      context_window: 20_001,
      context_limit: 20_001,
      safe_input_capacity: 15_001,
      total_tokens: 7_500,
      usage_percent: 0,
      has_token_data: true,
    });
    expect(resolveContextWindow(w20000)).toBe(15_000);
    expect(resolveContextWindow(w20001)).toBe(15_001);
    expect(resolveUsagePercent(w20000)).toBeCloseTo(50.0, 2);
    expect(resolveUsagePercent(w20001)).toBeCloseTo((7_500 / 15_001) * 100, 3);
  });
});
