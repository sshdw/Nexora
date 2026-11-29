//! Dock — Stage 13 (`CFS-3`, `#33`) behaviour, accessibility, and reduced-motion gate.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readRepoFile } from "../test/readRepoFile";
import Dock, { type DockProps } from "./Dock";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderDock(overrides: Partial<DockProps> = {}) {
  const { activePanel, ...rest } = overrides;
  return render(
    <Dock
      activePanel={activePanel ?? null}
      onNew={vi.fn()}
      onPanelToggle={vi.fn()}
      {...rest}
    />
  );
}

describe("dock — shell (CFS-3, #33)", () => {
  it("renders a full-height 52px navigation landmark labelled Dock", () => {
    renderDock();
    const nav = screen.getByRole("navigation", { name: "Dock" });
    expect(nav).toBeInTheDocument();
    expect(nav).toHaveClass("inset-y-0");
    expect(nav).toHaveClass("left-0");
    expect(nav).toHaveClass("bg-[var(--bg-surface-1)]");
    expect(nav).toHaveClass("border-r");
  });

  it("renders strictly New, Sessions, and Settings (Activity/Tasks retired)", () => {
    renderDock();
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

  it("draws every Dock glyph on the 20 step with zero native title attributes", () => {
    renderDock();
    for (const name of ["New", "Sessions", "Settings"]) {
      const btn = screen.getByRole("button", { name });
      expect(btn).not.toHaveAttribute("title");
      const svg = btn.querySelector("svg");
      expect(svg, `${name} has no glyph`).not.toBeNull();
      expect(svg).toHaveAttribute("width", "20");
      expect(svg).toHaveAttribute("height", "20");
    }
  });
});

describe("dock — panel buttons", () => {
  it("exposes aria-expanded / aria-controls on panel buttons", () => {
    renderDock({ activePanel: "sessions" });
    const ses = screen.getByRole("button", { name: "Sessions" });
    expect(ses).toHaveAttribute("aria-expanded", "true");
    expect(ses).toHaveAttribute("aria-controls", "nex-dock-panel-sessions");

    const settings = screen.getByRole("button", { name: "Settings" });
    expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(settings).toHaveAttribute(
      "aria-controls",
      "nex-dock-panel-settings"
    );
  });

  it("omits aria-expanded / aria-controls from the New command button", () => {
    renderDock();
    const newBtn = screen.getByRole("button", { name: "New" });
    expect(newBtn).not.toHaveAttribute("aria-expanded");
    expect(newBtn).not.toHaveAttribute("aria-controls");
  });

  it("paints the active panel with --bg-elevated and a 2px left --tick", () => {
    renderDock({ activePanel: "sessions" });
    const active = screen.getByRole("button", { name: "Sessions" });
    expect(active).toHaveClass("bg-[var(--bg-elevated)]");
    expect(active).toHaveClass("text-foreground");
    const tick = active.querySelector('span[class*="bg-[var(--tick)]"]');
    expect(tick).not.toBeNull();
    expect(tick).toHaveClass("w-[2px]");
  });
});

describe("dock — attention dot on Sessions", () => {
  it("renders a static --state-warn dot on Sessions when attention is set", () => {
    renderDock({ attentionCount: 2 });
    const sessions = screen.getByRole("button", {
      name: "Sessions, 2 needs you",
    });
    const dot = sessions.querySelector('span[class*="bg-[var(--state-warn)]"]');
    expect(dot).not.toBeNull();
    expect(dot).not.toHaveClass(/transition/);
    expect(dot).not.toHaveClass(/animate/);
  });

  it("omits the dot when there is no attention", () => {
    renderDock({ attentionCount: 0 });
    const sessions = screen.getByRole("button", { name: "Sessions" });
    expect(
      sessions.querySelector('span[class*="bg-[var(--state-warn)]"]')
    ).toBeNull();
  });
});

describe("dock — Portal tooltip", () => {
  it("renders Portal tooltips to document.body and suppresses the expanded panel tooltip", () => {
    renderDock({ activePanel: "sessions" });
    const bubbles = [
      ...document.body.querySelectorAll('[data-slot="tooltip-bubble"]'),
    ].map((node) => node.textContent);
    expect(bubbles).toContain("New");
    expect(bubbles).toContain("Settings");
    expect(bubbles).not.toContain("Sessions");
  });
});

describe("dock — reduced-motion gate", () => {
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
