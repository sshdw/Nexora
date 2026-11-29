import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readRepoFile } from "../test/readRepoFile";

import {
  prefersReducedMotion,
  REDUCED_MOTION_QUERY,
  useReducedMotion,
} from "./useReducedMotion";

function mockReducedMotion(matches: boolean): {
  queries: string[];
  added: string[];
} {
  const queries: string[] = [];
  const added: string[] = [];
  vi.stubGlobal("matchMedia", (query: string) => {
    queries.push(query);
    return {
      matches: query === REDUCED_MOTION_QUERY ? matches : false,
      media: query,
      onchange: null,
      addEventListener: (type: string) => added.push(`${type}:${query}`),
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  });
  return { queries, added };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("reduced-motion gate — CSS half", () => {
  const css = readRepoFile("src/styles/motion.css");
  const reducedBlock =
    /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css);
  const declarations = reducedBlock?.[1].replace(/\/\*[\s\S]*?\*\//g, "") ?? "";

  it("ships a prefers-reduced-motion block", () => {
    expect(reducedBlock).not.toBeNull();
    expect(declarations).not.toBe("");
  });

  it("keeps the block in ONE file", () => {
    const entry = readRepoFile("src/index.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    expect(entry).not.toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/
    );
  });

  it("collapses durations and delays to a single frame", () => {
    expect(declarations).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
    expect(declarations).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(declarations).toMatch(/animation-delay:\s*0ms\s*!important/);
    expect(declarations).toMatch(/transition-delay:\s*0ms\s*!important/);
  });

  it("freezes looping keyframes at one iteration", () => {
    expect(declarations).toMatch(/animation-iteration-count:\s*1\s*!important/);
  });

  it("holds the end frame so a collapsed entrance cannot flash back to its start", () => {
    expect(declarations).toMatch(
      /animation-fill-mode:\s*forwards\s*!important/
    );
  });

  it("reaches pseudo-elements and wins over utilities", () => {
    expect(declarations).toMatch(/\*,\s*\*::before,\s*\*::after/);
    expect(declarations).toMatch(/!important/);
  });
});

describe("reduced-motion gate — JS half", () => {
  it("reports the OS preference synchronously", () => {
    const { queries } = mockReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(queries).toContain(REDUCED_MOTION_QUERY);
  });

  it("fails closed when matchMedia is unavailable", () => {
    vi.stubGlobal("matchMedia", undefined);
    expect(prefersReducedMotion()).toBe(true);
  });

  it("re-renders when the preference changes mid-session", () => {
    const { added } = mockReducedMotion(false);
    let value: boolean | null = null;
    function Probe() {
      value = useReducedMotion();
      return null;
    }
    render(<Probe />);
    expect(value).toBe(false);
    expect(added).toContain(`change:${REDUCED_MOTION_QUERY}`);
  });
});

describe("Stage 13 motion contract (CFS-6)", () => {
  const css = readRepoFile("src/styles/motion.css").replace(
    /\/\*[\s\S]*?\*\//g,
    ""
  );

  it("declares Emil Kowalski canonical easing curves with zero ease-in", () => {
    expect(css).toMatch(/--ease-out:\s*cubic-bezier\(0\.23,\s*1,\s*0\.32,\s*1\)/);
    expect(css).toMatch(
      /--ease-in-out:\s*cubic-bezier\(0\.77,\s*0,\s*0\.175,\s*1\)/
    );
    expect(css).toMatch(
      /--ease-drawer:\s*cubic-bezier\(0\.32,\s*0\.72,\s*0,\s*1\)/
    );
    // Zero ease-in or M3E standard-accelerate anywhere in motion.css
    expect(css).not.toMatch(/(?<![-\w])ease-in(?!-out)\b/);
    expect(css).not.toMatch(/cubic-bezier\(\s*0\.3,\s*0,\s*1,\s*1\s*\)/);
    // Retired 343ms/411ms underdamped linear() springs
    expect(css).not.toMatch(/343ms|411ms/);
    expect(css).not.toMatch(/linear\(/);
  });

  it("caps all interactive UI durations at <= 250ms and pins 0ms instant tier", () => {
    expect(css).toMatch(/--motion-duration-instant:\s*0ms/);
    expect(css).toMatch(/--nex-sys-motion-duration-hover:\s*var\(--motion-duration-hover\)/);
    expect(css).toMatch(/--motion-duration-hover:\s*120ms/);

    for (const name of [
      "--motion-duration-press",
      "--motion-duration-hover",
      "--motion-duration-exit",
      "--motion-duration-micro",
      "--motion-duration-popover",
      "--motion-duration-modal",
    ]) {
      const match = new RegExp(`${name}:\\s*(\\d+)ms`).exec(css);
      expect(match, `${name} missing`).not.toBeNull();
      const ms = Number(match![1]);
      expect(ms, `${name} must be <= 250ms`).toBeLessThanOrEqual(250);
      expect(ms, `${name} must be >= 100ms`).toBeGreaterThanOrEqual(100);
    }
  });

  it("never scales from 0 (popover >= 0.9, modal >= 0.9)", () => {
    const popScale = /--motion-scale-popover:\s*([\d.]+)/.exec(css);
    const modalScale = /--motion-scale-modal:\s*([\d.]+)/.exec(css);
    expect(Number(popScale?.[1])).toBeGreaterThanOrEqual(0.9);
    expect(Number(modalScale?.[1])).toBeGreaterThanOrEqual(0.9);
  });
});

describe("motion contract — adaptive levels (CFS-6d)", () => {
  const css = readRepoFile("src/styles/motion.css").replace(
    /\/\*[\s\S]*?\*\//g,
    ""
  );

  it("declares exactly three tier blocks on the html attribute", () => {
    expect(
      css.match(/^:root\[data-motion-level="l[123]"\]\s*\{/gm)?.length
    ).toBe(3);
    for (const level of ["l3", "l2", "l1"]) {
      expect(css).toMatch(
        new RegExp(`:root\\[data-motion-level="${level}"\\]\\s*\\{`)
      );
    }
  });

  it("keeps L2 «плавный» as the no-attribute default", () => {
    expect(css).toMatch(/--nex-sys-motion-entrance-easing:\s*var\(--ease-out\)/);
    expect(css).toMatch(/--motion-travel-message:\s*6px/);
    expect(css).toMatch(/--motion-scale-press:\s*0\.97/);
  });

  it("maps character values per level onto the sub-220ms contract", () => {
    const block = (level: string): string =>
      new RegExp(
        `:root\\[data-motion-level="${level}"\\]\\s*\\{([^}]*)\\}`
      ).exec(css)?.[1] ?? "";

    const l3 = block("l3");
    expect(l3).toMatch(/--motion-scale-press:\s*0\.96/);
    expect(l3).toMatch(/--nex-sys-motion-entrance-duration:\s*200ms/);
    expect(l3).toMatch(/--nex-sys-motion-entrance-travel:\s*8px/);

    const l2 = block("l2");
    expect(l2).toMatch(/--motion-scale-press:\s*0\.97/);
    expect(l2).toMatch(/--nex-sys-motion-entrance-duration:\s*160ms/);
    expect(l2).toMatch(/--nex-sys-motion-entrance-travel:\s*6px/);

    const l1 = block("l1");
    expect(l1).toMatch(/--motion-scale-press:\s*0\.985/);
    expect(l1).toMatch(/--nex-sys-motion-entrance-duration:\s*120ms/);
    expect(l1).toMatch(/--nex-sys-motion-entrance-travel:\s*0px/);
    expect(l1).toMatch(/--nex-sys-motion-press-release-duration:\s*100ms/);
  });

  it("always yields L1 under prefers-reduced-motion, manual choice included", () => {
    const blocks = [
      ...css.matchAll(
        /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g
      ),
    ];
    expect(blocks.length).toBe(2);
    const guard = blocks[1][1];
    expect(guard).toMatch(/:root,\s*:root\[data-motion-level="l3"\]/);
    expect(guard).toMatch(/--motion-scale-press:\s*0\.985/);
    expect(guard).toMatch(/--nex-sys-motion-entrance-travel:\s*0px/);
    expect(guard).toMatch(/--nex-sys-motion-entrance-easing:\s*var\(--ease-out\)/);
    expect(guard).toMatch(/--nex-sys-motion-press-release-duration:\s*100ms/);
  });
});
