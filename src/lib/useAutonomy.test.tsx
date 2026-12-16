//! Store tests for `useAutonomy` (NEX-FE-003, Stage 15 #54).
//!
//! One store instance is shared by Settings and the conversation panes, owning
//! the persisted `access` profile store so a write through the instance is
//! visible to every consumer immediately.

import {
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AutonomyStore } from "./useAutonomy";
import { useAutonomy } from "./useAutonomy";

const { mockInvoke, profileState, settings } = vi.hoisted(() => {
  const profileState = { current: "standard" };
  const settings = new Map<string, string | null>();
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      if (command === "get_access_profile") {
        return profileState.current;
      }
      if (command === "set_access_profile") {
        const next = (args as { profile: string }).profile;
        profileState.current = next;
        return next;
      }
      if (command === "get_setting") {
        const key = (args as { key: string }).key;
        return settings.has(key) ? (settings.get(key) as string | null) : null;
      }
      if (command === "set_setting") {
        const { key, value } = args as { key: string; value: string | null };
        settings.set(key, value);
        return null;
      }
      throw new Error(`unexpected command ${command}`);
    }
  );
  return { mockInvoke, profileState, settings };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

beforeEach(() => {
  mockInvoke.mockClear();
  profileState.current = "standard";
  settings.clear();
});

describe("useAutonomy", () => {
  it("loads the persisted access profile", async () => {
    settings.set("agent.access_profile", "supervised");
    const { result } = renderHook(() => useAutonomy());
    await waitFor(() => expect(result.current.access.loading).toBe(false));
    expect(result.current.access.profile).toBe("supervised");
    expect(result.current.access.error).toBeNull();
  });

  it("shares one access store instance between two surfaces", async () => {
    function Reader({
      autonomy,
      label,
    }: {
      autonomy: AutonomyStore;
      label: string;
    }) {
      return (
        <div>
          <span data-testid={`profile-${label}`}>
            {autonomy.access.profile}
          </span>
          <button
            type="button"
            onClick={() => void autonomy.access.setProfile("supervised")}
          >
            set-{label}
          </button>
        </div>
      );
    }
    function Harness() {
      const autonomy = useAutonomy();
      return (
        <div>
          <Reader autonomy={autonomy} label="settings" />
          <Reader autonomy={autonomy} label="header" />
        </div>
      );
    }
    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByTestId("profile-settings")).toHaveTextContent(
        "standard"
      )
    );
    expect(screen.getByTestId("profile-header")).toHaveTextContent("standard");

    fireEvent.click(screen.getByRole("button", { name: "set-header" }));
    await waitFor(() =>
      expect(screen.getByTestId("profile-settings")).toHaveTextContent(
        "supervised"
      )
    );
    expect(screen.getByTestId("profile-header")).toHaveTextContent(
      "supervised"
    );
  });
});
