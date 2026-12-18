import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";

const { recents, registry, changeRoot, addRoot, removeRoot, picker } = vi.hoisted(() => ({
  recents: vi.fn(), registry: vi.fn(), changeRoot: vi.fn(),
  addRoot: vi.fn(), removeRoot: vi.fn(), picker: vi.fn(),
}));
vi.mock("./tauri", () => ({
  listWorkspaceRecent: recents,
  rootsList: registry,
  setWorkspaceRoot: changeRoot,
  rootsAdd: addRoot,
  rootsRemove: removeRoot,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: picker }));

beforeEach(() => {
  recents.mockReset();
  registry.mockReset();
  changeRoot.mockReset();
  addRoot.mockReset();
  removeRoot.mockReset();
  picker.mockReset();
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
    roots: [active, known], projectRoots: [active, known], projectRegistryStatus: "partial", error: null });
  await act(async () => result.current.reload());
  expect(result.current).toMatchObject({ root: active, recent: recency,
    roots: [active, known], projectRoots: [known], projectRegistryStatus: "complete", error: null });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const complete = {
  active: "/workspace", configured: true, registry_complete: true,
  active_is_implicit: false, roots: ["/workspace"],
};

it("ignores a complete reply superseded by a rejected refresh and expires old project actions", async () => {
  const stale = deferred<typeof complete>();
  const newest = deferred<typeof complete>();
  recents.mockResolvedValue([]);
  registry.mockResolvedValueOnce(complete).mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(newest.promise).mockResolvedValueOnce(complete);
  const { result, unmount } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.projectRegistryStatus).toBe("complete"));
  const oldActions = result.current.projectActions;
  let previousRead!: Promise<void>;
  let currentRead!: Promise<void>;
  await act(async () => {
    previousRead = result.current.reload();
    currentRead = result.current.reload();
    expect(await oldActions.select("/from-history")).toBeNull();
  });
  expect(result.current).toMatchObject({ projectRegistryStatus: "loading", root: null, configured: false });
  await act(async () => { newest.reject({ kind: "io", message: "Registry unavailable" }); await currentRead; });
  await act(async () => { stale.resolve({ ...complete, active: "/stale", roots: ["/stale"] }); await previousRead; });
  expect(result.current).toMatchObject({ projectRegistryStatus: "unavailable", root: null, configured: false,
    projectRoots: ["/workspace"], error: { kind: "io" } });
  expect(await result.current.projectActions.remove("/workspace")).toBeNull();
  await act(async () => result.current.reload());
  expect(result.current.projectRegistryStatus).toBe("complete");
  expect(await oldActions.select("/from-history")).toBeNull();
  const newActions = result.current.projectActions;
  unmount();
  expect(await newActions.addFolder()).toBeNull();
  expect(changeRoot).not.toHaveBeenCalled();
  expect(removeRoot).not.toHaveBeenCalled();
  expect(picker).not.toHaveBeenCalled();
});

it("does not apply a folder selected against a prior complete snapshot", async () => {
  recents.mockResolvedValue([]);
  registry.mockResolvedValue(complete);
  const chosen = deferred<string>();
  picker.mockReturnValueOnce(chosen.promise);
  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.projectRegistryStatus).toBe("complete"));
  const adding = result.current.projectActions.addFolder();
  expect(picker).toHaveBeenCalledTimes(1);
  await act(async () => result.current.reload());
  expect(result.current.projectRegistryStatus).toBe("complete");
  chosen.resolve("/new-project");
  expect(await adding).toBeNull();
  expect(addRoot).not.toHaveBeenCalled();
});

it("leaves scope unknown if a setter may have failed after partially changing it", async () => {
  const changed = deferred<string>();
  const beta = { ...complete, active: "/beta", registry_complete: false, roots: ["/workspace", "/beta"] };
  recents.mockResolvedValue([]);
  registry.mockResolvedValueOnce(complete).mockResolvedValueOnce(beta);
  changeRoot.mockReturnValueOnce(changed.promise);
  const { result } = renderHook(useWorkspace);
  await waitFor(() => expect(result.current.projectRegistryStatus).toBe("complete"));
  const oldActions = result.current.projectActions;
  let selected!: Promise<string | null>;
  await act(async () => { selected = oldActions.select("/beta"); });
  expect(result.current).toMatchObject({ root: null, configured: false, projectRoots: ["/workspace"],
    saving: true, projectRegistryStatus: "loading" });
  await act(async () => result.current.reload()); // Do not expose a read mid-write.
  expect(registry).toHaveBeenCalledTimes(1);
  await act(async () => {
    changed.reject({ kind: "db", message: "The root could not be saved" });
    expect(await selected).toBeNull();
  });
  expect(result.current).toMatchObject({ root: null, configured: false, projectRoots: ["/workspace"],
    saving: false, projectRegistryStatus: "unavailable" });
  expect(await oldActions.remove("/workspace")).toBeNull();
  await act(async () => result.current.reload());
  expect(result.current).toMatchObject({ root: "/beta", configured: true, projectRegistryStatus: "partial" });
  expect(await result.current.projectActions.remove("/workspace")).toBeNull();
  expect(removeRoot).not.toHaveBeenCalled();
});
