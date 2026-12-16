import { describe, expect, it } from "vitest";
import { autonomyModeForProfile } from "./accessProfileMode";

describe("autonomyModeForProfile", () => {
  it("maps each AccessProfile to its internal AutonomyMode", () => {
    expect(autonomyModeForProfile("full_access")).toBe("full_autonomous");
    expect(autonomyModeForProfile("standard")).toBe("semi_autonomous");
    expect(autonomyModeForProfile("supervised")).toBe("supervised");
  });
});
