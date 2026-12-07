import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Message } from "../lib/tauri";
import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import MessageScrubber, {
  MAX_SCRUBBER_TICKS,
  buildScrubberTurns,
  sampleScrubberTicks,
} from "./MessageScrubber";

afterEach(() => {
  localStorage.clear();
  cleanup();
  vi.restoreAllMocks();
});

function makeMessages(turnCount: number): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < turnCount; i += 1) {
    const ts = 1_700_000_000 + i * 120;
    out.push({
      id: i * 2 + 1,
      conversation_id: 1,
      role: "user",
      content: `User prompt number ${i + 1}`,
      provider_id: null,
      model_name: null,
      created_at: ts,
    });
    out.push({
      id: i * 2 + 2,
      conversation_id: 1,
      role: "assistant",
      content: `Assistant answer summary ${i + 1}`,
      provider_id: 1,
      model_name: "gemini-3.6-flash",
      created_at: ts + 30,
    });
  }
  return out;
}

describe("MessageScrubber (CFS-2, #14)", () => {
  it("stays hidden when fewer than 3 turns exist", () => {
    const turns = buildScrubberTurns(makeMessages(2));
    const { container } = render(
      <LocaleProvider>
        <MessageScrubber
          turns={turns}
          activeMessageId={1}
          onJumpToMessage={vi.fn()}
        />
      </LocaleProvider>
    );
    expect(container.querySelector(".nex-scrubber")).toBeNull();
  });

  it("caps sampled ticks at <= 32 while preserving first and last turns", () => {
    const turns = buildScrubberTurns(makeMessages(60));
    const sampled = sampleScrubberTicks(turns);
    expect(sampled.length).toBeLessThanOrEqual(MAX_SCRUBBER_TICKS);
    expect(sampled[0]?.turnIndex).toBe(1);
    expect(sampled[sampled.length - 1]?.turnIndex).toBe(60);
  });

  it("highlights the active tick, reveals the 260px hover preview with '5 of 8 · HH:MM', and jumps on click", () => {
    const turns = buildScrubberTurns(makeMessages(8));
    const onJumpToMessage = vi.fn();

    render(
      <LocaleProvider>
        <MessageScrubber
          turns={turns}
          activeMessageId={9}
          onJumpToMessage={onJumpToMessage}
        />
      </LocaleProvider>
    );

    const nav = screen.getByRole("navigation", { name: "Message navigation" });
    expect(nav).toBeInTheDocument();

    const tick5 = screen.getByRole("button", { name: "Jump to turn 5 of 8" });
    expect(tick5).toHaveAttribute("aria-current", "true");

    fireEvent.mouseEnter(tick5);
    const preview = screen.getByRole("tooltip");
    expect(preview).toHaveTextContent("User prompt number 5");
    expect(preview).toHaveTextContent("Assistant answer summary 5");
    expect(preview).toHaveTextContent("5 of 8");
    expect(preview).toHaveTextContent(/\d{2}:\d{2}/);

    fireEvent.click(tick5);
    expect(onJumpToMessage).toHaveBeenCalledWith(9);

    fireEvent.mouseLeave(nav);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("localizes scrubber labels and preview counter in Russian", () => {
    localStorage.setItem(LOCALE_KEY, "ru");
    const turns = buildScrubberTurns(makeMessages(4));

    render(
      <LocaleProvider>
        <MessageScrubber
          turns={turns}
          activeMessageId={3}
          onJumpToMessage={vi.fn()}
        />
      </LocaleProvider>
    );

    const tick2 = screen.getByRole("button", {
      name: "Перейти к сообщению 2 из 4",
    });
    fireEvent.focus(tick2);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip).toHaveTextContent("2 из 4");
    expect(tooltip).toHaveTextContent(/\d{2}:\d{2}/);
  });
});
