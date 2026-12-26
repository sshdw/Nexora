//! Context-window ring trigger (Stage 13 UI-PR 6).
//!
//! `ContextRing` is now a clean composer trigger with a 1-line hover
//! `<Tooltip>` whose click toggles the Right Overview Panel directly to the
//! `Context` tab (no duplicated `<ContextPanel>` popover in the composer).
//!
//! The one hard rule stays intact: `has_token_data: false` is a REAL state,
//! not zero. The ring shows a solid boundary track and reads `n/a`; it never
//! estimates tokens, cache hit rate or quota.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConversationContextStats } from "../lib/tauri";
import { LocaleProvider } from "../lib/useLocale";
import ContextRing, {
  formatCompactTokens,
  formatUsagePercent,
  type ContextRingProps,
} from "./ContextRing";

const { mockStats, listAgentRuns } = vi.hoisted(() => ({
  mockStats: vi.fn(),
  listAgentRuns: vi.fn(),
}));

vi.mock("../lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/tauri")>()),
  conversationContextStats: mockStats,
  listAgentRuns,
}));

afterEach(cleanup);

beforeEach(() => {
  mockStats.mockReset();
  listAgentRuns.mockReset();
  listAgentRuns.mockResolvedValue([]);
  window.localStorage.clear();
});

function stats(
  overrides: Partial<ConversationContextStats> = {}
): ConversationContextStats {
  return {
    conversation_id: 7,
    title: "Alpha",
    provider: "openai",
    provider_display: "OpenAI",
    model: "gpt-5",
    context_limit: 200_000,
    total_tokens: 12_000,
    input_tokens: 9_000,
    output_tokens: 3_000,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    has_token_data: true,
    total_cost_micro_usd: 0,
    usage_percent: 6,
    message_count: 4,
    user_message_count: 2,
    assistant_message_count: 2,
    tool_call_count: 0,
    other_step_count: 0,
    created_at: 1000,
    updated_at: 1000,
    ...overrides,
  };
}

function renderRing(overrides: Partial<ContextRingProps> = {}) {
  return render(
    <LocaleProvider>
      <ContextRing conversationId={7} revision="0" {...overrides} />
    </LocaleProvider>
  );
}

describe("context ring — no token data", () => {
  it("reads n/a and draws a solid empty track, never a zero percent", async () => {
    mockStats.mockResolvedValue(
      stats({ has_token_data: false, usage_percent: 0, total_tokens: 0 })
    );
    const { container } = renderRing();
    const trigger = await screen.findByRole("button", {
      name: "Context window: n/a",
    });
    expect(trigger).toHaveAttribute("data-context", "na");
    expect(trigger).not.toHaveAttribute("title");

    const tooltip = container.querySelector('[data-slot="tooltip-bubble"]');
    expect(tooltip).toHaveTextContent("Context · No token usage yet");

    const svg = container.querySelector("svg[data-state='na']");
    expect(svg).not.toBeNull();
    const track = svg?.querySelector("circle");
    expect(track).toHaveAttribute("stroke", "var(--muted-foreground)");
    expect(track?.getAttribute("stroke")).toMatch(/^var\(--[a-z-]+\)$/);
    expect(track).not.toHaveAttribute("stroke-dasharray");
    expect(svg?.querySelectorAll("circle")).toHaveLength(1);
  });

  it("degrades to the same n/a when the fetch fails", async () => {
    mockStats.mockRejectedValue(new Error("backend offline"));
    renderRing();
    const trigger = await screen.findByRole("button", {
      name: "Context window: n/a",
    });
    expect(trigger).toHaveAttribute("data-context", "na");
  });
});

