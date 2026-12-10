//! Unified Collapsible Left Sidebar — Stage 13 (`CFS-3`, `left-sidebar-spec.md`).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readRepoFile } from "../test/readRepoFile";
import Dock, { type DockProps } from "./Dock";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDock(overrides: Partial<DockProps> = {}) {
  return render(
    <Dock
      expanded={false}
      onNew={vi.fn()}
      onToggleExpanded={vi.fn()}
      onCollapse={vi.fn()}
      onOpenSettings={vi.fn()}
      {...overrides}
    />
  );
}

describe("sidebar — collapsed 52px rail (CFS-3)", () => {
  it("renders a full-height collapsed <aside> with integer-snapped rail padding", () => {
    renderDock({ expanded: false });
    const aside = screen.getByRole("complementary", { name: "Dock" });
    expect(aside).toBeInTheDocument();
    expect(aside).toHaveAttribute("data-sidebar-state", "collapsed");
    expect(aside).toHaveClass("nex-sidebar");
    expect(aside).toHaveClass("is-collapsed");
    expect(aside).toHaveClass("bg-[var(--bg-surface-1)]");
    expect(aside).not.toHaveClass("border-r");
    expect(aside).toHaveClass("pl-[7px]");
    expect(aside).toHaveClass("pr-[8px]");
  });

  it("renders strictly Expand, New, Sessions, and Settings (Activity/Tasks retired)", () => {
    renderDock({ expanded: false });
    expect(
      screen.getByRole("button", { name: "Expand sidebar (Ctrl+B)" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Sessions" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Settings" })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Activity/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Workspace" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Zen" })).toBeNull();
  });

  it("draws every rail glyph on the 20 step with zero native title attributes", () => {
    renderDock({ expanded: false });
    for (const name of ["New", "Sessions", "Settings"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn).not.toHaveAttribute("title");
      const svg = btn.querySelector("svg");
      expect(svg, `${name} has no glyph`).not.toBeNull();
      expect(svg).toHaveAttribute("width", "20");
      expect(svg).toHaveAttribute("height", "20");
    }
  });

  it("renders a static --state-warn dot on Sessions when attention is set", () => {
    renderDock({ expanded: false, attentionCount: 2 });
    const sessions = screen.getByRole("button", {
      name: "Sessions, 2 needs you",
    });
    const dot = sessions.querySelector('span[class*="bg-[var(--state-warn)]"]');
    expect(dot).not.toBeNull();
    expect(dot).not.toHaveClass(/transition/);
    expect(dot).not.toHaveClass(/animate/);
  });

  it("omits the attention dot when there is no attention", () => {
    renderDock({ expanded: false, attentionCount: 0 });
    const sessions = screen.getByRole("button", { name: "Sessions" });
    expect(
      sessions.querySelector('span[class*="bg-[var(--state-warn)]"]')
    ).toBeNull();
  });

  it("renders Portal tooltips to document.body for collapsed rail controls", () => {
    renderDock({ expanded: false });
    const bubbles = [
      ...document.body.querySelectorAll('[data-slot="tooltip-bubble"]'),
    ].map((node) => node.textContent);
    expect(bubbles).toContain("New Conversation");
    expect(bubbles).toContain("Sessions");
    expect(bubbles).toContain("Settings");
  });
});

describe("sidebar — expanded 256px unified aside (left-sidebar-spec.md)", () => {
  it("renders header with Nexora brand, collapse toggle, + New Conversation, sessions body, and Settings footer", () => {
    const onNew = vi.fn();
    const onToggleExpanded = vi.fn();
    const onOpenSettings = vi.fn();

    renderDock({
      expanded: true,
      onNew,
      onToggleExpanded,
      onOpenSettings,
      sessions: <div data-testid="sessions-body">Sessions list</div>,
    });

    const aside = screen.getByRole("complementary", { name: "Dock" });
    expect(aside).toHaveAttribute("data-sidebar-state", "expanded");
    expect(aside).toHaveClass("is-expanded");
    expect(aside).not.toHaveClass("is-overlay");
    expect(aside).not.toHaveClass("border-r");
    expect(screen.getByText("Nexora")).toBeInTheDocument();
    expect(screen.getByTestId("sessions-body")).toBeInTheDocument();

    const collapseBtn = screen.getByRole("button", {
      name: "Collapse sidebar (Ctrl+B)",
    });
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(collapseBtn);
    expect(onToggleExpanded).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "New Conversation" }));
    expect(onNew).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("renders overlay mode (< 1180px) with rail spacer and dismisses on Escape or outside pointerdown", () => {
    const onCollapse = vi.fn();
    const { container } = renderDock({
      expanded: true,
      overlay: true,
      onCollapse,
      sessions: <div>Overlay sessions</div>,
    });

    expect(container.querySelector(".nex-sidebar-rail-spacer")).not.toBeNull();
    const aside = screen.getByRole("complementary", { name: "Dock" });
    expect(aside).toHaveAttribute("data-sidebar-state", "overlay");
    expect(aside).toHaveClass("is-overlay");

    // Pressing inside does not dismiss
    fireEvent.pointerDown(screen.getByText("Overlay sessions"));
    expect(onCollapse).not.toHaveBeenCalled();

    // Outside press dismisses
    fireEvent.pointerDown(document.body);
    expect(onCollapse).toHaveBeenCalledTimes(1);

    // Escape dismisses
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCollapse).toHaveBeenCalledTimes(2);
  });

  it("does not dismiss overlay on Escape or outside pointerdown when a modal dialog owns interaction", () => {
    const onCollapse = vi.fn();
    renderDock({
      expanded: true,
      overlay: true,
      canDismissOverlay: false,
      onCollapse,
    });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.pointerDown(document.body);
    expect(onCollapse).not.toHaveBeenCalled();
  });
});

describe("sidebar — reduced-motion gate", () => {
  it("collapses transition duration under prefers-reduced-motion", () => {
    const css = readRepoFile("src/styles/motion.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const block =
      /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css);
    expect(block).not.toBeNull();
    const declarations = block![1];
    expect(declarations).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
  });
});
