//! Stage + Unified Collapsible Left Sidebar layout contract (Stage 13 `CFS-3`).
//!
//! `.nex-app` uses clean horizontal flex layout (`<LeftSidebar />` + `.nex-main`
//! with `flex: 1; min-width: 0`) so no `padding-inline-start` hack is needed.
//! `--sidebar-width` (`256px`) and `--dock-width` (`52px`) are single-source
//! theme-independent tokens in `src/index.css`.

import { describe, expect, it } from "vitest";

import { readRepoFile } from "../test/readRepoFile";

function code(path: string): string {
  return readRepoFile(path).replace(/\/\*[\s\S]*?\*\//g, "");
}

function ruleBody(sheet: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(
    sheet
  );
  if (!match) throw new Error(`no top-level rule for ${selector}`);
  return match[1];
}

function lastRuleBody(sheet: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [
    ...sheet.matchAll(
      new RegExp(`(?:^|\\n)${escaped}\\s*\\{([\\s\\S]*?)\\n\\}`, "g")
    ),
  ];
  const last = matches[matches.length - 1];
  if (!last) throw new Error(`no top-level rule for ${selector}`);
  return last[1];
}

function declaration(body: string, property: string): string | undefined {
  const matches = [
    ...body.matchAll(
      new RegExp(`(?:^|[;{\\s])${property}\\s*:\\s*([^;]+);`, "gi")
    ),
  ];
  return matches[matches.length - 1]?.[1]?.trim();
}

const TOKENS = new Map<string, string>();
for (const match of code("src/index.css").matchAll(
  /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi
)) {
  TOKENS.set(match[1] ?? "", (match[2] ?? "").trim());
}

function resolve(value: string | undefined): string | undefined {
  let current = value;
  const seen = new Set<string>();
  while (current) {
    const ref = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(current.trim());
    if (!ref) return current;
    const name = ref[1] ?? "";
    if (seen.has(name)) throw new Error(`circular token: ${name}`);
    seen.add(name);
    current = TOKENS.get(name);
  }
  return undefined;
}

const indexSheet = code("src/index.css");
const stageSheet = code("src/styles/conversation.css");
const composerSheet = code("src/styles/composer.css");
const shellSheet = code("src/styles.css");
const dockPanelsSheet = code("src/styles/dockPanels.css");
const overviewPanelSheet = code("src/styles/overviewPanel.css");
const tabsSheet = code("src/styles/tabs.css");
const viewSource = readRepoFile("src/components/ConversationView.tsx");

function divDepthAt(index: number): number {
  const before = viewSource.slice(0, index);
  const opens = (before.match(/<div\b/g) ?? []).length;
  const closes = (before.match(/<\/div>/g) ?? []).length;
  return opens - closes;
}

describe("unified collapsible left sidebar tokens & flex shell (CFS-3)", () => {
  it("declares --dock-width (52px) and --sidebar-width (256px) once in src/index.css", () => {
    const dockDecls = [
      ...indexSheet.matchAll(/(?:^|[;{\s])--dock-width\s*:\s*([^;]+);/g),
    ].map((match) => (match[1] ?? "").trim());
    expect(dockDecls).toEqual(["52px"]);

    const sidebarDecls = [
      ...indexSheet.matchAll(/(?:^|[;{\s])--sidebar-width\s*:\s*([^;]+);/g),
    ].map((match) => (match[1] ?? "").trim());
    expect(sidebarDecls).toEqual(["256px"]);
  });

  it("keeps both width tokens theme-independent", () => {
    const lightBlock = ruleBody(indexSheet, ':root[data-theme="light"]');
    expect(declaration(lightBlock, "--dock-width")).toBeUndefined();
    expect(declaration(lightBlock, "--sidebar-width")).toBeUndefined();
    expect(resolve("var(--dock-width)")).toBe("52px");
    expect(resolve("var(--sidebar-width)")).toBe("256px");
  });

  it("sizes .nex-sidebar expanded/collapsed from tokens without animating width", () => {
    const expanded = ruleBody(dockPanelsSheet, ".nex-sidebar.is-expanded");
    expect(declaration(expanded, "width")).toBe("var(--sidebar-width)");

    const collapsed = ruleBody(dockPanelsSheet, ".nex-sidebar.is-collapsed");
    expect(declaration(collapsed, "width")).toBe("var(--dock-width)");

    const base = ruleBody(dockPanelsSheet, ".nex-sidebar");
    expect(declaration(base, "transition")).toBeUndefined();
  });

  it("uses flex-row layout on .nex-app without padding-inline-start hacks", () => {
    const app = ruleBody(shellSheet, ".nex-app");
    expect(declaration(app, "display")).toBe("flex");
    expect(declaration(app, "flex-direction")).toBe("row");
    expect(shellSheet).not.toContain(".nex-app.has-dock");

    const stage = ruleBody(stageSheet, ".nex-main-conversation");
    expect(declaration(stage, "padding-inline")).toBeUndefined();
    expect(stageSheet).not.toMatch(/--dock-width/);
    expect(composerSheet).not.toMatch(/--dock-width/);
  });

  it("frames the inset .nex-workspace screen with 8px frame, 0px gap, and 12px radius (#34)", () => {
    expect(resolve("var(--shell-frame)")).toBe("8px");
    expect(resolve("var(--shell-gap)")).toBe("0px");
    expect(resolve("var(--workspace-radius)")).toBe("12px");

    const app = ruleBody(shellSheet, ".nex-app");
    expect(declaration(app, "background")).toBe("var(--bg-surface-1)");
    expect(declaration(app, "padding")).toBe(
      "0 var(--shell-frame) var(--shell-frame) 0"
    );
    expect(declaration(app, "gap")).toBe("var(--shell-gap)");

    const fullOverlayApp = ruleBody(shellSheet, ".nex-app.is-full-overlay");
    expect(declaration(fullOverlayApp, "padding")).toBe(
      "0 var(--shell-frame) var(--shell-frame) var(--shell-frame)"
    );

    const shellBody = ruleBody(shellSheet, ".nex-shell-body");
    expect(declaration(shellBody, "display")).toBe("flex");
    expect(declaration(shellBody, "flex-direction")).toBe("column");

    const windowChrome = ruleBody(tabsSheet, ".nex-window-chrome");
    expect(declaration(windowChrome, "height")).toBe("var(--chrome-height)");
    expect(declaration(windowChrome, "background")).toBe("transparent");
    expect(declaration(windowChrome, "z-index")).toBeUndefined();

    const windowChromeControls = ruleBody(tabsSheet, ".nex-window-chrome-controls");
    expect(declaration(windowChromeControls, "z-index")).toBe(
      "calc(var(--nex-sys-z-dialog) + 1)"
    );

    const tabstrip = ruleBody(tabsSheet, ".nex-tabstrip");
    expect(declaration(tabstrip, "background")).toBe("transparent");
    expect(declaration(tabstrip, "border-bottom")).toBe("none");
    expect(declaration(tabstrip, "z-index")).toBeUndefined();

    const workspace = ruleBody(shellSheet, ".nex-workspace");
    expect(declaration(workspace, "position")).toBe("relative");
    expect(declaration(workspace, "background")).toBe("var(--bg-canvas)");
    expect(declaration(workspace, "border")).toBe("1px solid var(--border)");
    expect(declaration(workspace, "border-radius")).toBe(
      "var(--workspace-radius)"
    );
    expect(declaration(workspace, "overflow")).toBe("hidden");
    // Must never re-anchor fixed children or portaled popovers.
    expect(declaration(workspace, "transform")).toBeUndefined();
    expect(declaration(workspace, "filter")).toBeUndefined();
    expect(declaration(workspace, "contain")).toBeUndefined();
    expect(declaration(workspace, "perspective")).toBeUndefined();

    // Docked sidebar sits seamlessly on --bg-surface-1 with no right border,
    // no block border, and no header/footer divider lines. Overlay keeps
    // frame-aligned border & radius.
    const sidebar = ruleBody(dockPanelsSheet, ".nex-sidebar");
    expect(declaration(sidebar, "border-inline-end")).toBeUndefined();
    expect(declaration(sidebar, "border-right")).toBeUndefined();
    expect(declaration(sidebar, "border-block")).toBeUndefined();
    const sidebarHead = ruleBody(dockPanelsSheet, ".nex-sidebar-head");
    expect(declaration(sidebarHead, "border-bottom")).toBeUndefined();
    const sidebarFooter = ruleBody(dockPanelsSheet, ".nex-sidebar-footer");
    expect(declaration(sidebarFooter, "border-top")).toBeUndefined();
    const dockSource = readRepoFile("src/components/Dock.tsx");
    expect(dockSource).not.toMatch(/\bborder-r\b/);
    expect(dockSource).not.toMatch(/\bborder-t\b/);
    const sidebarOverlay = ruleBody(dockPanelsSheet, ".nex-sidebar.is-overlay");
    expect(declaration(sidebarOverlay, "position")).toBe("fixed");
    expect(declaration(sidebarOverlay, "inset-block")).toBe(
      "var(--shell-frame)"
    );
    expect(declaration(sidebarOverlay, "inset-inline-start")).toBe(
      "var(--shell-frame)"
    );
    expect(declaration(sidebarOverlay, "border")).toBe(
      "1px solid var(--border)"
    );
    expect(declaration(sidebarOverlay, "border-radius")).toBe(
      "var(--workspace-radius)"
    );

    // Inspector overlay is absolute inside .nex-workspace, spanning top: 0 to bottom: 0
    // since the top bar sits outside .nex-workspace.
    const inspectorOverlay = ruleBody(
      overviewPanelSheet,
      ".nex-inspector.is-overlay"
    );
    expect(declaration(inspectorOverlay, "position")).toBe("absolute");
    expect(declaration(inspectorOverlay, "top")).toBe("0");
    expect(declaration(inspectorOverlay, "inset-inline-end")).toBe("0");
    expect(declaration(inspectorOverlay, "bottom")).toBe("0");
  });
});

describe("thread and composer share one stage box and reading measure", () => {
  const containerAt = viewSource.indexOf('"nex-main-conversation"');

  it("renders the thread and the composer as direct children of the stage container", () => {
    expect(containerAt).toBeGreaterThan(-1);
    expect([...viewSource.matchAll(/"nex-main-conversation"/g)]).toHaveLength(
      1
    );
    const threadAt =
      /<div\s+className="nex-thread"/.exec(viewSource)?.index ?? -1;
    const composerAt = viewSource.indexOf("<Composer");
    expect(threadAt).toBeGreaterThan(containerAt);
    expect(composerAt).toBeGreaterThan(threadAt);
    expect(divDepthAt(threadAt)).toBe(1);
    expect(divDepthAt(composerAt)).toBe(1);
  });

  it("optically centers the empty/draft Composer (~46%vh) without horizontal shift", () => {
    const thread = lastRuleBody(
      stageSheet,
      ".nex-main-conversation.is-empty .nex-thread"
    );
    expect(declaration(thread, "margin-top")).toBe("auto");

    const band = lastRuleBody(
      stageSheet,
      ".nex-main-conversation.is-empty > .nex-composer"
    );
    expect(declaration(band, "background")).toBe("transparent");
    expect(declaration(band, "padding-bottom")).toBe("8vh");

    const composer = ruleBody(composerSheet, ".nex-composer");
    expect(declaration(composer, "border-top")).toBeUndefined();

    const anchor = ruleBody(
      stageSheet,
      ".nex-main-conversation.is-empty > .nex-composer"
    );
    expect(declaration(anchor, "margin-bottom")).toBe("auto");
  });
});
