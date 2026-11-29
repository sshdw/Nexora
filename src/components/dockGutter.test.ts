//! Stage + 52px Full-Height Left Rail Dock contract (Stage 13 `CFS-3`).
//!
//! The Dock is a full-height 52px rail pinned to the left edge (`inset-y-0 left-0`),
//! sized from `--dock-width` in `src/index.css`. When visible, `.nex-app.has-dock`
//! reserves `padding-inline-start: var(--dock-width)` so both `ConversationTabs`
//! and `.nex-main-conversation` sit cleanly beside the rail without symmetric
//! right-side padding or negative-margin hacks.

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
const dockSource = readRepoFile("src/components/Dock.tsx");
const viewSource = readRepoFile("src/components/ConversationView.tsx");

function divDepthAt(index: number): number {
  const before = viewSource.slice(0, index);
  const opens = (before.match(/<div\b/g) ?? []).length;
  const closes = (before.match(/<\/div>/g) ?? []).length;
  return opens - closes;
}

describe("--dock-width — one source of truth for the 52px full-height rail (CFS-3)", () => {
  it("declares --dock-width at 52px, exactly once, in src/index.css", () => {
    const declarations = [
      ...indexSheet.matchAll(/(?:^|[;{\s])--dock-width\s*:\s*([^;]+);/g),
    ].map((match) => (match[1] ?? "").trim());
    expect(declarations).toEqual(["52px"]);
  });

  it("keeps the token theme-independent", () => {
    const lightBlock = ruleBody(indexSheet, ':root[data-theme="light"]');
    expect(declaration(lightBlock, "--dock-width")).toBeUndefined();
    expect(resolve("var(--dock-width)")).toBe("52px");
  });

  it("sizes the Dock from the token and spells no rail width literal", () => {
    expect(dockSource).toContain('width: "var(--dock-width)"');
    expect(dockSource).not.toMatch(/\bwidth:\s*52\b/);
    expect(dockSource).not.toMatch(/\bwidth:\s*60\b/);
  });

  it("reserves the left rail width on .nex-app.has-dock instead of symmetric stage padding", () => {
    const hasDock = ruleBody(shellSheet, ".nex-app.has-dock");
    expect(declaration(hasDock, "padding-inline-start")).toBe(
      "var(--dock-width)"
    );
    const stage = ruleBody(stageSheet, ".nex-main-conversation");
    expect(declaration(stage, "padding-inline")).toBeUndefined();
    expect(stageSheet).not.toMatch(/--dock-width/);
    expect(composerSheet).not.toMatch(/--dock-width/);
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
    expect(declaration(band, "border-top-color")).toBe("transparent");
    expect(declaration(band, "padding-bottom")).toBe("8vh");

    const anchor = ruleBody(
      stageSheet,
      ".nex-main-conversation.is-empty > .nex-composer"
    );
    expect(declaration(anchor, "margin-bottom")).toBe("auto");
  });
});