describe("context ring — value & Overview Context trigger", () => {
  it("names the button with real percentage, shows 1-line Tooltip, and opens Overview Context without a popover", async () => {
    mockStats.mockResolvedValue(stats());
    const onToggleContext = vi.fn();
    const { container } = renderRing({ onToggleContext });
    const trigger = await screen.findByRole("button", {
      name: "Context window: 6% used",
    });
    expect(trigger).toHaveAttribute("data-context", "value");
    expect(trigger).not.toHaveAttribute("title");

    const tooltip = container.querySelector('[data-slot="tooltip-bubble"]');
    expect(tooltip).toHaveTextContent("Context · 12K / 200K (6%)");
    expect(tooltip).toHaveAttribute("data-side", "top");

    const svg = container.querySelector("svg[data-state='value']");
    expect(svg?.querySelectorAll("circle")).toHaveLength(2);
    const arc = svg?.querySelectorAll("circle")[1];
    expect(arc).toHaveAttribute("stroke", "currentColor");
    expect(arc?.getAttribute("stroke-dasharray")).toBeTruthy();

    fireEvent.click(trigger);
    expect(onToggleContext).toHaveBeenCalledTimes(1);
    // Clicking never mounts a duplicated popover or ContextPanel in the composer.
    expect(screen.queryByRole("slider", { name: "Context budget" })).toBeNull();
    expect(listAgentRuns).not.toHaveBeenCalled();
  });

  it("formats sub-1% usage accurately in the tooltip (e.g. 475 / 131K (0.4%))", async () => {
    mockStats.mockResolvedValue(
      stats({
        context_limit: 131_072,
        total_tokens: 475,
        usage_percent: (475 / 131_072) * 100,
      })
    );
    const { container } = renderRing();
    const trigger = await screen.findByRole("button", {
      name: "Context window: 0.4% used",
    });
    expect(trigger).toHaveAttribute("data-context", "value");
    const tooltip = container.querySelector('[data-slot="tooltip-bubble"]');
    expect(tooltip).toHaveTextContent("Context · 475 / 131K (0.4%)");
  });

  it("reflects open state when Right Overview Panel is already on Context tab", async () => {
    mockStats.mockResolvedValue(stats());
    renderRing({ contextOpen: true });
    const trigger = await screen.findByRole("button", {
      name: "Context window: 6% used",
    });
    expect(trigger).toHaveAttribute("aria-pressed", "true");
    expect(trigger).toHaveClass("is-active");
  });
});

