import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SETUP_COLLAPSED_KEY,
  SETUP_READY_SHOWN_KEY,
  SETUP_WORKSPACE_CHOSEN_KEY,
  useSetupChecklist,
  type UseSetupChecklistOptions,
} from "./useSetupChecklist";

const gitInfoMock = vi.fn();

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
  beforeEach(() => {
    window.localStorage.clear();
    gitInfoMock.mockReset();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it("preserves readyShown and suppresses flash during Session 2 startup load", async () => {
    window.localStorage.setItem(SETUP_WORKSPACE_CHOSEN_KEY, "1");
    window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");

    const gitDeferred = deferred<unknown>();
    gitInfoMock.mockReturnValueOnce(gitDeferred.promise);

    const { result, rerender } = renderHook<
      ReturnType<typeof useSetupChecklist>,
      UseSetupChecklistOptions
    >((props) => useSetupChecklist(props), {
      initialProps: {
        anyProviderAvailable: false,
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

    // Providers and workspace finish loading; gitInfo(1) starts but is still pending.
    rerender({
      anyProviderAvailable: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });
    expect(gitInfoMock).toHaveBeenCalledTimes(1);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");

    // Initial gitInfo(1) settles: all 3 required steps are done; entry stays hidden.
    await act(async () => {
      gitDeferred.resolve({ branch: "main" });
      await gitDeferred.promise;
    });

    expect(result.current.allRequiredDone).toBe(true);
    expect(result.current.visible).toBe(false);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
  });

  it("clears readyShown and re-shows checklist on Session 2 if a required step regressed", async () => {
    window.localStorage.setItem(SETUP_WORKSPACE_CHOSEN_KEY, "1");
    window.localStorage.setItem(SETUP_READY_SHOWN_KEY, "1");

    const gitDeferred = deferred<unknown>();
    gitInfoMock.mockReturnValueOnce(gitDeferred.promise);

    const { result, rerender } = renderHook<
      ReturnType<typeof useSetupChecklist>,
      UseSetupChecklistOptions
    >((props) => useSetupChecklist(props), {
      initialProps: {
        anyProviderAvailable: false,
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
      anyProviderAvailable: false,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });
    expect(result.current.visible).toBe(false);

    // Git probe settles -> all signals settled, but provider is missing.
    await act(async () => {
      gitDeferred.resolve({ branch: "main" });
      await gitDeferred.promise;
    });

    expect(result.current.allRequiredDone).toBe(false);
    expect(result.current.visible).toBe(true);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBeNull();
  });

  it("keeps entry visible during Session 1 when all required steps finish and records readyShown", async () => {
    window.localStorage.setItem(SETUP_WORKSPACE_CHOSEN_KEY, "1");
    gitInfoMock.mockResolvedValueOnce({ branch: "main" });

    const { result, rerender } = renderHook(
      (props: UseSetupChecklistOptions) => useSetupChecklist(props),
      {
        initialProps: {
          anyProviderAvailable: false,
          workspaceRoot: "/repo",
          providersLoading: false,
          workspaceLoading: false,
        },
      }
    );

    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      result.current.openExpanded();
    });
    expect(result.current.expanded).toBe(true);
    expect(result.current.visible).toBe(true);

    rerender({
      anyProviderAvailable: true,
      workspaceRoot: "/repo",
      providersLoading: false,
      workspaceLoading: false,
    });

    expect(result.current.allRequiredDone).toBe(true);
    expect(result.current.expanded).toBe(false);
    expect(result.current.visible).toBe(true);
    expect(window.localStorage.getItem(SETUP_READY_SHOWN_KEY)).toBe("1");
  });

  it("defaults to expanded when incomplete and respects explicit user collapse", async () => {
    gitInfoMock.mockResolvedValue({ branch: "main" });

    const { result, unmount } = renderHook(
      (props: UseSetupChecklistOptions) => useSetupChecklist(props),
      {
        initialProps: {
          anyProviderAvailable: false,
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
          anyProviderAvailable: false,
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
