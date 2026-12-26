import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SETUP_COLLAPSED_KEY,
  SETUP_READY_SHOWN_KEY,
  useSetupChecklist,
  type UseSetupChecklistOptions,
} from "./useSetupChecklist";

import type { ProviderStatus } from "./useProviders";

const gitInfoMock = vi.fn();
const GIT_INFO = {
  branch: "main", files: [], files_overflow: 0, commits: [], conflicts: [],
  merge_in_progress: false,
};

function provider(name: string, overrides: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    supported: { name, display_name: name, models: ["example-model"] },
    configured: true,
    credentialed: true,
    available: true,
    ...overrides,
  };
}

const API_PROVIDER = provider("openai");


vi.mock("./tauri", () => ({
  gitInfo: (...args: unknown[]) => gitInfoMock(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useSetupChecklist", () => {
  it.each(["rejected_credentials", "forbidden_scope"] as const)(
    "keeps Compatible incomplete after %s even if presence is ready",
    (denial) => {
      const name = "openai_compat";
      const denied = provider(name, { discovery: {
        connection_id: name, auth_kind: "remote_api_key", status: "offline",
        authorization_failure: denial, completeness: "none", discovered_count: 0,
        is_stale: false, origin_requires_reconnect: false,
        identity: { connection_id: name, account_scope: "default", protocol: "openai",
          normalized_destination: "https://example.org/v1/models", credential_generation: 1 },
      } });
      const options = { providers: [denied], compatReady: true, workspaceConfigured: false, workspaceRoot: null };
      const { result, rerender } = renderHook(useSetupChecklist, { initialProps: options });
      expect(result.current.providerDone).toBe(false);
      rerender({ ...options, providers: [provider(name)] });
      expect(result.current.providerDone).toBe(true);
    }
  );

  beforeEach(() => {
    window.localStorage.clear();
    gitInfoMock.mockReset();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("preserves readyShown and suppresses flash during Session 2 startup load", async () => {
    window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");

    const gitDeferred = deferred<unknown>();
    gitInfoMock.mockReturnValueOnce(gitDeferred.promise);

    const { result, rerender } = renderHook<
      ReturnType<typeof useSetupChecklist>,
      UseSetupChecklistOptions
    >((props) => useSetupChecklist(props), {
      initialProps: {
        providers: [],
        compatReady: false,
        workspaceConfigured: true,
        workspaceRoot: null,
        providersLoading: true,
        workspaceLoading: true,
      },
    });

    // While providers and workspace are still loading, entry stays hidden and
    // readyShown is NOT wiped even though allRequiredDone is temporarily false.
    expect(result.current.visible).toBe(false);
    expect(result.current.allRequiredDone).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
    expect(gitInfoMock).not.toHaveBeenCalled();

    // Providers and workspace finish loading; workspace Git check starts but is still pending.
    rerender({
      providers: [API_PROVIDER],
      compatReady: false,
      workspaceConfigured: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });
    expect(gitInfoMock).toHaveBeenCalledExactlyOnceWith(1);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

    // Initial workspace Git check settles: all 3 required steps are done; entry stays hidden.
    await act(async () => {
      gitDeferred.resolve(GIT_INFO);
      await gitDeferred.promise;
    });

    expect(result.current.allRequiredDone).toBe(true);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
  });

  it("clears readyShown and re-shows checklist on Session 2 if a required step regressed", async () => {
    window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");

    const gitDeferred = deferred<unknown>();
    gitInfoMock.mockReturnValueOnce(gitDeferred.promise);

    const { result, rerender } = renderHook<
      ReturnType<typeof useSetupChecklist>,
      UseSetupChecklistOptions
    >((props) => useSetupChecklist(props), {
      initialProps: {
        providers: [],
        compatReady: false,
        workspaceConfigured: true,
        workspaceRoot: null,
        providersLoading: true,
        workspaceLoading: true,
      },
    });

    // Suppressed while loading.
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

    // Providers settle with NO provider available; workspace settles.
    rerender({
      providers: [],
      compatReady: false,
      workspaceConfigured: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });
    expect(result.current.visible).toBe(false);

    // Git probe settles -> all signals settled, but provider is missing.
    await act(async () => {
      gitDeferred.resolve(GIT_INFO);
      await gitDeferred.promise;
    });

    expect(result.current.allRequiredDone).toBe(false);
    expect(result.current.visible).toBe(true);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBeNull();
  });

  it("keeps a prior ready checklist hidden across an unknown registry and same-root retry", async () => {
    window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");
    const recoveredGit = deferred<unknown>();
    gitInfoMock.mockResolvedValueOnce(GIT_INFO).mockReturnValueOnce(recoveredGit.promise);
    const registered: UseSetupChecklistOptions = {
      providers: [API_PROVIDER],
      compatReady: false,
      workspaceConfigured: true,
      workspaceRoot: "/repo",
    };
    const { result, rerender } = renderHook(useSetupChecklist, { initialProps: registered });
    await waitFor(() => expect(result.current.allRequiredDone).toBe(true));
    expect(result.current.visible).toBe(false);

    // roots_list rejected, so there is no authoritative root or fallback.
    rerender({ ...registered, workspaceConfigured: false, workspaceRoot: null });
    expect(result.current.workspaceDone).toBe(false);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

    rerender(registered);
    expect(result.current.visible).toBe(false);
    await act(async () => recoveredGit.resolve(GIT_INFO));
    expect(result.current.allRequiredDone).toBe(true);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

    // A known fallback is different: the workspace is definitely unconfigured.
    rerender({ ...registered, workspaceConfigured: false });
    expect(result.current.visible).toBe(true);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBeNull();
  });

  it.each([false, true])(
    "settles a genuinely negative Compatible check without blocking another ready provider (%s)",
    async (hasOtherReadyProvider) => {
      window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");
      gitInfoMock.mockResolvedValue(GIT_INFO);
      const options: UseSetupChecklistOptions = {
        providers: [provider("openai_compat"), ...(hasOtherReadyProvider ? [API_PROVIDER] : [])],
        compatReady: null,
        workspaceConfigured: true,
        workspaceRoot: "/repo",
      };
      const { result, rerender } = renderHook(useSetupChecklist, { initialProps: options });

      await waitFor(() => expect(result.current.gitDone).toBe(true));
      expect(result.current.allRequiredDone).toBe(hasOtherReadyProvider);
      expect(result.current.visible).toBe(false);
      expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

      rerender({ ...options, compatReady: false });
      expect(result.current.visible).toBe(!hasOtherReadyProvider);
      expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe(
        hasOtherReadyProvider ? "1" : null
      );
    }
  );

  it("keeps entry visible during Session 1 when all required steps finish and records readyShown", async () => {
    gitInfoMock.mockResolvedValueOnce(GIT_INFO);

    const initialProps: UseSetupChecklistOptions = {
      providers: [],
      compatReady: false,
      workspaceConfigured: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    };
    const { result, rerender } = renderHook(useSetupChecklist, { initialProps });

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.openExpanded();
    });
    expect(result.current.expanded).toBe(true);
    expect(result.current.visible).toBe(true);

    rerender({
      providers: [API_PROVIDER],
      compatReady: false,
      workspaceConfigured: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });

    expect(result.current.allRequiredDone).toBe(true);
    expect(result.current.expanded).toBe(false);
    expect(result.current.visible).toBe(true);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
  });

  it("counts only an explicitly configured workspace, never a stale local flag or fallback", async () => {
    window.localStorage.setItem("nexora.setup.workspaceChosen", "1");
    gitInfoMock.mockResolvedValue(GIT_INFO);
    const options: UseSetupChecklistOptions = {
      providers: [API_PROVIDER],
      compatReady: false,
      workspaceRoot: "/fallback",
      workspaceConfigured: false,
    };
    const { result, rerender } = renderHook(useSetupChecklist, { initialProps: options });
    await waitFor(() => expect(result.current.gitDone).toBe(true));
    expect(result.current.workspaceDone).toBe(false);
    expect(result.current.allRequiredDone).toBe(false);

    window.localStorage.removeItem("nexora.setup.workspaceChosen");
    rerender({ ...options, workspaceRoot: "/registered", workspaceConfigured: true });
    await waitFor(() => expect(result.current.workspaceDone).toBe(true));
    await waitFor(() => expect(result.current.allRequiredDone).toBe(true));
    rerender(options);
    expect(result.current.workspaceDone).toBe(false);
    expect(result.current.allRequiredDone).toBe(false);
  });

  it("matches supported provider readiness using credential presence, OAuth, and keyless endpoints", () => {
    const options: UseSetupChecklistOptions = {
      providers: [provider("openai", { credentialed: false })],
      compatReady: false,
      workspaceRoot: null,
      workspaceConfigured: false,
    };
    const { result, rerender } = renderHook(useSetupChecklist, { initialProps: options });
    expect(result.current.providerDone).toBe(false);
    rerender({ ...options, providers: [provider("openai_compat")] });
    expect(result.current.providerDone).toBe(false);
    rerender({ ...options, providers: [provider("openai_compat")], compatReady: true });
    expect(result.current.providerDone).toBe(true);
    rerender({ ...options, providers: [provider("chatgpt_subscription", { available: false })] });
    expect(result.current.providerDone).toBe(false);
    rerender({ ...options, providers: [provider("chatgpt_subscription")] });
    expect(result.current.providerDone).toBe(true);
    rerender({
      ...options,
      providers: [provider("ollama", { credentialed: false })],
      readyLocalProviders: ["ollama"],
    });
    expect(result.current.providerDone).toBe(true);
    rerender({
      ...options,
      providers: [provider("ollama", { credentialed: false })],
      readyLocalProviders: [],
    });
    expect(result.current.providerDone).toBe(false);
    rerender({ ...options, providers: [provider("openai", { configured: false })] });
    expect(result.current.providerDone).toBe(false);
  });

  it("drops the previous Git result during a switch and ignores a stale response", async () => {
    const oldProbe = deferred<unknown>();
    const currentProbe = deferred<unknown>();
    gitInfoMock
      .mockResolvedValueOnce(GIT_INFO)
      .mockReturnValueOnce(oldProbe.promise)
      .mockReturnValueOnce(currentProbe.promise);
    const options: UseSetupChecklistOptions = {
      providers: [API_PROVIDER],
      compatReady: false,
      workspaceRoot: "/first",
      workspaceConfigured: true,
    };
    const { result, rerender } = renderHook(useSetupChecklist, { initialProps: options });
    await waitFor(() => expect(result.current.gitDone).toBe(true));
    rerender({ ...options, workspaceRoot: "/second" });
    expect(result.current.gitDone).toBe(false);
    rerender({ ...options, workspaceRoot: "/third" });
    await act(async () => {
      oldProbe.resolve(GIT_INFO);
      currentProbe.reject(new Error("not a Git repository"));
    });
    expect(result.current.gitDone).toBe(false);
    expect(result.current.allRequiredDone).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBeNull();
  });

  it("defaults to expanded when incomplete and respects explicit user collapse", async () => {
    gitInfoMock.mockResolvedValue(GIT_INFO);

    const { result, unmount } = renderHook(
      (props: UseSetupChecklistOptions) => useSetupChecklist(props),
      {
        initialProps: {
          providers: [],
          compatReady: false,
          workspaceConfigured: true,
          workspaceRoot: "/repo",
          providersLoading: false,
          workspaceLoading: false,
        },
      }
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.visible).toBe(true);
    expect(result.current.allRequiredDone).toBe(false);
    expect(result.current.expanded).toBe(true);

    act(() => {
      result.current.toggleExpanded();
    });
    expect(result.current.expanded).toBe(false);
    expect(window.localStorage.getItem(SETUP_COLLAPSED_KEY)).toBe("1");

    unmount();

    // Remounting preserves the explicit user collapse preference.
    const second = renderHook(
      (props: UseSetupChecklistOptions) => useSetupChecklist(props),
      {
        initialProps: {
          providers: [],
          compatReady: false,
          workspaceConfigured: true,
          workspaceRoot: "/repo",
          providersLoading: false,
          workspaceLoading: false,
        },
      }
    );
    expect(second.result.current.expanded).toBe(false);

    // Palette reopen clears collapse and expands again.
    act(() => {
      second.result.current.openFromPalette();
    });
    expect(second.result.current.expanded).toBe(true);
    expect(window.localStorage.getItem(SETUP_COLLAPSED_KEY)).toBeNull();
  });
});
