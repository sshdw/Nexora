import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import {
  compositedSrgb,
  contrastOnWash,
  contrastOver,
  contrastRatio,
  linearToSrgb,
  oklabChroma,
  oklchToSrgbChannels,
  parseHexRgba,
  parseOklch,
  parseRgbaFunctional,
  srgbToLinear,
  srgbToOklab,
  type Oklch,
} from "./test/color";
import { readRepoFile } from "./test/readRepoFile";

import { Button } from "./components/ui/button";

// Read as text, not as a style injection: these assertions are
// about what the files DECLARE.
const css = readRepoFile("src/index.css");
const mainTsx = readRepoFile("src/main.tsx");

/**
 * The same stylesheet with its comments removed.
 *
 * The comments here are load-bearing prose — they carry the
 * reasoning behind most of what follows — but they are not
 * declarations. Parsing them would let an `@import "tailwindcss"`
 * inside an explanation, or a `--token:` in a note, satisfy an
 * assertion about what actually ships, which is how a gate starts
 * passing on its own comments.
 */
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * The stack's copied components — the files whose classes route
 * through the black theme's vars. Every one of them has a lineage
 * header in-file; there is no copied source without one.
 *
 * #230 Phase 0 adds the four text-field/spinner primitives the
 * rebuild was missing (ui/input, ui/textarea, ui/native-select,
 * ui/spinner). They are registered here so their colour utilities
 * are gated exactly like button.tsx's: a utility whose target var
 * is undefined renders transparent and nothing else warns.
 */
const componentSources: Record<string, string> = {
  button: readRepoFile("src/components/ui/button.tsx"),
  input: readRepoFile("src/components/ui/input.tsx"),
  textarea: readRepoFile("src/components/ui/textarea.tsx"),
  nativeSelect: readRepoFile("src/components/ui/native-select.tsx"),
  popover: readRepoFile("src/components/ui/popover.tsx"),
  spinner: readRepoFile("src/components/ui/spinner.tsx"),
  skeleton: readRepoFile("src/components/ui/skeleton.tsx"),
  switch: readRepoFile("src/components/ui/switch.tsx"),
};

/**
 * Theme contract for the mono theme in src/index.css (#218, #235).
 *
 * Tailwind resolves theme vars LAZILY: a `bg-primary` whose
 * `--primary` was never defined compiles cleanly and renders as
 * transparent. Nothing in the build or in `tsc` catches that, so
 * this file is the gate that does. It asserts four things:
 *
 *   1. COVERAGE   every var the `@theme inline` mapping aliases,
 *                 every var a copied component references, and
 *                 every colour utility it paints with, resolves in
 *                 BOTH theme blocks.
 *   2. TYPED      every colour-bearing role parses as an OKLCH
 *                 value, so the contrast assertions below are
 *                 real measurements rather than string matches.
 *   3. DIRECTION  the canvas is near-black, NO role carries hue
 *                 except `--state-ok/warn/err` (+`--destructive`),
 *                 the primary action is a light fill with dark text
 *                 at 16.08, and the text pairs clear WCAG AA.
 *   4. CASCADE    the merged M3E sheets load INSIDE a cascade
 *                 layer, from the one stylesheet entry, so
 *                 Tailwind utilities can outrank the legacy
 *                 element resets instead of losing to them.
 *
 * The numbers asserted here are computed from the stylesheet by
 * src/test/color.ts — nothing here is transcribed from the
 * comment block in the CSS, which can drift.
 *
 * A gate that cannot fail is worse than no gate, so the extractor the
 * coverage half leans on is pinned by its own test: the colour
 * utilities it finds in button.tsx are asserted EXACTLY. That is what
 * caught the first version of it, which returned an empty set and let
 * every assertion below pass on nothing.
 */

/* ----------------------------------------------------------
   Block-scoped parsing.

   Deliberately NOT file-global: a var defined only in the light
   block satisfies nothing here. A `--primary` that existed solely
   under `:root[data-theme="light"]` used to pass this file while
   the default (dark) root painted nothing at all — which is the
   exact failure the file exists to catch, hiding in the file that
   catches it.
   ---------------------------------------------------------- */

