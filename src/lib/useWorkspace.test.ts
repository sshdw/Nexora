import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";

const { recents, registry, changeRoot } = vi.hoisted(() => ({
  recents: vi.fn(), registry: vi.fn(), changeRoot: vi.fn(),
}));
vi.mock("./tauri", () => ({
  listWorkspaceRecent: recents,
  rootsList: registry,
  setWorkspaceRoot: changeRoot,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

beforeEach(() => {
  recents.mockReset();
  registry.mockReset();
  changeRoot.mockReset();
});

it("keeps the authoritative workspace and applies a new root when recent history fails", async () => {
  recents.mockRejectedValue({ kind: "db", message: "history unavailable" });
  registry
    .mockResolvedValueOnce({ active: "/workspace-a", configured: true, registry_complete: true, roots: ["/workspace-a"] })
    .mockResolvedValueOnce({ active: "/workspace-b", configured: true, registry_complete: true, roots: ["/workspace-b"] });
  changeRoot.mockResolvedValue("/workspace-b");

  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({ root: "/workspace-a", configured: true, recent: [] });
  await act(async () => {
    expect(await result.current.selectRecent("/workspace-b")).toBe("/workspace-b");
  });
  expect(result.current).toMatchObject({ root: "/workspace-b", configured: true, recent: [] });
});

it("leaves a failed registry unknown and can retry to a known unconfigured fallback", async () => {
  recents.mockResolvedValue([]);
  registry
    .mockRejectedValueOnce({ kind: "db", message: "registry unavailable" })
    .mockResolvedValueOnce({ active: "/app-data/fallback", configured: false, registry_complete: true, roots: ["/app-data/fallback"] });

  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({ root: null, configured: false, error: { kind: "db" } });
  await act(async () => result.current.reload());
  expect(result.current).toMatchObject({ root: "/app-data/fallback", configured: false, error: null });
});

it("omits only a positively identified implicit root from Projects, never from execution or the picker", async () => {
  const active = "/internal/agent_workspace";
  const sibling = "/user/agent_workspace";
  recents.mockResolvedValue([]);
  registry
    .mockResolvedValueOnce({ active, configured: false, registry_complete: true, active_is_implicit: true, roots: [active, sibling] })
    .mockResolvedValueOnce({ active, configured: false, registry_complete: true, active_is_implicit: false, roots: [active, sibling] });
  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({ root: active, roots: [active, sibling], projectRoots: [sibling] });
  await act(async () => result.current.reload());
  expect(result.current.projectRoots).toEqual([active, sibling]);
});

it("preserves the execution root, MRU and uncertain projection until a complete retry", async () => {
  const active = "/app-data/agent_workspace";
  const known = "/user/agent_workspace";
  const recency = [known];
  recents.mockResolvedValue(recency);
  registry
    .mockResolvedValueOnce({ active, configured: false, registry_complete: false,
      active_is_implicit: false, roots: [active, known] })
    .mockResolvedValueOnce({ active, configured: false, registry_complete: true,
      active_is_implicit: true, roots: [active, known] });

  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current).toMatchObject({ root: active, recent: recency,
    roots: [active, known], projectRoots: [active, known], projectRegistryIncomplete: true, error: null });
  await act(async () => result.current.reload());
  expect(result.current).toMatchObject({ root: active, recent: recency,
    roots: [active, known], projectRoots: [known], projectRegistryIncomplete: false, error: null });
});
