import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { LocaleProvider } from "../lib/useLocale";
import WindowChrome from "./WindowChrome";

afterEach(() => {
  cleanup();
});

describe("WindowChrome (#50)", () => {
  it("renders minimize, maximize, and close buttons with drag region on bar only", () => {
    const { container } = render(
      <LocaleProvider>
        <WindowChrome />
      </LocaleProvider>
    );

    const bar = container.querySelector(".nex-window-chrome");
    expect(bar).not.toBeNull();
    expect(bar).toHaveAttribute("data-tauri-drag-region");

    const minimize = screen.getByRole("button", { name: "Minimize" });
    const maximize = screen.getByRole("button", { name: "Maximize" });
    const close = screen.getByRole("button", { name: "Close" });

    expect(minimize).not.toHaveAttribute("data-tauri-drag-region");
    expect(maximize).not.toHaveAttribute("data-tauri-drag-region");
    expect(close).not.toHaveAttribute("data-tauri-drag-region");
    expect(maximize).toHaveAttribute("aria-pressed", "false");
    expect(close).toHaveClass("is-close");
  });

  it("no-ops cleanly in non-Tauri environments when buttons or bar are clicked", () => {
    const { container } = render(
      <LocaleProvider>
        <WindowChrome />
      </LocaleProvider>
    );

    const bar = container.querySelector(".nex-window-chrome")!;
    expect(() => {
      fireEvent.doubleClick(bar);
      fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
      fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
    }).not.toThrow();
  });
});
