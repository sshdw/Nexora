import { describe, expect, it } from "vitest";
import {
  BUILT_IN_SLASH_COMMANDS,
  parseInlineTokens,
  segmentsToCanonicalText,
} from "./tokenParser";
import type { TokenCatalog } from "./types";

function makeCatalog(skillNames: string[] = ["swarm"]): TokenCatalog {
  return {
    skillNames: new Set(skillNames),
    mentionIcons: new Map([
      ["@file", "file"],
      ["@folder", "folder"],
      ["@diff", "diff"],
      ["@symbol", "symbol"],
    ]),
  };
}

describe("tokenParser", () => {
  it("regression: tokenizes only known catalog skills in 'read /etc/hosts then /swarm '", () => {
    const catalog = makeCatalog(["swarm"]);
    const input = "read /etc/hosts then /swarm ";
    const segments = parseInlineTokens(input, { catalog });

    expect(segmentsToCanonicalText(segments)).toBe(input);
    const tokens = segments.filter((segment) => segment.type === "token");
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.payload).toMatchObject({
      kind: "skill",
      id: "skill:swarm",
      label: "/swarm",
      canonical: "/swarm",
      icon: "skill",
    });
  });

  it("never tokenizes unknown slash paths like /etc, /v1, or /usr even when bounded by spaces", () => {
    const catalog = makeCatalog(["swarm"]);
    const input = "check /etc and /v1 and /usr then /swarm ";
    const segments = parseInlineTokens(input, { catalog });

    expect(segmentsToCanonicalText(segments)).toBe(input);
    const tokens = segments.filter((segment) => segment.type === "token");
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.payload.canonical).toBe("/swarm");
  });

  it("never tokenizes built-in slash commands even if listed in catalog", () => {
    const catalog = makeCatalog(["compact", "review", "plan"]);
    for (const cmd of BUILT_IN_SLASH_COMMANDS) {
      const segments = parseInlineTokens(`run /${cmd} now`, { catalog });
      expect(segments.every((segment) => segment.type === "text")).toBe(true);
    }
  });
});
