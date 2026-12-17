import { expect, it, vi } from "vitest";
import {
  addProviderCredential,
  createProvider,
  getModelCapabilities,
  getResolvedSettings,
  hasProviderCredential,
  listReadyLocalProviders,
  removeProvider,
  rootsAdd,
  rootsList,
  rootsRemove,
  saveScopedSetting,
  setModelCapabilityOverride,
  setSetting,
  testProviderConnection,
} from "./tauri";

type FinishMockCall = <T>(result: Promise<T>) => Promise<T>;

async function withVisualMock(run: (finish: FinishMockCall) => Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(window, "__TAURI_INTERNALS__");
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  vi.useFakeTimers();
  try {
    vi.resetModules();
    await import("./mockBackend");
    await run(async (result) => {
      const [value] = await Promise.all([result, vi.runOnlyPendingTimersAsync()]);
      return value;
    });
  } finally {
    vi.useRealTimers();
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    if (previous) Object.defineProperty(window, "__TAURI_INTERNALS__", previous);
  }
}

it("projects only registered, effective loopback endpoints as ready in the visual-QA IPC mock", async () => {
  await withVisualMock(async (finish) => {
    expect(await finish(listReadyLocalProviders())).toEqual([]);
    const ollama = await finish(createProvider("ollama", "Ollama"));
    expect(await finish(hasProviderCredential("ollama"))).toBe(false);
    expect(await finish(listReadyLocalProviders())).toEqual(["ollama"]);

    await finish(setSetting("local.ollama.base_url", "https://runtime.example/v1"));
    await finish(addProviderCredential("ollama", "fixture-token"));
    expect(await finish(listReadyLocalProviders())).toEqual([]);

    const custom = await finish(createProvider("local_openai_compatible", "Local"));
    expect(await finish(testProviderConnection("local_openai_compatible", "http://localhost:17890/v1")))
      .toMatchObject({ ok: true });
    expect(await finish(listReadyLocalProviders())).toEqual([]);

    const key = "local.local_openai_compatible.base_url";
    await finish(setSetting(key, "http://localhost:65536/v1"));
    expect(await finish(listReadyLocalProviders())).toEqual([]);
    await finish(setSetting(key, "https://[::1]:17890/v1"));
    expect(await finish(listReadyLocalProviders())).toEqual(["local_openai_compatible"]);
    await finish(removeProvider(custom));
    await finish(removeProvider(ollama));
    expect(await finish(listReadyLocalProviders())).toEqual([]);
  });
});

it("keeps the visual-QA registry and layered settings consistent through fallback, selection and removal", async () => {
  await withVisualMock(async (finish) => {
    const fallback = await finish(rootsList());
    expect(fallback.configured).toBe(false);
    expect(fallback.active).not.toBe("");
    const personal = await finish(getResolvedSettings());
    expect(personal).toMatchObject({ workspace_root: null, has_project_config: false });
    await expect(finish(saveScopedSetting("project", "provider.selected", "openai_compat")))
      .rejects.toMatchObject({ kind: "invalidInput" });

    const chosen = await finish(rootsAdd("C:\\mock\\explicit-workspace"));
    expect(chosen.configured).toBe(true);
    const scoped = await finish(saveScopedSetting("project", "provider.selected", "openai_compat"));
    expect(scoped).toMatchObject({
      workspace_root: chosen.active, has_project_config: true,
      entries: { "provider.selected": { source: "project", value: "openai_compat" } },
    });

    expect(await finish(rootsRemove(chosen.active))).toMatchObject({
      active: fallback.active, configured: false,
    });
    const afterRemoval = await finish(getResolvedSettings());
    expect(afterRemoval).toMatchObject({ workspace_root: null, has_project_config: false });
    expect(afterRemoval.entries["provider.selected"]).toEqual(personal.entries["provider.selected"]);
    await expect(finish(saveScopedSetting("project", "provider.selected", "openai_compat")))
      .rejects.toMatchObject({ kind: "invalidInput" });
  });
});

it("does not apply a removed visual-QA project's capabilities to the default fallback", async () => {
  await withVisualMock(async (finish) => {
    const fallback = await finish(rootsList());
    const connection = "openai";
    const model = "gpt-5.2";
    await finish(setModelCapabilityOverride(connection, model, { context_window: 121_000 }, "personal"));
    const chosen = await finish(rootsAdd("C:\\mock\\capabilities-fixture"));
    await finish(setModelCapabilityOverride(connection, model, { context_window: 44_000 }, "project"));
    expect(await finish(getModelCapabilities(connection, model))).toMatchObject({
      context_window: 44_000, has_manual_override: true,
    });

    expect(await finish(rootsRemove(chosen.active))).toMatchObject({
      active: fallback.active, configured: false,
    });
    expect(await finish(getModelCapabilities(connection, model))).toMatchObject({
      context_window: 121_000, has_manual_override: true,
    });
    await expect(finish(setModelCapabilityOverride(connection, model, { context_window: 44_000 }, "project")))
      .rejects.toMatchObject({ kind: "invalidInput" });
  });
});
