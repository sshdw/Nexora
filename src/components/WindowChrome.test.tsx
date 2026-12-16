import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "../lib/useLocale";
import ConversationTabs from "./ConversationTabs";
import WindowChrome from "./WindowChrome";

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
});

describe("WindowChrome (#50)", () => {
  it("renders minimize, maximize, and close buttons with drag region on bar only (showFullOverlays / no children)", () => {
    const { container } = render(
      <LocaleProvider>
        <WindowChrome>{false}</WindowChrome>
      </LocaleProvider>
    );

    const bar = container.querySelector(".nex-window-chrome");
    const controls = container.querySelector(".nex-window-chrome-controls");
    expect(bar).not.toBeNull();
    expect(bar).not.toHaveAttribute("data-nex-window-chrome");
    expect(controls).toHaveAttribute("data-nex-window-chrome", "");
    expect(bar).toHaveAttribute("data-tauri-drag-region");
    expect(container.querySelector(".nex-tabstrip")).toBeNull();
    expect(container.querySelector(".nex-window-chrome-divider")).toBeNull();

    const minimize = screen.getByRole("button", { name: "Minimize" });
    const maximize = screen.getByRole("button", { name: "Maximize" });
    const close = screen.getByRole("button", { name: "Close" });

    expect(minimize).not.toHaveAttribute("data-tauri-drag-region");
    expect(maximize).not.toHaveAttribute("data-tauri-drag-region");
    expect(close).not.toHaveAttribute("data-tauri-drag-region");
    expect(maximize).toHaveAttribute("aria-pressed", "false");
    expect(close).toHaveClass("is-close");
  });

  it("merges ConversationTabs inside the single chrome bar with divider and non-draggable buttons", () => {
    const { container } = render(
      <LocaleProvider>
        <WindowChrome>
          <ConversationTabs
            tabs={[
              { id: 1, title: "Session A", archived: false },
              { id: 2, title: "Session B", archived: false },
            ]}
            activeId={1}
            splitId={null}
            onActivate={vi.fn()}
            onClose={vi.fn()}
            splitOpen={false}
            onToggleSplit={vi.fn()}
            inspectorOpen={false}
            onToggleInspector={vi.fn()}
          />
        </WindowChrome>
      </LocaleProvider>
    );

    const bar = container.querySelector(".nex-window-chrome");
    const strip = container.querySelector(".nex-tabstrip");
    const list = container.querySelector(".nex-tabstrip-list");
    const divider = container.querySelector(".nex-window-chrome-divider");
    const controls = container.querySelector(".nex-window-chrome-controls");

    expect(bar).not.toBeNull();
    expect(strip).not.toBeNull();
    expect(list).not.toBeNull();
    expect(divider).not.toBeNull();
    expect(controls).not.toBeNull();
    expect(bar?.contains(strip)).toBe(true);
    expect(bar?.children[0]).toBe(strip);
    expect(bar?.children[1]).toBe(divider);
    expect(bar?.children[2]).toBe(controls);

    expect(bar).toHaveAttribute("data-tauri-drag-region");
    expect(strip).toHaveAttribute("data-tauri-drag-region");
    expect(list).toHaveAttribute("data-tauri-drag-region");

    for (const button of screen.getAllByRole("button")) {
      expect(button).not.toHaveAttribute("data-tauri-drag-region");
    }
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).not.toHaveAttribute("data-tauri-drag-region");
    }
  });

  it("no-ops cleanly in non-Tauri environments when buttons are clicked", () => {
    render(
      <LocaleProvider>
        <WindowChrome />
      </LocaleProvider>
    );

    expect(() => {
      fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
      fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }).not.toThrow();
  });
});
