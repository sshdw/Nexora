import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import type { AccessProfileStore } from "../lib/useAccessProfile";
import AccessProfileControl from "./AccessProfileControl";

function makeStore(
  overrides: Partial<AccessProfileStore> = {}
): AccessProfileStore {
  return {
    profile: "standard",
    fullAccessAcknowledged: false,
    loading: false,
    saving: false,
    error: null,
    reload: vi.fn(async () => {}),
    setProfile: vi.fn(async () => null),
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.setItem(LOCALE_KEY, "en");
});

afterEach(() => {
  cleanup();
});

describe("AccessProfileControl", () => {
  it("delegates direct switches and Full access confirmation to onProfileChange when provided", async () => {
    const store = makeStore();
    const onProfileChange = vi.fn(async () => null);

    render(
      <LocaleProvider>
        <AccessProfileControl
          store={store}
          onProfileChange={onProfileChange}
          variant="list"
        />
      </LocaleProvider>
    );

    fireEvent.click(screen.getByRole("radio", { name: "Ask permissions" }));
    await waitFor(() =>
      expect(onProfileChange).toHaveBeenCalledWith("supervised")
    );
    expect(store.setProfile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: "Full access" }));
    const confirmBtn = await screen.findByRole("button", {
      name: /Enable Full access/i,
    });
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(onProfileChange).toHaveBeenCalledWith("full_access", {
        acknowledgeFullAccess: true,
      })
    );
    expect(store.setProfile).not.toHaveBeenCalled();
  });

  it("keeps a pending list option focused and ignores keyboard and pointer writes", () => {
    const store = makeStore();
    const view = (saving: boolean) => (
      <LocaleProvider>
        <AccessProfileControl store={{ ...store, saving }} variant="list" />
      </LocaleProvider>
    );
    const { rerender } = render(view(false));
    const radio = screen.getByRole("radio", { name: "Auto-approve safe" });
    radio.focus();
    rerender(view(true));
    expect(radio).toHaveFocus();
    expect(radio).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(radio, { key: "End" });
    fireEvent.click(radio);
    expect(store.setProfile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(view(false));
    fireEvent.keyDown(radio, { key: "End" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(store.setProfile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("falls back to store.setProfile when onProfileChange is omitted", async () => {
    const store = makeStore();

    render(
      <LocaleProvider>
        <AccessProfileControl store={store} variant="list" />
      </LocaleProvider>
    );

    fireEvent.click(screen.getByRole("radio", { name: "Ask permissions" }));
    await waitFor(() =>
      expect(store.setProfile).toHaveBeenCalledWith("supervised")
    );
  });
});
