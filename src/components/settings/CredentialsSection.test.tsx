import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionDiscoveryStatus } from "../../lib/tauri";
import { LocaleProvider } from "../../lib/useLocale";
import type { ProvidersStore } from "../../lib/useProviders";
import CredentialsSection from "./CredentialsSection";
import ProviderSection from "./ProviderSection";

afterEach(cleanup);

function makeStore(overrides: Partial<ProvidersStore> = {}): ProvidersStore {
  return {
    providers: [
      {
        supported: {
          name: "openai",
          display_name: "OpenAI",
          models: ["gpt-5.6-terra"],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
      {
        supported: {
          name: "chatgpt_subscription",
          display_name: "ChatGPT subscription",
          models: ["gpt-6.2-sol"],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
    ],
    selectedProvider: "openai",
    selectedModel: "gpt-5.6-terra",
    selectedEffort: null,
    capabilities: [],
    selectedCapabilities: null,
    loading: false,
    error: null,
    working: false,
    reload: vi.fn(async () => {}),
    selectProvider: vi.fn(async () => {}),
    selectModel: vi.fn(async () => {}),
    selectProviderAndModel: vi.fn(async () => {}),
    selectEffort: vi.fn(async () => {}),
    setCapabilityOverride: vi.fn(async () => null),
    refreshModelMetadata: vi.fn(async () => {}),
    connect: vi.fn(async () => true),
    disconnect: vi.fn(async () => {}),
    chatgptOAuth: {
      connected: false,
      has_refresh_token: false,
      expires_at: null,
      connected_at: null,
      auth_mode: "none",
      problem: null,
      models: [],
    },
    chatgptOAuthWorking: false,
    startChatGptOAuth: vi.fn(async () => true),
    refreshChatGptOAuth: vi.fn(async () => true),
    disconnectChatGptOAuth: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("CredentialsSection & ProviderSection — ChatGPT subscription (#75)", () => {
  it("gates ChatGPT OAuth sign-in behind explicit data-transmission disclosure and opt-in acknowledgment with no API-key input", () => {
    const store = makeStore();
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByLabelText("OpenAI API key")).toBeTruthy();
    expect(screen.queryByLabelText("ChatGPT subscription API key")).toBeNull();

    // Explicit data-transmission disclosure is visible BEFORE sign-in.
    const disclosure = screen.getByRole("note");
    expect(disclosure.textContent).toMatch(/Opt-in experimental feature/i);
    expect(disclosure.textContent).toMatch(
      /sends the conversation context.*to OpenAI/i
    );

    expect(
      screen.getByRole("region", {
        name: "ChatGPT Plus / Pro OAuth (Experimental)",
      })
    ).toBeTruthy();
    const signInBtn = screen.getByRole("button", {
      name: "Sign in with ChatGPT",
    }) as HTMLButtonElement;
    expect(signInBtn.className).toContain("nex-siwc-btn");
    expect(signInBtn.querySelector("svg")).not.toBeNull();
    expect(signInBtn.disabled).toBe(true);

    fireEvent.click(
      screen.getByLabelText(/I understand this is experimental/i)
    );
    expect(signInBtn.disabled).toBe(false);

    fireEvent.click(signInBtn);
    expect(store.startChatGptOAuth).toHaveBeenCalledTimes(1);
  });

  it("announces Waiting for browser busy state with role=status", () => {
    const store = makeStore({ chatgptOAuthWorking: true });
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );

    const oauth = screen.getByRole("region", {
      name: "ChatGPT Plus / Pro OAuth (Experimental)",
    });
    const statusNode = within(oauth).getByRole("status");
    expect(statusNode.textContent).toBe("Waiting for browser\u2026");
  });

  it("keeps Disconnect visibly accessible, separates session presence from plan entitlement, and moves secondary actions into a keyboard-accessible named menu", async () => {
    const store = makeStore({
      chatgptOAuth: {
        connected: true,
        has_refresh_token: true,
        expires_at: 1_900_000_000,
        connected_at: 1_899_996_400,
        auth_mode: "oauth",
        problem: null,
        models: [],
      },
    });
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );

    // API key Disconnect is not shown; ChatGPT Disconnect OAuth IS immediately visible.
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.getByText("OAuth connected")).toBeTruthy();
    expect(
      screen.getByText(/Session stored in OS keyring.*Plan quota applies/i)
    ).toBeTruthy();

    // Secondary actions live inside the named actions menu (row stays compact).
    expect(screen.queryByRole("menuitem", { name: "Refresh token" })).toBeNull();
    const menuTrigger = screen.getByRole("button", {
      name: "ChatGPT OAuth actions",
    });
    expect(menuTrigger).toHaveAttribute("aria-haspopup", "menu");
    expect(menuTrigger).toHaveAttribute("aria-expanded", "false");

    // Open menu -> Refresh token, Manage usage link, and disclosure note are accessible.
    fireEvent.click(menuTrigger);
    expect(menuTrigger).toHaveAttribute("aria-expanded", "true");
    const menu = await screen.findByRole("menu", {
      name: "ChatGPT OAuth actions",
    });
    const refreshItem = within(menu).getByRole("menuitem", {
      name: "Refresh token",
    });
    const manageItem = within(menu).getByRole("menuitem", {
      name: "Manage usage in ChatGPT",
    });
    expect(manageItem.getAttribute("href")).toBe("https://chatgpt.com/#settings");
    expect(within(menu).getByRole("note").textContent).toMatch(
      /sends the conversation context/i
    );

    // Arrow key navigation moves focus between menu items, Escape closes & restores focus.
    refreshItem.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(manageItem);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(refreshItem);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "ChatGPT OAuth actions" })).toBeNull()
    );
    expect(document.activeElement).toBe(menuTrigger);

    // Reopen and invoke Refresh token.
    fireEvent.click(menuTrigger);
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Refresh token" })
    );
    expect(store.refreshChatGptOAuth).toHaveBeenCalledTimes(1);

    // Disconnect OAuth remains directly accessible on the row.
    fireEvent.click(screen.getByRole("button", { name: "Disconnect OAuth" }));
    expect(store.disconnectChatGptOAuth).toHaveBeenCalledTimes(1);
  });

  it("offers direct reauthorization and Disconnect when session expired (reauthorization_required)", () => {
    const base = makeStore();
    const store = makeStore({
      chatgptOAuth: {
        ...base.chatgptOAuth!,
        connected: false,
        problem: "reauthorization_required",
      },
    });
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );
    expect(screen.getByText("Reauthorization required")).toBeTruthy();
    const signInBtn = screen.getByRole("button", {
      name: "Sign in with ChatGPT",
    }) as HTMLButtonElement;
    expect(signInBtn.disabled).toBe(false);
    fireEvent.click(signInBtn);
    expect(store.startChatGptOAuth).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect OAuth" }));
    expect(store.disconnectChatGptOAuth).toHaveBeenCalledTimes(1);
  });

  it("keeps a visible cleanup action when stored credentials cannot be used", () => {
    const base = makeStore();
    const store = makeStore({
      chatgptOAuth: { ...base.chatgptOAuth!, problem: "cleanup_required" },
    });
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );
    expect(
      screen.queryByRole("button", { name: "Sign in with ChatGPT" })
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry cleanup" }));
    expect(store.disconnectChatGptOAuth).toHaveBeenCalledTimes(1);
  });

  it("can recheck a session in use without offering destructive cleanup", () => {
    const base = makeStore();
    const store = makeStore({
      chatgptOAuth: { ...base.chatgptOAuth!, problem: "other_instance" },
    });
    render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );
    expect(
      screen.queryByRole("button", { name: "Sign in with ChatGPT" })
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(store.reload).toHaveBeenCalledTimes(1);
  });

  it("identifies plan usage when the ChatGPT subscription provider is selected", () => {
    const store = makeStore({
      chatgptOAuth: {
        connected: true,
        has_refresh_token: true,
        expires_at: 1_900_000_000,
        connected_at: 1_899_996_400,
        auth_mode: "oauth",
        problem: null,
        models: [],
      },
    });

    render(
      <LocaleProvider>
        <ProviderSection
          store={store}
          selectedDefinition={store.providers[1]!.supported}
          selectedModels={["gpt-5.6-terra"]}
          effectiveModel="gpt-5.6-terra"
          customActive={false}
          customValue=""
          onProviderChange={vi.fn()}
          onModelSelect={vi.fn()}
          onCustomDraftChange={vi.fn()}
          onCustomCommit={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByText(/use your ChatGPT plan allowance/)).toBeTruthy();
  });

  it("renders scoped chatgptOAuthError on refresh/sign-in failure inside the OAuth row and clears it on unmount", () => {
    const clearChatGptOAuthError = vi.fn();
    const store = makeStore({
      chatgptOAuthError: {
        kind: "providerError",
        message: "ChatGPT OAuth token refresh failed",
      },
      clearChatGptOAuthError,
    });

    const { unmount } = render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
        />
      </LocaleProvider>
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "ChatGPT OAuth token refresh failed"
    );
    unmount();
    expect(clearChatGptOAuthError).toHaveBeenCalledTimes(1);
  });
});