describe("context ring — unknown / zero window handling", () => {
  it("falls back to context_limit when context_window is null (never Unknown)", async () => {
    mockStats.mockResolvedValueOnce(
      stats({
        context_window: null,
        context_limit: 131_072,
        context_window_provenance: "unknown",
        total_tokens: 286,
        usage_percent: 0,
        has_token_data: true,
      })
    );
    const { container } = renderRing();
    const trigger = await screen.findByRole("button", {
      name: "Context window: 0.2% used",
    });
    expect(trigger).toHaveAttribute("data-context", "value");
    expect(
      container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 286 / 131K (0.2%)");
  });

  it("renders honest Unknown tooltip only when both context_window and context_limit are absent/zero", async () => {
    mockStats.mockResolvedValueOnce(
      stats({
        context_window: null,
        context_limit: 0,
        context_window_provenance: "unknown",
        total_tokens: 12_000,
        usage_percent: 0,
        has_token_data: true,
      })
    );
    const { container, unmount } = renderRing();
    const trigger = await screen.findByRole("button", {
      name: "Context window: Unknown",
    });
    expect(trigger).toHaveAttribute("data-context", "unknown");
    expect(container.querySelector("svg[data-state='na']")).not.toBeNull();
    expect(
      container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 12K / Unknown");
    unmount();

    mockStats.mockResolvedValueOnce(
      stats({
        provider: "local_openai_compatible",
        provider_display: "Local OpenAI Compatible",
        model: "thin-local",
        context_limit: 0,
        context_window: 0,
        context_window_provenance: "unknown",
        total_tokens: 512,
        usage_percent: 0,
        has_token_data: true,
      })
    );
    const view2 = renderRing();
    const zeroTrigger = await screen.findByRole("button", {
      name: "Context window: Unknown",
    });
    expect(zeroTrigger).toHaveAttribute("data-context", "unknown");
    expect(
      view2.container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 512 / Unknown");
  });

  it("known_zero_capacity_renders_exhausted_not_missing_usage", async () => {
    // 1. Backend-shaped known-zero capacity DTO (e.g. Anthropic combined W=1024,
    //    default max_tokens=1024 -> safe_input_capacity=0) with recorded usage=512.
    mockStats.mockResolvedValueOnce(
      stats({
        provider: "anthropic",
        provider_display: "Anthropic",
        model: "claude-tiny-1024",
        context_window: 1_024,
        context_limit: 1_024,
        safe_input_capacity: 0,
        context_window_provenance: "api_metadata",
        total_tokens: 512,
        input_tokens: 512,
        output_tokens: 0,
        usage_percent: 0,
        has_token_data: true,
      })
    );
    const exhaustedView = renderRing();
    const exhaustedTrigger = await screen.findByRole("button", {
      name: "Context window: Exhausted (0 available)",
    });
    expect(exhaustedTrigger).toHaveAttribute("data-context", "exhausted");
    const exhaustedTooltip = exhaustedView.container.querySelector(
      '[data-slot="tooltip-bubble"]'
    );
    expect(exhaustedTooltip).toHaveTextContent("Context · 512 / 0 (exhausted)");
    expect(exhaustedTooltip).not.toHaveTextContent("No token usage yet");
    expect(exhaustedTooltip).not.toHaveTextContent("1K");
    const exhaustedSvg = exhaustedView.container.querySelector(
      "svg[data-state='na']"
    );
    expect(exhaustedSvg).not.toBeNull();
    expect(exhaustedSvg?.querySelectorAll("circle")).toHaveLength(1);
    exhaustedView.unmount();

    // 2. Same known-zero capacity DTO before any turn usage is recorded:
    //    still exhausted (0 available), never "No token usage yet" and never
    //    fabricating a used-token count.
    mockStats.mockResolvedValueOnce(
      stats({
        provider: "anthropic",
        provider_display: "Anthropic",
        model: "claude-tiny-1024",
        context_window: 1_024,
        context_limit: 1_024,
        safe_input_capacity: 0,
        context_window_provenance: "api_metadata",
        total_tokens: 0,
        input_tokens: 0,
        output_tokens: 0,
        usage_percent: 0,
        has_token_data: false,
      })
    );
    const zeroNoUsageView = renderRing();
    const zeroNoUsageTrigger = await screen.findByRole("button", {
      name: "Context window: Exhausted (0 available)",
    });
    expect(zeroNoUsageTrigger).toHaveAttribute("data-context", "exhausted");
    expect(
      zeroNoUsageView.container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 0 available (exhausted)");
    zeroNoUsageView.unmount();

    // 3. Controls: no-usage positive window -> na; unknown capacity -> unknown;
    //    positive capacity with usage -> value.
    mockStats.mockResolvedValueOnce(
      stats({
        context_window: 200_000,
        context_limit: 200_000,
        safe_input_capacity: 180_000,
        total_tokens: 0,
        usage_percent: 0,
        has_token_data: false,
      })
    );
    const naControl = renderRing();
    const naBtn = await screen.findByRole("button", {
      name: "Context window: n/a",
    });
    expect(naBtn).toHaveAttribute("data-context", "na");
    expect(
      naControl.container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · No token usage yet");
    naControl.unmount();

    mockStats.mockResolvedValueOnce(
      stats({
        context_window: null,
        context_limit: 0,
        safe_input_capacity: null,
        total_tokens: 512,
        usage_percent: 0,
        has_token_data: true,
      })
    );
    const unknownControl = renderRing();
    const unknownBtn = await screen.findByRole("button", {
      name: "Context window: Unknown",
    });
    expect(unknownBtn).toHaveAttribute("data-context", "unknown");
    expect(
      unknownControl.container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 512 / Unknown");
    unknownControl.unmount();

    mockStats.mockResolvedValueOnce(
      stats({
        context_window: 20_000,
        context_limit: 20_000,
        safe_input_capacity: 15_000,
        total_tokens: 1_500,
        usage_percent: 10,
        has_token_data: true,
      })
    );
    const posControl = renderRing();
    const posBtn = await screen.findByRole("button", {
      name: "Context window: 10% used",
    });
    expect(posBtn).toHaveAttribute("data-context", "value");
    expect(
      posControl.container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 1.5K / 15K (10%)");
  });

  it("updates atomically when switching identical model IDs across connections and discards late responses", async () => {
    let resolveGatewayA!: (value: ConversationContextStats) => void;
    const gatewayAPromise = new Promise<ConversationContextStats>((resolve) => {
      resolveGatewayA = resolve;
    });
    mockStats.mockImplementationOnce(() => gatewayAPromise);
    mockStats.mockResolvedValueOnce(
      stats({
        provider: "gateway-b",
        provider_display: "Gateway B",
        model: "example-chat",
        context_window: null,
        context_limit: 0,
        safe_input_capacity: null,
        total_tokens: 12_000,
        usage_percent: 0,
        has_token_data: true,
      })
    );

    const { rerender, container } = renderRing({
      selectedConnectionId: "gateway-a",
      selectedModel: "example-chat",
    });

    // Switch to gateway-b::example-chat while gateway-a's response is still in flight.
    rerender(
      <LocaleProvider>
        <ContextRing
          conversationId={7}
          revision="0"
          selectedConnectionId="gateway-b"
          selectedModel="example-chat"
        />
      </LocaleProvider>
    );

    const unknownTrigger = await screen.findByRole("button", {
      name: "Context window: Unknown",
    });
    expect(unknownTrigger).toHaveAttribute("data-context", "unknown");
    expect(mockStats).toHaveBeenNthCalledWith(1, 7, {
      connectionId: "gateway-a",
      modelId: "example-chat",
    });
    expect(mockStats).toHaveBeenNthCalledWith(2, 7, {
      connectionId: "gateway-b",
      modelId: "example-chat",
    });

    // Late gateway-a response arrives after gateway-b settled — must be discarded.
    resolveGatewayA(
      stats({
        provider: "gateway-a",
        provider_display: "Gateway A",
        model: "example-chat",
        context_window: 128_000,
        context_limit: 128_000,
        safe_input_capacity: 100_000,
        total_tokens: 12_000,
        usage_percent: 12,
        has_token_data: true,
      })
    );
    await Promise.resolve();
    expect(
      screen.getByRole("button", { name: "Context window: Unknown" })
    ).toBeInTheDocument();
    expect(
      container.querySelector('[data-slot="tooltip-bubble"]')
    ).toHaveTextContent("Context · 12K / Unknown");
  });
});

describe("formatCompactTokens & formatUsagePercent", () => {
  it("keeps sub-thousand values whole and compacts K/M", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(999)).toBe("999");
    expect(formatCompactTokens(999.4)).toBe("999");
    expect(formatCompactTokens(1_000)).toBe("1K");
    expect(formatCompactTokens(1_500)).toBe("1.5K");
    expect(formatCompactTokens(12_000)).toBe("12K");
    expect(formatCompactTokens(1_000_000)).toBe("1M");
    expect(formatCompactTokens(1_250_000)).toBe("1.3M");
    expect(formatCompactTokens(Number.NaN)).toBe("n/a");
    expect(formatCompactTokens(Number.POSITIVE_INFINITY)).toBe("n/a");
  });

  it("formats sub-1% usage with 1 decimal and >=1% as rounded integers", () => {
    expect(formatUsagePercent(0)).toBe("0");
    expect(formatUsagePercent(0.04)).toBe("<0.1");
    expect(formatUsagePercent(0.362)).toBe("0.4");
    expect(formatUsagePercent(6)).toBe("6");
    expect(formatUsagePercent(50.4)).toBe("50");
  });
});
