//! Tooltip alignment & viewport clamping tests (Stage 13).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import Tooltip from "./Tooltip";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockAnchorRect(
  anchor: HTMLElement,
  rect: { left: number; right: number; top: number; bottom: number; width: number; height: number }
) {
  vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue({
    x: rect.left,
    y: rect.top,
    toJSON: () => ({}),
    ...rect,
  });
}

describe("Tooltip — Portal align & clamping", () => {
  it("defaults to align='center' for top/bottom Portal tooltips and centers on trigger midpoint", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1440,
    });
    render(
      <Tooltip label="Rename conversation" portal side="top">
        <button type="button">Rename</button>
      </Tooltip>
    );

    const button = screen.getByRole("button", { name: "Rename" });
    const anchor = button.parentElement as HTMLElement;
    mockAnchorRect(anchor, {
      left: 160,
      right: 184,
      top: 200,
      bottom: 224,
      width: 24,
      height: 24,
    });

    fireEvent.focus(button);

    const bubble = document.body.querySelector(
      '[data-slot="tooltip-bubble"]'
    ) as HTMLElement;
    expect(bubble).not.toBeNull();
    expect(bubble).toHaveAttribute("data-align", "center");
    expect(bubble).toHaveAttribute("data-state", "open");
    expect(bubble).toHaveClass("-translate-x-1/2");
    expect(bubble).not.toHaveClass("-translate-x-full");
    // Midpoint: 160 + 24 / 2 = 172px
    expect(bubble.style.left).toBe("172px");
    expect(bubble.style.top).toBe("192px");
  });

  it("supports align='start' and align='end' on Portal tooltips", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1440,
    });
    const { rerender } = render(
      <Tooltip label="Collapse sidebar" portal side="bottom" align="end">
        <button type="button">Collapse</button>
      </Tooltip>
    );

    const button = screen.getByRole("button", { name: "Collapse" });
    const anchor = button.parentElement as HTMLElement;
    mockAnchorRect(anchor, {
      left: 220,
      right: 248,
      top: 6,
      bottom: 34,
      width: 28,
      height: 28,
    });

    fireEvent.focus(button);
    let bubble = document.body.querySelector(
      '[data-slot="tooltip-bubble"]'
    ) as HTMLElement;
    expect(bubble).toHaveClass("-translate-x-full");
    expect(bubble.style.left).toBe("248px");

    fireEvent.blur(button);
    rerender(
      <Tooltip label="Collapse sidebar" portal side="bottom" align="start">
        <button type="button">Collapse</button>
      </Tooltip>
    );
    fireEvent.focus(button);
    bubble = document.body.querySelector(
      '[data-slot="tooltip-bubble"]'
    ) as HTMLElement;
    expect(bubble).not.toHaveClass("-translate-x-full");
    expect(bubble).not.toHaveClass("-translate-x-1/2");
    expect(bubble.style.left).toBe("220px");
  });

  it("clamps Portal left coordinate within [8px, window.innerWidth - 8px]", () => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 320,
    });
    render(
      <Tooltip label="Edge action" portal side="top" align="center">
        <button type="button">Edge</button>
      </Tooltip>
    );

    const button = screen.getByRole("button", { name: "Edge" });
    const anchor = button.parentElement as HTMLElement;
    mockAnchorRect(anchor, {
      left: 315,
      right: 339,
      top: 100,
      bottom: 124,
      width: 24,
      height: 24,
    });

    fireEvent.focus(button);
    const bubble = document.body.querySelector(
      '[data-slot="tooltip-bubble"]'
    ) as HTMLElement;
    expect(bubble.style.left).toBe("312px");
  });
});