describe("CredentialsSection — distinct auth & discovery status badges (#73)", () => {
  const cases: readonly [
    status: ConnectionDiscoveryStatus,
    credentialed: boolean,
    isStale: boolean,
    expectedLabel: string,
    expectedTone: string,
    hasGreenDot: boolean,
  ][] = [
    ["no_credentials", false, false, "No key", "none", false],
    ["saved", true, false, "Key saved", "saved", false],
    ["checking", true, false, "Checking\u2026", "checking", false],
    ["catalog_reachable", true, false, "Catalog reachable", "saved", false],
    ["verified", true, false, "Verified", "verified", true],
    ["verified", true, true, "Verified \u00b7 Stale", "warn", false],
    ["rejected_credentials", true, false, "Invalid key", "error", false],
    ["forbidden_scope", true, false, "Forbidden", "error", false],
    ["rate_limited", true, false, "Rate limited", "warn", false],
    ["offline", true, false, "Offline", "error", false],
    ["offline", true, true, "Offline \u00b7 Stale", "warn", false],
    [
      "unsupported_discovery",
      true,
      false,
      "Listing unavailable",
      "saved",
      false,
    ],
  ];

  it.each(cases)(
    "distinguishes %s (credentialed=%s, stale=%s) as %s without false green verified dot",
    (status, credentialed, isStale, expectedLabel, expectedTone, hasGreenDot) => {
      const store = makeStore({
        providers: [
          {
            supported: {
              name: "nvidia",
              display_name: "NVIDIA NIM",
              models: ["nvidia/nemotron-3-ultra-550b-a55b"],
            },
            configured: credentialed,
            credentialed,
            available: credentialed && status === "verified" && !isStale,
            checking: status === "checking",
            discovery: {
              connection_id: "nvidia",
              auth_kind: "remote_api_key",
              identity: {
                connection_id: "nvidia",
                normalized_destination: "https://integrate.api.nvidia.com/v1",
                credential_generation: 1,
                protocol: "openai-chat",
                account_scope: "default",
              },
              status,
              completeness: status === "verified" ? "complete" : "none",
              discovered_count: status === "verified" ? 12 : 0,
              is_stale: isStale,
              origin_requires_reconnect: false,
            },
          },
        ],
      });

      render(
        <LocaleProvider>
          <CredentialsSection
            store={store}
            draftKeys={{}}
            onDraftChange={vi.fn()}
            onConnect={vi.fn()}
            onDisconnect={vi.fn()}
          />
        </LocaleProvider>
      );

      const row = screen.getByLabelText("NVIDIA NIM API key").closest("li")!;
      const statusEl = within(row).getByRole("status");
      expect(statusEl).toHaveTextContent(expectedLabel);
      expect(statusEl).toHaveAttribute("data-tone", expectedTone);
      expect(Boolean(row.querySelector(".nex-provider-dot.is-ok"))).toBe(
        hasGreenDot
      );
    }
  );
});