/** Body of a top-level rule in src/index.css, found by its selector. */
function ruleBody(selector: RegExp, label: string): string {
  const match = new RegExp(`${selector.source}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(
    cssCode
  );
  if (!match) throw new Error(`src/index.css: no block matching ${label}`);
  return match[1];
}

/** The default theme — dark, painted by an un-marked `:root`. */
const DARK_BLOCK = ruleBody(
  /:root,\s*:root\[data-theme="dark"\]/,
  "the dark/default theme block"
);

/** The light counterpart, selected by `data-theme="light"`. */
const LIGHT_BLOCK = ruleBody(
  /:root\[data-theme="light"\]/,
  "the light theme block"
);

/** Custom properties DEFINED in a block body, as `--name -> value`. */
function definedVars(body: string): Map<string, string> {
  const out = new Map<string, string>();
  // A declaration is `--name: value;`. Negative values, `calc()`
  // and `var()` fall back are fine — only `--*: ` at the start of
  // a declaration counts.
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    out.set(match[1], match[2].trim());
  }
  return out;
}

const darkDefined = definedVars(DARK_BLOCK);
const lightDefined = definedVars(LIGHT_BLOCK);

/** Every custom property REFERENCE anywhere in the file. */
function referencedVars(): Set<string> {
  const out = new Set<string>();
  for (const match of cssCode.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
    out.add(match[1]);
  }
  return out;
}

/** The @theme inline mapping block, as `--alias -> var(--target)`. */
function themeMapping(): Map<string, string> {
  const block = /@theme inline \{([\s\S]*?)\n\}/.exec(cssCode);
  if (!block) throw new Error("src/index.css: no @theme inline block found");
  const out = new Map<string, string>();
  for (const match of block[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    const target = /var\((--[a-z0-9-]+)\)/.exec(match[2]);
    if (target) out.set(match[1], target[1]);
  }
  return out;
}

const mapping = themeMapping();
/** Keys `@theme inline` emits into the theme layer (`--color-*`, `--radius-*`). */
const themeKeys = new Set(mapping.keys());

/**
 * Vars this file references that the theme does not own.
 *
 * Phase 0 aliased `--font-sans` at the merged token stack
 * (`--nex-sys-type-family`, declared by src/styles/tokens.css)
 * because the app adopted no typeface of its own. #235 wired
 * Inter/Cascadia Code; R4-11 makes Geist primary and keeps those
 * two as fallbacks (NEXORA-THEME.md §3), so both font
 * keys now resolve to `--font-sans` / `--font-mono` declared in
 * the theme blocks below — the map is empty, kept so the next
 * external reference has a named place to be justified rather
 * than a deny-list to hide in.
 *
 * #230 Phase 2 adds the three motion tokens ui/button.tsx reaches
 * for the global press (NEXORA-THEME.md §6): the state-fade it
 * already inherited from Tailwind's `transition-all`, plus the
 * press duration and scale. They resolve in src/styles/motion.css,
 * which owns motion the way tokens.css owns space/type — `:root`,
 * not a theme block, and not `@theme inline`. Each entry names its
 * real home so the next reader can go and check it.
 */
const externalVars = new Map<string, string>([
  ["--nex-sys-motion-duration-fast", "src/styles/motion.css :root"],
  ["--nex-sys-motion-duration-press", "src/styles/motion.css :root"],
  ["--nex-sys-motion-scale-press", "src/styles/motion.css :root"],
  // P7 motion contract (OD-D9·motion): the 120ms hover clock and the
  // spring-snap press release the button base string consumes, plus the
  // standard easing its press-in and paint entries share. All declared
  // in src/styles/motion.css :root (motion owns motion).
  ["--nex-sys-motion-duration-hover", "src/styles/motion.css :root"],
  ["--nex-sys-motion-press-release-duration", "src/styles/motion.css :root"],
  ["--nex-sys-motion-press-release-easing", "src/styles/motion.css :root"],
  ["--nex-sys-motion-easing-standard", "src/styles/motion.css :root"],
]);

/**
 * Theme vars that are NOT colours: the shape step, the two
 * font stacks, and the chrome row height. The achromatic sweep
 * below parses every other defined var as OKLCH, so these are
 * named here rather than skipped silently — an unparseable colour
 * would otherwise pass by looking like a font.
 *
 * `--chrome-height` is layout, not paint: THEME §6 freezes the tab
 * strip and pane header at 40px (issue #262), and it lives in the
 * default theme block because a length is theme-independent — the
 * light block inherits it from `:root`.
 */
const NON_COLOUR_VARS = new Set([
  "--radius",
  "--radius-xs",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--radius-xl",
  "--radius-full",
  "--font-sans",
  "--font-mono",
  "--shell-frame",
  "--shell-gap",
  "--workspace-radius",
  "--chrome-height",
  "--chrome-control-width",
  "--pane-header-height",
  "--dock-width",
  "--sidebar-width",
  "--sessions-panel-width",
  "--layout-prose-max",
  "--observation-max-height",
  "--inspector-width-default",
  "--subagents-rail-width",
  "--settings-modal-width",
  "--settings-modal-height",
  "--settings-nav-width",
  "--control-h-compact",
  "--control-h-std",
  "--control-h-tall",
  "--control-w-select",
  "--control-w-num",
  "--control-w-num-wide",
  "--scrollbar-size",
  "--surface-top-highlight",
  "--scrim-blur",
  "--opacity-quiet",
  /* Legacy bridge tokens & non-colour metrics */
  "--color-error",
  "--color-error-container",
  "--color-error-filled",
  "--color-error-outline",
  "--color-inverse-on-surface",
  "--color-inverse-surface",
  "--color-on-error",
  "--color-on-error-container",
  "--color-on-primary",
  "--color-on-primary-container",
  "--color-on-secondary-container",
  "--color-on-success-container",
  "--color-on-surface",
  "--color-on-surface-faint",
  "--color-on-surface-tertiary",
  "--color-on-surface-variant",
  "--color-outline",
  "--color-outline-variant",
  "--color-primary",
  "--color-primary-container",
  "--color-primary-hover",
  "--color-scrim",
  "--color-secondary-container",
  "--color-shell-seam",
  "--color-success",
  "--color-success-container",
  "--color-surface-canvas",
  "--color-surface-container",
  "--color-surface-container-high",
  "--color-surface-container-highest",
  "--color-surface-container-low",
  "--color-surface-container-lowest",
  "--color-surface-elevated",
  "--color-surface-floating",
  "--color-surface-nested",
  "--focus-ring-offset-inset",
  "--layout-content-max",
  "--layout-header-height",
  "--layout-measure-max",
  "--layout-tab-label-max",
  "--nav-indicator-height",
  "--nav-indicator-width",
  "--nex-sys-elevation-level1",
  "--nex-sys-elevation-level2",
  "--nex-sys-z-dialog",
  "--nex-sys-z-popover",
  "--nex-sys-z-snackbar",
  "--nex-sys-z-tooltip",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
  "--shape-extra-small",
  "--shape-full",
  "--shape-large",
  "--shape-large-increased",
  "--shape-medium",
  "--shape-none",
  "--shape-pill",
  "--shape-small",
  "--space-0",
  "--space-1-5",
  "--space-2xl",
  "--space-lg",
  "--space-md",
  "--space-sm",
  "--space-xl",
  "--space-xs",
  "--space-xxs",
  "--space-xxxs",
  "--state-disabled-opacity",
  "--state-hover",
  "--state-inverse-hover",
  "--state-inverse-pressed",
  "--state-pressed",
  "--state-selected",
  "--type-family",
  "--type-family-mono",
  "--type-line-height-normal",
  "--type-line-height-relaxed",
  "--type-line-height-tight",
  "--type-size-body-large",
  "--type-size-body-medium",
  "--type-size-body-small",
  "--type-size-headline-small",
  "--type-size-label-large",
  "--type-size-label-medium",
  "--type-size-label-small",
  "--type-size-title-large",
  "--type-size-title-medium",
  "--type-size-title-small",
  "--type-tracking-body-small",
  "--type-weight-emphasized",
  "--type-weight-medium",
  "--type-weight-regular",
  "--type-weight-semibold",
]);

/** `ring-offset-<colour>` resolves like `bg-<colour>`: Tailwind
 *  paints the offset from `--color-<colour>`, while
 *  `ring-offset-<n>` is a WIDTH (2px gap), not a colour at all. */
function themeKeyForUtility(utility: string): string | null {
  if (utility.startsWith("ring-offset-")) {
    const rest = utility.slice("ring-offset-".length);
    if (/^\d+$/.test(rest)) return null;
    return `--color-${rest}`;
  }
  return `--color-${utility.slice(utility.indexOf("-") + 1)}`;
}

/** Resolve `var(--x)` chains within a theme block map. */
function resolveVar(
  vars: Map<string, string>,
  name: string,
  fallbackVars?: Map<string, string>,
  seen = new Set<string>()
): string | undefined {
  let raw = vars.get(name) ?? fallbackVars?.get(name);
  if (raw === undefined) return undefined;
  if (seen.has(name)) return raw;
  seen.add(name);
  const alias = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(raw.trim());
  if (alias) {
    raw = resolveVar(vars, alias[1], fallbackVars, seen);
  }
  seen.delete(name);
  return raw;
}

/** `--name` from the dark/default block — the mono theme proper. */
function blackThemeVar(name: string): Oklch {
  return blockVar(darkDefined, name, "dark");
}

/** `--name` from the light block. */
function lightThemeVar(name: string): Oklch {
  return blockVar(lightDefined, name, "light", darkDefined);
}

function blockVar(
  vars: Map<string, string>,
  name: string,
  label: string,
  fallback?: Map<string, string>
): Oklch {
  const resolved = resolveVar(vars, name, fallback);
  if (!resolved)
    throw new Error(
      `src/index.css: ${name} is not defined in the ${label} theme`
    );
  const parsed = parseOklch(resolved);
  if (!parsed)
    throw new Error(
      `src/index.css: ${name} is "${resolved}", not an oklch() value`
    );
  return parsed;
}

/* ----------------------------------------------------------
   Tailwind class tokens.

   A copied component does not reference a theme var the way CSS
   does — it references it the way a design system does, through
   utility classes: `bg-primary`, `text-primary-foreground`,
   `ring-ring/50`, `bg-destructive/10`. A gate that only scanned
   `var(--x)` would have missed every one of them, which is why
   this walks class strings and resolves them through the same
   `@theme inline` table Tailwind uses.
   ---------------------------------------------------------- */

/** Utility prefixes that take a colour, i.e. that resolve to `--color-*`. */
const COLOUR_PREFIXES = [
  "bg-",
  "text-",
  "border-",
  "ring-",
  "outline-",
  "fill-",
  "stroke-",
  "divide-",
  "accent-",
  "caret-",
];

/** `text-*` that are type sizes, not colours. */
const FONT_SIZES = new Set([
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "5xl",
  "6xl",
  "7xl",
  "8xl",
  "9xl",
]);

/**
 * `bg-clip-*` is background-CLIP — where the fill is painted out to,
 * not what colour it is. `bg-clip-padding` (shadcn's Button carries
 * it) resolves to a keyword, so routing it at `--color-clip-padding`
 * would report a theme gap that does not exist. These four are the
 * values Tailwind ships; the family, not this list, is the rule.
 */
const BACKGROUND_CLIP = new Set([
  "clip-border",
  "clip-content",
  "clip-padding",
  "clip-text",
]);

/**
 * Tokens Tailwind resolves WITHOUT a `--color-*` entry: the CSS-wide
 * keywords, `transparent`/`current`, the static black/white, and the
 * structural sides of `border-*`. Anything else under a colour
 * prefix has to come from the theme or it paints nothing.
 */
const NOT_A_THEME_COLOUR = new Set([
  "transparent",
  "current",
  "currentcolor",
  "inherit",
  "initial",
  "unset",
  "revert",
  "none",
  "black",
  "white",
  "b",
  "t",
  "l",
  "r",
  "x",
  "y",
  "s",
  "e",
  "w",
  "n",
  "start",
  "end",
  "block",
]);

/**
 * A string literal, matched PER DELIMITER: a `"`-delimited string may
 * contain `'`, and a backtick one may contain both.
 *
 * The obvious one-liner, `/(["'`])([^"'`]*)\1/`, does NOT say that. It
 * pairs whatever quote opened a string with the NEXT quote of ANY
 * kind, so a class string containing an apostrophe is abandoned whole
 * and two quotes of different types are read as one string. shadcn's
 * Button carries `[&_svg:not([class*='size-'])]:size-4`, so that
 * version saw an apostrophe, mispaired every class string in the
 * file, returned 51 tokens of pure structure (`"{\n  variants: {…"`,
 * `default:`, `"icon-xs":`) and ZERO colour utilities — which made
 * the gate below pass on an empty set, forever, silently. Anchoring
 * each delimiter to itself is the entire fix.
 */
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

/** Every class token in a component source, comments and interpolations aside. */
function classTokens(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ");
  const tokens = new Set<string>();
  for (const match of code.matchAll(STRING_LITERAL)) {
    // The body is the MATCH with its delimiters trimmed off, never a
    // capture group: a capture group delimited by the quote class
    // cannot hold a quote of the other kind, which is the bug above.
    for (const raw of match[0]
      .slice(1, -1)
      .replace(/\$\{[^}]*\}/g, " ")
      .split(/\s+/)) {
      if (raw) tokens.add(raw);
    }
  }
  return [...tokens].sort();
}

/** The colour-bearing utilities among a component's class tokens. */
function colourUtilities(source: string): string[] {
  const out = new Set<string>();
  for (const token of classTokens(source)) {
    // Strip variant prefixes one at a time: `dark:`,
    // `focus-visible:aria-invalid:`, `has-data-[icon=inline-end]:`.
    let bare = token;
    while (/^[a-z0-9[\]_.-]+:/i.test(bare))
      bare = bare.replace(/^[a-z0-9[\]_.-]+:/i, "");
    // Strip the opacity modifier: `bg-destructive/10` -> `bg-destructive`.
    bare = bare.replace(/\/\s*\d+$/, "");
    // `ring-offset-2` is the focus gap WIDTH, not a colour —
    // `ring-offset-background` (the gap's paint) is, and is
    // resolved through themeKeyForUtility below.
    if (/^ring-offset-\d+$/.test(bare)) continue;
    for (const prefix of COLOUR_PREFIXES) {
      if (!bare.startsWith(prefix)) continue;
      const name = bare.slice(prefix.length);
      // `size-4`, `px-2.5`, `[color-mix(...)]` — not a colour name.
      if (name === "" || /^[[\d.]/.test(name)) continue;
      if (prefix === "text-" && FONT_SIZES.has(name)) continue;
      if (prefix === "bg-" && BACKGROUND_CLIP.has(name)) continue;
      if (NOT_A_THEME_COLOUR.has(name)) continue;
      out.add(`${prefix}${name}`);
    }
  }
  return [...out].sort();
}

describe("black theme — variable coverage", () => {
  it("defines every colour role the @theme inline mapping aliases, in BOTH themes", () => {
    // Scoped to the two theme blocks on purpose: a var that exists
    // under one theme but not the other paints nothing on the other.
    // Only the `--color-*` keys are per-theme; the shape scale and
    // the font alias are derived, and the next test holds those.
    const missing: string[] = [];
    for (const [alias, target] of mapping) {
      if (!alias.startsWith("--color-")) continue;
      if (!darkDefined.has(target))
        missing.push(`dark: ${target} (aliased by ${alias})`);
      if (!lightDefined.has(target))
        missing.push(`light: ${target} (aliased by ${alias})`);
    }
    expect(missing).toEqual([]);
  });

  it("derives the shape and font keys from vars that resolve", () => {
    // `--radius-*` step off the single `--radius` declared on the
    // default root (the light block deliberately does not redeclare
    // it: the shape scale is theme-independent), and `--font-*`
    // points at the merged token stack. Each has to land on
    // something that is actually declared somewhere.
    const unresolved: string[] = [];
    for (const [alias, target] of mapping) {
      if (alias.startsWith("--color-")) continue;
      const resolves =
        darkDefined.has(target) ||
        themeKeys.has(target) ||
        externalVars.has(target);
      if (!resolves) unresolved.push(`${alias} -> ${target}`);
    }
    expect(unresolved).toEqual([]);
  });

  it("defines every var referenced with var() inside src/index.css", () => {
    // A reference is resolvable if the theme defines it, if
    // `@theme inline` emits it into the theme layer, or if it is one
    // of the named external tokens above.
    const missing = [...referencedVars()]
      .filter(
        (name) =>
          !darkDefined.has(name) &&
          !themeKeys.has(name) &&
          !externalVars.has(name)
      )
      .sort();
    expect(missing).toEqual([]);
  });

  it("defines every theme var a copied component references with var()", () => {
    // shadcn's generated components reach for shadcn's semantic
    // tokens directly, including `--radius-md` from `@theme inline`
    // and, in arbitrary-value utilities, the raw paint vars. A typo
    // there renders as an invisible border, not an error.
    //
    // `externalVars` counts here for the same reason it counts in the
    // index.css test above: a var declared in one of the merged
    // sheets (#230 Phase 2 — the press tokens, which live in
    // motion.css because that is where motion is declared) resolves
    // exactly as well as one the theme blocks happen to own.
    const missing: string[] = [];
    for (const [name, source] of Object.entries(componentSources)) {
      for (const match of source.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
        const target = match[1];
        if (
          darkDefined.has(target) ||
          themeKeys.has(target) ||
          externalVars.has(target)
        ) {
          continue;
        }
        missing.push(`${name}: ${target}`);
      }
    }
    expect([...new Set(missing)].sort()).toEqual([]);
  });

  it("extracts the class tokens it claims to, from every copied component", () => {
    // The anti-vacuity pin, and the reason the gate below is a gate at
    // all. `unresolved` can only ever be non-empty if this extractor
    // returns something — and the version it replaced returned NOTHING
    // for button.tsx while looking like it worked, so every assertion
    // downstream passed on an empty set. Mutation-checked: restoring
    // `/(["'`])([^"'`]*)\1/` fails HERE and leaves the gate below green.
    expect(Object.keys(componentSources).sort()).toEqual([
      "button",
      "input",
      "nativeSelect",
      "popover",
      "skeleton",
      "spinner",
      "switch",
      "textarea",
    ]);

    const button = colourUtilities(componentSources.button);
    // The headline case: `bg-primary` is the class the whole black
    // theme exists to paint, and it is the first thing that vanishes
    // when the extractor starts mispairing quotes.
    expect(button).toContain("bg-primary");
    // The rest of what the PR body advertises, named so a regression
    // says WHAT it lost rather than only how many.
    expect(button).toEqual(
      expect.arrayContaining([
        "bg-primary",
        "bg-primary-hover",
        "bg-primary-pressed",
        "ring-offset-background",
        "text-primary-foreground",
        "ring-ring",
        "bg-destructive",
        "border-border",
        "border-destructive",
      ])
    );
    // EXACT, not a subset. A containment check would still pass if the
    // extractor lost 16 of 17; a set check makes a registry update
    // that introduces a colour utility a diff somebody has to read.
    // (#235: +`bg-primary-hover`/`bg-primary-pressed` — the
    // light-fill hover/pressed steps — +`ring-offset-background`
    // — the 2px focus gap's paint — and +`text-muted-foreground`
    // — the disabled default's muted text, no fill.)
    expect(button).toEqual([
      "bg-background",
      "bg-destructive",
      "bg-input",
      "bg-muted",
      "bg-primary",
      "bg-primary-hover",
      "bg-primary-pressed",
      "bg-secondary",
      "border-border",
      "border-destructive",
      "border-input",
      "border-ring",
      "ring-destructive",
      "ring-offset-background",
      "ring-ring",
      "text-destructive",
      "text-foreground",
      "text-muted-foreground",
      "text-primary",
      "text-primary-foreground",
      "text-secondary-foreground",
    ]);

    // Same for the #230 Phase 1 skeleton: its one colour utility has to
    // route through a defined var like any other copied component, and
    // the pulse it declares must be the Tailwind utility the global
    // reduced-motion gate already collapses.
    expect(colourUtilities(componentSources.skeleton)).toEqual(["bg-accent"]);
    expect(classTokens(componentSources.skeleton)).toContain("animate-pulse");
  });

  it("routes every colour utility a copied component uses through a defined var", () => {
    // The real reference from a component into the theme is a class,
    // not a `var()`. `bg-primary` compiles to `var(--color-primary)`
    // to `var(--primary)`; if `--primary` is missing it renders
    // transparent and nothing warns. Each utility is resolved
    // through the same mapping Tailwind uses and must land on a var
    // both theme blocks define.
    const unresolved: string[] = [];
    for (const [name, source] of Object.entries(componentSources)) {
      for (const utility of colourUtilities(source)) {
        const key = themeKeyForUtility(utility);
        if (key === null) continue;
        const target = mapping.get(key);
        if (target === undefined) {
          unresolved.push(`${name}: ${utility} (no ${key} in @theme inline)`);
          continue;
        }
        if (!darkDefined.has(target)) {
          unresolved.push(
            `${name}: ${utility} -> ${target} undefined in the dark theme`
          );
        }
        if (!lightDefined.has(target)) {
          unresolved.push(
            `${name}: ${utility} -> ${target} undefined in the light theme`
          );
        }
      }
    }
    expect(unresolved).toEqual([]);
  });

  it("renders the default Button with bg-primary, against the real dark block", () => {
    // What this actually proves, narrowly: the generated Button really
    // does carry `bg-primary`, and `--primary` as the browser sees it
    // on the document root is the value the dark block declares —
    // read out of src/index.css, not typed in.
    //
    // What it deliberately does NOT claim: which rule wins. jsdom
    // compiles no CSS, implements no cascade layers, and does not run
    // Tailwind — an earlier version of this test injected its own
    // `.bg-primary{background-color:var(--primary)}` and then asserted
    // getComputedStyle echoed `var(--primary)` back, which was the
    // test agreeing with itself about a rule it had just written. That
    // echo is gone; the cascade half is asserted from the stylesheet
    // in the cascade describe below, and against the built bundle.
    const style = document.createElement("style");
    style.textContent = `:root{${DARK_BLOCK}}`;
    document.head.appendChild(style);
    try {
      const { container } = render(createElement(Button));
      const button = container.querySelector("button");
      expect(button).not.toBeNull();
      expect(button!.className.split(/\s+/)).toContain("bg-primary");
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--primary")
      ).toBe(darkDefined.get("--primary"));
      container.remove();
    } finally {
      style.remove();
    }
  });

  it("maps --radius to a rem length so rounded-* utilities resolve", () => {
    const radius = darkDefined.get("--radius");
    expect(radius).toMatch(/^[\d.]+rem$/);
  });
});

describe("cascade — the merged sheets load inside a layer", () => {
  /**
   * The contract, and the bug it prevents.
   *
   * The M3E sheets carry element resets (`button { background:
   * transparent; padding: 0; border: none }`) and they used to be
   * imported UNLAYERED from src/main.tsx. Per CSS Cascade L5 an
   * unlayered normal declaration outranks every layered one, so
   * those resets silently beat `bg-primary`, `px-2.5`, `border`,
   * `text-sm` and every other Tailwind utility in the shipped
   * bundle: components on the stack rendered unstyled while every
   * test stayed green, because the utilities resolve fine and lose
   * at paint time.
   *
   * So: one stylesheet entry, every sheet in a declared layer, and
   * utilities declared last.
   *
   * SCOPE, stated rather than implied: everything in this describe
   * reads src/index.css and src/main.tsx as SOURCE. It asserts the
   * contract that was written, not the bundle that came out. The
   * bundle-level layer order is checked separately and manually —
   * `npx vite build`, then read the layer offsets out of
   * `dist/assets/*.css` — and the result is recorded in the PR body.
   * A source assertion cannot see a bundler normalising a
   * declaration away, which is exactly what it does with
   * `@layer theme, base, components, utilities;`.
   */
  const LEGACY_DIR = resolve(process.cwd(), "src/styles");
  /** Every merged stylesheet on disk, as import specifiers. */
  const legacySheets = [
    "./styles.css",
    ...readdirSync(LEGACY_DIR)
      .filter((name) => name.endsWith(".css"))
      .map((name) => `./styles/${name}`),
  ].sort();

  /** `@import "<specifier>"[ layer(<name>)]` → `specifier -> layer`. */
  function importedLayers(): Map<string, string | null> {
    const out = new Map<string, string | null>();
    for (const match of cssCode.matchAll(
      /@import\s+["']([^"']+)["']([^;]*);/g
    )) {
      const qualifier = /\blayer\(\s*([a-z-]+)\s*\)/.exec(match[2]);
      out.set(match[1], qualifier ? qualifier[1] : null);
    }
    return out;
  }

  it("declares the layer order exactly once, ahead of every @import", () => {
    const statements =
      cssCode.match(/@layer\s+[a-z][a-z-]*(?:\s*,\s*[a-z][a-z-]*)*\s*;/gi) ??
      [];
    expect(statements).toHaveLength(1);
    // utilities LAST: that is what lets a utility outrank a reset.
    const order = (statements[0] ?? "")
      .replace(/@layer|;/g, "")
      .split(",")
      .map((s) => s.trim());
    expect(order).toEqual(["theme", "base", "components", "utilities"]);
    expect(cssCode.indexOf("@layer theme,")).toBeLessThan(
      cssCode.search(/@import\s+["']/)
    );
  });

  it("imports every merged sheet with layer(base)", () => {
    const layers = importedLayers();
    expect(
      [...layers.keys()].filter((spec) => legacySheets.includes(spec)).sort()
    ).toEqual(legacySheets);
    for (const specifier of legacySheets) {
      expect(`${specifier}: ${layers.get(specifier)}`).toBe(
        `${specifier}: base`
      );
    }
  });

  it("leaves no merged sheet unlayered", () => {
    // The whole point: an unlayered sheet outranks every utility
    // again, which is how the resets got in front of the theme.
    //
    // One exception, named: tw-animate-css ships `@utility` at-rules
    // and Tailwind refuses to parse one inside a layer
    // ("`@utility` cannot be nested"), so its import cannot carry
    // `layer(...)`. Its `@utility` classes land in the utilities
    // layer, where they rank correctly — ui/popover.tsx uses the
    // `animate-in`/`animate-out` data-state variants (review 06
    // D-05 records this against the older "nothing uses animate-*"
    // claim, which the popover invalidated). What the unlayered
    // import position contributes beyond that is 56 `@property --tw-*`
    // registrations, unlayered at top level after the utilities
    // layer closes, and that is inert: an `@property` registers a
    // custom property and declares no rule, so there is nothing there
    // for the unlayered position to out-rank, and the names it
    // registers (`--tw-*`) are ones no legacy sheet defines. So this
    // assertion fails the day a SECOND sheet is imported unlayered —
    // which is the only failure it is here to catch.
    const unlayered = [...importedLayers()]
      .filter(([, layer]) => layer === null)
      .map(([specifier]) => specifier);
    expect(unlayered).toEqual(["tw-animate-css"]);
  });

  it("keeps exactly one stylesheet entry, in src/main.tsx", () => {
    // A second `import "./x.css"` in main.tsx is unlayered by
    // definition and would reinstate the bug behind this file's back.
    const entries = [
      ...mainTsx.matchAll(/import\s+(?:[^"']*from\s+)?["']([^"']+\.css)["']/g),
    ].map((match) => match[1]);
    expect(entries).toEqual(["./index.css"]);
  });

  /* ----------------------------------------------------------
     The OTHER direction of the same contract (Defect A,
     round-4 visual QA).

     A bare `<button>` takes the UA's `color: buttontext`, and before
     R6-08 declared `color-scheme` on the themed roots that resolved
     to BLACK here — measured on the tab strip's elevated bar, where
     the close ×, the `+` and Split painted as embossing. (The scheme
     is declared now; the fallback stays because a variant's own
     `text-*` is still the only thing allowed to colour a control.)
     The answer has to be a LAYERED fallback: too weak to beat a
     variant's own `text-*` utility, strong enough to beat the UA.
     Those two facts are what these pins hold down — the rule's
     layer, its absence of `!important` (important declarations
     invert the layer order), and the utilities it must lose to.
     ---------------------------------------------------------- */

  /** Body of the top-level `@layer base { … }` block in
   *  src/index.css. Brace-matched, because `ruleBody`'s `\n}` scan
   *  stops at the first nested rule's closing brace. */
  function baseLayerBlock(): string {
    const start = cssCode.indexOf("@layer base {");
    if (start === -1)
      throw new Error("src/index.css: no top-level `@layer base` block");
    let depth = 0;
    for (
      let index = cssCode.indexOf("{", start);
      index < cssCode.length;
      index += 1
    ) {
      if (cssCode[index] === "{") depth += 1;
      else if (cssCode[index] === "}") {
        depth -= 1;
        if (depth === 0) return cssCode.slice(start, index + 1);
      }
    }
    throw new Error("src/index.css: unbalanced `@layer base` block");
  }

  it("answers the UA's `buttontext` from inside layer(base), by token", () => {
    const block = baseLayerBlock();
    // The rule itself: one declaration, one token. A raw colour here
    // would be a fourth theme's worth of paint nobody reviewed.
    expect(block).toMatch(
      /button\s*\{\s*color:\s*var\(--color-on-surface-variant\);\s*\}/
    );
    // No `!important`. For important declarations the EARLIER layer
    // wins, so an important colour in `base` would cross the layers in
    // the wrong direction and beat every `text-*` utility on every
    // variant — motion.css is the one place allowed to do that.
    expect(block).not.toMatch(/!important/);
    // …and the rest of src/index.css declares no button colour at all.
    // An unlayered `button { color }` here would out-rank the utilities
    // by Cascade L5 (normal declarations) exactly as the old unlayered
    // sheet imports did, repainting filled buttons quiet grey.
    expect(cssCode.replace(block, "")).not.toMatch(
      /(?:^|[^-\w])button\b[^{};]*\{/m
    );
    // The token it names resolves in both theme blocks.
    expect(definedVars(DARK_BLOCK).has("--color-on-surface-variant")).toBe(
      true
    );
    expect(definedVars(LIGHT_BLOCK).has("--color-on-surface-variant")).toBe(
      true
    );
  });

  /* ----------------------------------------------------------
     R6-08: the UA's own surfaces — scrollbars, form controls,
     system colours — are painted from `color-scheme`, and before
     this round the themed roots declared none. The UA therefore
     assumed a light scheme and painted a light scrollbar trough on
     the dark composer (the model picker's horizontal bar) and on
     the Sessions panel. R6-02/R6-06 fixed the layout symptoms;
     these pins hold down the ROOT cause.
     ---------------------------------------------------------- */

  it("answers the UA's scheme on every themed root", () => {
    expect(DARK_BLOCK).toMatch(/(?:^|[;{\s])color-scheme:\s*dark;/);
    expect(LIGHT_BLOCK).toMatch(/(?:^|[;{\s])color-scheme:\s*light;/);
    // High contrast is dark-based: it must not fall back to the UA's light.
    const highContrast =
      /:root\[data-theme="high-contrast"\],\s*\.nex-theme-high-contrast\s*\{([\s\S]*?)\n\}/.exec(
        cssCode
      )?.[1] ?? "";
    expect(highContrast).toMatch(/(?:^|[;{\s])color-scheme:\s*dark;/);
  });

  it("paints every scrollbar from the theme's own thumb tokens", () => {
    const at = cssCode.indexOf("*::-webkit-scrollbar");
    expect(at, "no scrollbar block in src/index.css").toBeGreaterThan(-1);
    const scrollbarRules = cssCode.slice(at, at + 1200);
    expect(scrollbarRules).toContain("*::-webkit-scrollbar-thumb");
    expect(scrollbarRules).toContain("background: var(--scrollbar-thumb)");
    expect(scrollbarRules).toContain(
      "background: var(--scrollbar-thumb-hover)"
    );
    // No raw colour in the scrollbar paint: it follows the theme.
    expect(scrollbarRules).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(scrollbarRules).not.toMatch(/\brgba?\(/);
  });

  it("keeps the webkit bar authoritative on the four scroll containers", () => {
    // WebView2/Chromium only: `scrollbar-width` or `scrollbar-color` on
    // these selectors would switch the element to the NATIVE bar path and
    // make every `::-webkit-scrollbar*` rule inert — including the hidden
    // arrow buttons. The webkit rules are the one paint path.
    const at = cssCode.indexOf("*::-webkit-scrollbar");
    expect(at).toBeGreaterThan(-1);
    const block = cssCode.slice(at, at + 1800);
    for (const selector of [
      ".nex-thread",
      ".nex-sessions-scroll",
      ".nex-composer-model-list",
      ".nex-context",
    ]) {
      expect(block, selector).toContain(selector);
    }

    const rule =
      /\.nex-thread,\s*\.nex-sessions-scroll,\s*\.nex-composer-model-list,\s*\.nex-context\s*\{([\s\S]*?)\n\s*\}/.exec(
        block
      )?.[1] ?? "";
    expect(rule).toContain("scrollbar-gutter: stable");
    expect(rule).not.toMatch(/scrollbar-width\s*:/);
    expect(rule).not.toMatch(/scrollbar-color\s*:/);

    expect(block).toMatch(
      /\*::-webkit-scrollbar\s*\{[^}]*width:\s*var\(--scrollbar-size\)/
    );
    expect(block).toMatch(
      /\*::-webkit-scrollbar-button\s*\{\s*display:\s*none;\s*\}/
    );

    // Chromium 121+/WebView2 disables `*::-webkit-scrollbar*` whenever
    // `scrollbar-width` or `scrollbar-color` is set unconditionally on `*`.
    // They may only appear inside `@supports not selector(::-webkit-scrollbar)`.
    const withoutFallback = cssCode.replace(
      /@supports\s+not\s+selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\s*\}/g,
      ""
    );
    expect(withoutFallback).not.toMatch(/scrollbar-width\s*:/);
    expect(withoutFallback).not.toMatch(/scrollbar-color\s*:/);
  });

  it("removes the platform's scrollbar buttons and leaves the corner transparent", () => {
    // The captured Sessions bar still painted the UA's up/down arrows on a
    // styled WebKit bar. The shell owns the whole bar, so both are reset.
    const at = cssCode.indexOf("*::-webkit-scrollbar");
    const block = cssCode.slice(at, at + 1800);
    expect(block).toMatch(
      /\*::-webkit-scrollbar-button\s*\{\s*display:\s*none;\s*\}/
    );
    expect(block).toMatch(
      /\*::-webkit-scrollbar-corner\s*\{\s*background:\s*transparent;\s*\}/
    );
  });

  it("keeps the scrollbar thumb a visible step, not the old 0.12 smudge", () => {
    // Token-level, not a pixel test: the dark thumb's alpha is the value
    // that made the bar read as a smudge (~1.4:1) on the floating panel.
    const dark = definedVars(DARK_BLOCK);
    expect(dark.get("--scrollbar-thumb")).toBe("rgba(255, 255, 255, 0.3)");
    expect(dark.get("--scrollbar-thumb-hover")).toBe(
      "rgba(255, 255, 255, 0.45)"
    );
    expect(dark.get("--scrollbar-thumb")).not.toContain("0.12");

    const light = definedVars(LIGHT_BLOCK);
    expect(light.get("--scrollbar-thumb")).toBe("rgba(0, 0, 0, 0.45)");
    expect(light.get("--scrollbar-thumb-hover")).toBe("rgba(0, 0, 0, 0.6)");

    // High contrast keeps its stronger pair.
    const highContrast =
      /:root\[data-theme="high-contrast"\],\s*\.nex-theme-high-contrast\s*\{([\s\S]*?)\n\}/.exec(
        cssCode
      )?.[1] ?? "";
    const hc = definedVars(highContrast);
    expect(hc.get("--scrollbar-thumb")).toBe("rgba(255, 255, 255, 0.35)");
    expect(hc.get("--scrollbar-thumb-hover")).toBe("rgba(255, 255, 255, 0.5)");
  });

  it("reserves the scrollbar gutter in every container that can show a vertical bar", () => {
    // The context popover's right-hand values sat under the bar
    // ("New Conversation" in the capture). A stable gutter keeps the
    // content lane clear in the thread, Sessions, model list and context.
    const at = cssCode.indexOf("*::-webkit-scrollbar");
    const block = cssCode.slice(at, at + 1800);
    const rule =
      /\.nex-thread,\s*\.nex-sessions-scroll,\s*\.nex-composer-model-list,\s*\.nex-context\s*\{([\s\S]*?)\n\s*\}/.exec(
        block
      )?.[1] ?? "";
    expect(rule).toContain("scrollbar-gutter: stable");
  });

  it("keeps the element reset free of tone, so this stays the only fallback", () => {
    // src/styles/theme.css says so in its own header ("element resets
    // never invent a tone"). Asserted as a declaration, because the
    // tempting one-line fix — adding `color` to that reset — would put
    // the same fallback in a sheet whose whole job is geometry, and the
    // next reader would find two sources for one role.
    const reset =
      /button\s*\{([\s\S]*?)\}/.exec(
        readRepoFile("src/styles/theme.css").replace(/\/\*[\s\S]*?\*\//g, "")
      )?.[1] ?? "";
    expect(reset).toMatch(/font-family:\s*inherit/);
    expect(reset).not.toMatch(/(?:^|;)\s*color\s*:/);
  });

  it("still lets a variant's own text utility outrank that fallback", () => {
    // The mechanism, spelled out: `base` comes BEFORE `utilities` in
    // the order declared once at the top of src/index.css, so a normal
    // `text-*` utility wins no matter how specific the fallback is.
    const order = (/@layer\s+([^;]+);/.exec(cssCode)?.[1] ?? "")
      .split(",")
      .map((layer) => layer.trim());
    expect(order).toEqual(["theme", "base", "components", "utilities"]);
    expect(order.indexOf("utilities")).toBeGreaterThan(order.indexOf("base"));

    // And the utilities that have to win are still declared, per
    // variant: filled, secondary, destructive and link paint at rest;
    // ghost paints on hover (that is the strip's brighten).
    const button = readRepoFile("src/components/ui/button.tsx");
    for (const utility of [
      "text-primary-foreground",
      "text-secondary-foreground",
      "text-destructive",
      "text-primary",
      "hover:text-foreground",
    ]) {
      expect(`${utility}: ${button.includes(utility)}`).toBe(
        `${utility}: true`
      );
    }
    // The ghost variant has no rest `text-*` at all — which is exactly
    // why the fallback exists, and why adding one to it instead (the
    // other tempting fix) would be a second mechanism for one tone.
    const ghost = /ghost:\s*"([^"]*)"/.exec(button)?.[1] ?? "";
    expect(ghost).toContain("hover:text-foreground");
    expect(ghost).not.toMatch(/(?:^|\s)text-/);
  });
});

describe("black theme — direction", () => {
  it("paints a near-black canvas", () => {
    const background = blackThemeVar("--background");
    expect(background.l).toBeLessThan(0.2);
    // Near-black means near-black, not #000: the canvas keeps a
    // hair of chroma so it reads as a surface.
    expect(background.c).toBeLessThan(0.02);
    expect(background.c).toBeGreaterThan(0);
  });

  it("keeps every surface barely lighter than the canvas", () => {
    const canvas = blackThemeVar("--background").l;
    const steps = ["--card", "--popover", "--muted", "--accent"].map(
      (name) => ({
        name,
        l: blackThemeVar(name).l,
      })
    );
    for (const step of steps) {
      expect(step.l).toBeGreaterThan(canvas);
      expect(step.l - canvas).toBeLessThanOrEqual(0.13);
    }
  });

  it("paints the primary action as a light fill with dark text", () => {
    // No hue: the action is `#EDEAE7` with the near-black canvas
    // colour as text on it. Pinned as the 16.08 pair (THEME §2) —
    // a band, not a point, so rounding the hex→oklch transcription
    // cannot fail the gate.
    const primary = blackThemeVar("--primary");
    const onPrimary = blackThemeVar("--primary-foreground");
    expect(primary.l).toBeGreaterThan(0.9);
    expect(primary.c).toBeLessThan(0.02);
    expect(onPrimary.l).toBeLessThan(0.2);
    const pair = contrastRatio(onPrimary, primary);
    expect(pair).toBeGreaterThanOrEqual(15.5);
    expect(pair).toBeLessThanOrEqual(16.6);
  });

  it("steps hover lighter and pressed darker, both achromatic and AA", () => {
    // State reads through LIGHTNESS, never hue: hover one step up
    // (`#F5F3EF`), pressed one step down (`#D8D4CE`), dark text on
    // both still clearing AA.
    const primary = blackThemeVar("--primary");
    const onPrimary = blackThemeVar("--primary-foreground");
    const hover = blackThemeVar("--primary-hover");
    const pressed = blackThemeVar("--primary-pressed");
    expect(hover.l).toBeGreaterThan(primary.l);
    expect(pressed.l).toBeLessThan(primary.l);
    expect(hover.c).toBeLessThan(0.02);
    expect(pressed.c).toBeLessThan(0.02);
    expect(contrastRatio(onPrimary, hover)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(onPrimary, pressed)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps every role achromatic except the state roles", () => {
    // THE mono pin (#235): no permanent blue, amber or violet
    // anywhere. The ONLY chromatic roles are the state signals —
    // `--state-ok/warn/err`, plus the pre-existing `--destructive`
    // — and the pin asserts they ARE chromatic, so a greyed-out
    // error state fails too. There is deliberately no hue assertion
    // anywhere in this file anymore: the cold-accent band
    // (h 200–270) died with the accent.
    const chromatic = new Set([
      "--state-ok",
      "--state-warn",
      "--state-err",
      "--destructive",
    ]);
    const themes = [
      ["dark", darkDefined],
      ["light", lightDefined],
    ] as const;
    for (const [label, vars] of themes) {
      for (const [name] of vars) {
        if (NON_COLOUR_VARS.has(name)) continue;
        const resolved = resolveVar(vars, name, darkDefined);
        const parsed = resolved ? parseOklch(resolved) : null;
        if (!parsed)
          throw new Error(
            `src/index.css: ${name} (${resolved ?? ""}) is not an oklch() value (${label})`
          );
        if (chromatic.has(name)) {
          expect(parsed.c).toBeGreaterThan(0.02);
        } else {
          expect(parsed.c).toBeLessThan(0.02);
        }
      }
    }
  });

  it("rings focus in white at 80%, not in colour", () => {
    // THEME §1: 2px solid white 80% + 2px offset. The token is the
    // colour; the width/offset live on the components (utilities:
    // `ring-2` + `ring-offset-2`; plain CSS: the two-shadow spell
    // in composer.css).
    const ring = blackThemeVar("--ring");
    expect(ring.l).toBeGreaterThan(0.99);
    expect(ring.c).toBeLessThan(0.02);
    expect(ring.a).toBeGreaterThanOrEqual(0.75);
    expect(ring.a).toBeLessThanOrEqual(0.85);
  });

  it("keeps the state roles legible on the canvas, both themes", () => {
    for (const name of ["--state-ok", "--state-warn", "--state-err"] as const) {
      expect(
        contrastRatio(blackThemeVar(name), blackThemeVar("--background"))
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(lightThemeVar(name), lightThemeVar("--background"))
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the quiet assistant footer at 4.5:1 on the dark and light canvas", () => {
    const conversation = readRepoFile("src/styles/conversation.css");
    expect(conversation).toMatch(
      /\.nex-message-actions-assistant\s*\{[^}]*opacity:\s*var\(--opacity-quiet\)/
    );
    expect(conversation).toMatch(
      /\.nex-message-actions-assistant :is\(\.nex-message-time, \.nex-message-action-btn\)\s*\{[^}]*color:\s*var\(--foreground\)/
    );
    const opacity = Number(resolveVar(darkDefined, "--opacity-quiet", darkDefined));
    expect(opacity).toBeGreaterThan(0);
    expect(opacity).toBeLessThan(1);
    for (const [theme, getColor] of [
      ["dark", blackThemeVar],
      ["light", lightThemeVar],
    ] as const) {
      const ink = getColor("--foreground");
      const canvas = getColor("--bg-canvas");
      expect(
        contrastOver({ ...ink, a: ink.a * opacity }, canvas),
        theme
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("separates surfaces with hairlines, not fills", () => {
    const canvas = blackThemeVar("--background");
    const border = blackThemeVar("--border");
    // Hairline borders are alpha-composited white at ~12%: they
    // read as a line without becoming a surface of their own.
    // WCAG 1.4.11's 3:1 floor governs boundaries a user needs to
    // identify a CONTROL; a decorative seam is exempt. What is
    // pinned here is the band: visible enough to read as a line,
    // faint enough to stay a line. A "hairline" that drifts to
    // invisible, or that inflates into a fill, both fail.
    const seam = contrastOver(border, canvas);
    expect(seam).toBeGreaterThan(1.2);
    expect(seam).toBeLessThan(3);
    // Alpha-composited, so it inherits whatever it sits on.
    expect(border.a).toBeGreaterThan(0);
    expect(border.a).toBeLessThanOrEqual(0.15);
    // Controls keep a slightly stronger edge than seams.
    expect(blackThemeVar("--input").a).toBeGreaterThan(border.a);
  });

  it("mutes secondary text and keeps it above the AA floor", () => {
    const foreground = blackThemeVar("--foreground");
    const mutedForeground = blackThemeVar("--muted-foreground");
    expect(mutedForeground.l).toBeLessThan(foreground.l);
    // Muted text is the first thing this theme dims, but never
    // past AA on any surface it lands on.
    for (const surface of ["--background", "--card", "--popover", "--muted"]) {
      expect(
        contrastRatio(mutedForeground, blackThemeVar(surface))
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("carries a legible primary text ladder", () => {
    const foreground = blackThemeVar("--foreground");
    for (const surface of ["--background", "--card", "--popover", "--muted"]) {
      expect(
        contrastRatio(foreground, blackThemeVar(surface))
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps text on the light fill above the AA floor", () => {
    // Subsumed by the 16.08 pair pin above; kept as the AA-floor
    // phrasing so the ladder reads complete.
    expect(
      contrastRatio(
        blackThemeVar("--primary-foreground"),
        blackThemeVar("--primary")
      )
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps text on the destructive fill above the AA floor", () => {
    expect(
      contrastRatio(
        blackThemeVar("--destructive-foreground"),
        blackThemeVar("--destructive")
      )
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the destructive role legible in both pairings it is used in", () => {
    const destructive = blackThemeVar("--destructive");
    const canvas = blackThemeVar("--background");
    // As text straight on the canvas…
    expect(contrastRatio(destructive, canvas)).toBeGreaterThanOrEqual(4.5);
    // …and as text on the `destructive/10` wash that shadcn's
    // destructive button variant paints behind it. The wash is
    // the generated component's, not the theme's, so this is the
    // assertion that keeps the two from drifting apart.
    expect(
      contrastOnWash(destructive, { ...destructive, a: 0.1 }, canvas)
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("gives the light counterpart the same mono discipline", () => {
    const light = lightThemeVar;
    expect(light("--background").l).toBeGreaterThan(0.95);
    // Same pair, swapped: dark fill, light text — still 16.08, so
    // identity does not change with the theme. No hue band: see
    // the achromatic sweep above, which covers both themes.
    expect(light("--primary").l).toBeLessThan(0.25);
    expect(light("--primary-foreground").l).toBeGreaterThan(0.9);
    const pair = contrastRatio(
      light("--primary-foreground"),
      light("--primary")
    );
    expect(pair).toBeGreaterThanOrEqual(15.5);
    expect(pair).toBeLessThanOrEqual(16.6);
    expect(
      contrastRatio(light("--foreground"), light("--background"))
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(light("--muted-foreground"), light("--background"))
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("selects both themes with the attribute the app actually writes", () => {
    // src/lib/useAppearance.ts writes `documentElement.dataset.theme`;
    // tokens.css treats a bare `:root` as dark. A `.dark`/`.light`
    // class pair matched nothing at runtime, and a `dark:` variant
    // keyed off it was dead on every screen.
    expect(css).toMatch(
      /@custom-variant\s+dark\s*\(\s*&:is\(\[data-theme="dark"\]/
    );
    expect(css).toMatch(/^:root\[data-theme="light"\] \{/m);
    expect(css).not.toMatch(/^\.dark \{/m);
    expect(css).not.toMatch(/^\.light \{/m);
  });
});

/* ----------------------------------------------------------
   Legacy hex tokens — the D-02 blind spot, closed (review 06).

   The oklch sweep above parses only oklch() values, so the
   relocated legacy tokens — hex/rgba literals, all parked in
   NON_COLOUR_VARS — dodged it entirely. That was the documented
   blind spot where legacy chroma survived: the amber set, and the
   pre-fix `#a89d8c` tertiary text (D-01) that painted eight sheets.

   This sweep closes it structurally. Every var in every theme
   block must classify as exactly one of:
     - oklch()            → swept by the oklch sweep above
     - NON_COLOUR_VARS    → not a colour (fonts, radii, spaces, …)
     - a colour literal   → swept HERE: alpha-composited over the
                            theme canvas, then held under the same
                            c < 0.02 pin — except the chromatic
                            survivors, who are named and reasoned
                            in CHROMATIC_SURVIVORS below
     - anything else      → the suite FAILS, so a future token can
                            never reopen the blind spot by accident
   ---------------------------------------------------------- */
describe("black theme — legacy hex tokens (D-02 composited-chroma sweep)", () => {
  // The HC root carries a co-selector (`.nex-theme-high-contrast`),
  // so the pattern spans the whole selector list — the top-level
  // ruleBody appends the brace itself.
  const hcBlock = ruleBody(
    /:root\[data-theme="high-contrast"\],\s*\.nex-theme-high-contrast/,
    "high-contrast theme block"
  );

  const themes = [
    ["dark/default", DARK_BLOCK],
    ["light", LIGHT_BLOCK],
    ["high-contrast", hcBlock],
  ] as const;

  /** The theme canvas as sRGB-encoded channels: the backdrop every
   *  token composites over. Achromatic by contract (the sweep above
   *  pins it), so an alpha wash's chroma scales by its alpha and the
   *  composite reads the chroma that actually paints. The HC block
   *  only overrides — like the browser, fall back to the dark root's
   *  canvas for anything it does not redeclare. */
  function canvasOf(body: string): [number, number, number] {
    const vars = definedVars(body);
    const resolved = resolveVar(vars, "--background", darkDefined);
    const parsed = parseOklch(resolved ?? "");
    if (!parsed)
      throw new Error(`--background is not oklch(): "${resolved ?? ""}"`);
    return oklchToSrgbChannels(parsed);
  }

  /**
   * The chromatic survivors, named with their reason. Everything NOT
   * in this map must composite to c < 0.02 (THEME §1's pin).
   *
   * Two families only:
   *   - the STATE signals (THEME §1: green/red/yellow exist ONLY as
   *     state signals) — the same family the oklch sweep exempts via
   *     `--state-ok/warn/err` + `--destructive`, in their legacy hex
   *     spellings;
   *   - the legacy AMBER infrastructure (06 §3), still var()-
   *     referenced by live sheets awaiting their migration
   *     (activityHealth, versionControl, context, onboarding,
   *     settings, theme.css, styles.css, components.css, Dock.tsx —
   *     comment-stripped grep, run this session). Re-pointing or
   *     pruning it here would restyle legacy sheets beyond this
   *     package's contract; it lands with D-11 + the re-skin PRs.
   */
  const CHROMATIC_SURVIVORS: ReadonlyMap<string, string> = new Map([
    ["--color-error", "state signal (THEME §1)"],
    ["--color-error-container", "state-signal wash (THEME §1)"],
    ["--color-error-filled", "state signal (THEME §1)"],
    ["--color-error-outline", "state-signal outline (THEME §1)"],
    ["--color-on-error", "state-signal companion (hc #201004, c=0.036)"],
    ["--color-on-error-container", "state-signal companion (THEME §1)"],
    ["--color-success", "state signal (THEME §1)"],
    ["--color-success-container", "state-signal wash (THEME §1)"],
    ["--color-on-success-container", "state-signal companion (THEME §1)"],
    [
      "--color-secondary-container",
      "success-family wash — the sage rgba(143,168,135,…) IS --state-ok's hex",
    ],
    ["--color-on-secondary-container", "success-family companion (sage tint)"],
  ]);

  it("sweeps every colour literal: composited chroma under the pin, survivors named", () => {
    for (const [label, body] of themes) {
      const canvas = canvasOf(body);
      const vars = definedVars(body);
      for (const [name, value] of vars) {
        if (NON_COLOUR_VARS.has(name)) continue;
        const resolved = resolveVar(vars, name, darkDefined) ?? value;
        if (parseOklch(resolved)) continue; // the oklch sweep above owns these
        const rgba = parseHexRgba(resolved) ?? parseRgbaFunctional(resolved);
        if (!rgba) {
          throw new Error(
            `src/index.css ${label}: ${name} = "${resolved}" is neither oklch(), a colour ` +
              `literal, nor in NON_COLOUR_VARS — the D-02 blind spot is reopening`
          );
        }
        const chroma = oklabChroma(srgbToOklab(compositedSrgb(rgba, canvas)));
        if (CHROMATIC_SURVIVORS.has(name)) continue;
        expect(
          chroma,
          `${name} (${resolved}) composites to c=${chroma.toFixed(4)} on the ${label} canvas — ` +
            `over the c<0.02 pin. Re-point it achromatic (D-01's pattern), or, if it is a ` +
            `sanctioned survivor, name it in CHROMATIC_SURVIVORS with the reason`
        ).toBeLessThan(0.02);
      }
    }
  });

  it("pins the tertiary text token under the pin in all three themes (D-01)", () => {
    for (const [label, body] of themes) {
      const vars = definedVars(body);
      const resolved = resolveVar(vars, "--color-on-surface-tertiary", darkDefined);
      expect(
        resolved,
        `--color-on-surface-tertiary missing in ${label}`
      ).toBeDefined();
      const parsed = parseOklch(resolved!);
      expect(
        parsed,
        `--color-on-surface-tertiary is not oklch() in ${label}: ${resolved}`
      ).not.toBeNull();
      expect(parsed!.c, `${label} tertiary`).toBeLessThan(0.02);
    }
  });

  it("round-trips the sRGB encoder the sweep relies on", () => {
    // linearToSrgb used the decode-side knee (0.04045) on the linear
    // value, so srgbToLinear(linearToSrgb(x)) was lossy for x in
    // (0.0031308, 0.04045] — 0.0238 round-tripped to 0.0769 — and
    // every dark-surface composite inherited the distortion. Fixed in
    // src/test/color.ts; this pin keeps both knees honest.
    for (let i = 0; i <= 255; i++) {
      const x = i / 255;
      expect(srgbToLinear(linearToSrgb(x))).toBeCloseTo(x, 12);
    }
  });

  it("finds no colour literal in any merged sheet (06 §4 raw-values sweep)", () => {
    // 06 §4 swept the 18 sheets + styles.css and found every hex hit
    // inside comments. This keeps that true: tokens only, no raw
    // hex/rgb/hsl in live declarations anywhere downstream of the
    // theme blocks. Comments are stripped first — the sheets document
    // issue ids (#230/#235/#220) and contrast arithmetic in prose.
    const sheets = [
      "src/styles.css",
      ...readdirSync(resolve(process.cwd(), "src/styles"))
        .filter((f) => f.endsWith(".css"))
        .map((f) => `src/styles/${f}`)
        .sort(),
    ];
    expect(sheets.length).toBe(20);
    for (const sheet of sheets) {
      const code = readRepoFile(sheet).replace(/\/\*[\s\S]*?\*\//g, "");
      expect(code, `${sheet}: raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(code, `${sheet}: rgb()/rgba()`).not.toMatch(/\brgba?\(/);
      expect(code, `${sheet}: hsl()/hsla()`).not.toMatch(/\bhsla?\(/);
    }
  });
});

/* ----------------------------------------------------------
   Stage 13 — 5-Step Surface Elevation & Contrast Parity
   (tokens-and-elevation-spec.md §1, §7.2, CFS-5).
   ---------------------------------------------------------- */
describe("Stage 13 — 5-step surface ladder & WCAG AA parity", () => {
  const hcBlock = ruleBody(
    /:root\[data-theme="high-contrast"\],\s*\.nex-theme-high-contrast/,
    "high-contrast theme block"
  );
  const hcDefined = definedVars(hcBlock);

  const FIVE_SURFACES = [
    "--bg-canvas",
    "--bg-surface-1",
    "--bg-surface-2",
    "--bg-elevated",
    "--bg-modal",
  ] as const;

  const TEXT_ROLES = [
    "--foreground",
    "--muted-foreground",
    "--text-3",
  ] as const;

  it("defines distinct 5-step monochrome surface ladders across Dark, Light, and High-Contrast", () => {
    // Dark: monotonic rise from canvas -> surface-1 -> surface-2 -> elevated
    const dCanvas = blockVar(darkDefined, "--bg-canvas", "dark");
    const dS1 = blockVar(darkDefined, "--bg-surface-1", "dark");
    const dS2 = blockVar(darkDefined, "--bg-surface-2", "dark");
    const dElev = blockVar(darkDefined, "--bg-elevated", "dark");
    const dModal = blockVar(darkDefined, "--bg-modal", "dark");
    expect(dCanvas.l).toBeLessThan(dS1.l);
    expect(dS1.l).toBeLessThan(dS2.l);
    expect(dS2.l).toBeLessThan(dElev.l);
    expect(dModal.l).toBeGreaterThan(dS1.l);
    for (const s of [dCanvas, dS1, dS2, dElev, dModal]) {
      expect(s.c).toBeLessThanOrEqual(0.008);
    }

    // Light: recessed chrome (surface-2 < surface-1 < canvas < elevated/modal)
    const lCanvas = blockVar(lightDefined, "--bg-canvas", "light", darkDefined);
    const lS1 = blockVar(lightDefined, "--bg-surface-1", "light", darkDefined);
    const lS2 = blockVar(lightDefined, "--bg-surface-2", "light", darkDefined);
    const lElev = blockVar(lightDefined, "--bg-elevated", "light", darkDefined);
    const lModal = blockVar(lightDefined, "--bg-modal", "light", darkDefined);
    expect(lS2.l).toBeLessThan(lS1.l);
    expect(lS1.l).toBeLessThan(lCanvas.l);
    expect(lCanvas.l).toBeLessThan(lElev.l);
    expect(lModal.l).toBe(1);
    for (const s of [lCanvas, lS1, lS2, lElev, lModal]) {
      expect(s.c).toBeLessThanOrEqual(0.008);
    }

    // High-Contrast: monotonic dark steps, zero shadows, 0px scrim blur
    const hCanvas = blockVar(hcDefined, "--bg-canvas", "hc", darkDefined);
    const hS1 = blockVar(hcDefined, "--bg-surface-1", "hc", darkDefined);
    const hS2 = blockVar(hcDefined, "--bg-surface-2", "hc", darkDefined);
    const hElev = blockVar(hcDefined, "--bg-elevated", "hc", darkDefined);
    expect(hCanvas.l).toBeLessThan(hS1.l);
    expect(hS1.l).toBeLessThan(hS2.l);
    expect(hS2.l).toBeLessThan(hElev.l);
    expect(hcDefined.get("--scrim-blur")).toBe("0px");
    expect(hcDefined.get("--nex-sys-elevation-level1")).toBe("none");
    expect(hcDefined.get("--nex-sys-elevation-level2")).toBe("none");
    expect(darkDefined.get("--scrim-blur")).toBe("4px");
    expect(lightDefined.get("--scrim-blur")).toBe("4px");
  });

  it("clears WCAG AA (>= 4.5:1) for all 3 text roles on all 5 surfaces in Dark, Light, and High-Contrast", () => {
    const themeSets = [
      ["dark", darkDefined, undefined],
      ["light", lightDefined, darkDefined],
      ["high-contrast", hcDefined, darkDefined],
    ] as const;

    for (const [label, vars, fallback] of themeSets) {
      for (const textName of TEXT_ROLES) {
        const text = blockVar(vars, textName, label, fallback);
        for (const surfaceName of FIVE_SURFACES) {
          const surface = blockVar(vars, surfaceName, label, fallback);
          const cr = contrastRatio(text, surface);
          expect(
            cr,
            `${label}: ${textName} on ${surfaceName} (${cr.toFixed(2)}:1)`
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
