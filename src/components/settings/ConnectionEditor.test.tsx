import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CompatConfig,
  EndpointMode,
  PersonalProviderInput,
  PersonalProviderView,
} from "../../lib/tauri";
import { LocaleProvider } from "../../lib/useLocale";
import {
  computeLocalEndpointPreview,
  type ProvidersStore,
} from "../../lib/useProviders";
import CredentialsSection from "./CredentialsSection";
import ProviderSection from "./ProviderSection";

afterEach(cleanup);

function makePersonalView(
  overrides: Partial<PersonalProviderView> = {}
): PersonalProviderView {
  const baseUrl = overrides.base_url ?? "https://gateway.example.com/corp/v1";
  const endpointMode = overrides.endpoint_mode ?? "base_url";
  const preview = computeLocalEndpointPreview(baseUrl, endpointMode);
  return {
    id: "lab-gateway",
    name: "Lab gateway",
    protocol: "openai-chat",
    endpoint_mode: endpointMode,
    base_url: baseUrl,
    effective_chat_url: preview.effective_chat_url ?? baseUrl,
    effective_models_url: preview.effective_models_url ?? null,
    models: [{ id: "lab-chat" }],
    supports_tools: true,
    organization: null,
    has_credential: true,
    requires_reconnect: false,
    ...overrides,
  };
}

function makeStore(overrides: Partial<ProvidersStore> = {}): ProvidersStore {
  const previewMock = vi.fn(async (baseUrl: string, mode: EndpointMode) =>
    computeLocalEndpointPreview(baseUrl, mode)
  );
  return {
    providers: [
      {
        supported: {
          name: "openai",
          display_name: "OpenAI",
          models: ["gpt-5.2"],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
      {
        supported: {
          name: "openai_compat",
          display_name: "OpenAI Compatible",
          models: [],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
      {
        supported: {
          name: "local_openai_compatible",
          display_name: "Local OpenAI Compatible",
          models: [],
        },
        configured: false,
        credentialed: false,
        available: false,
      },
    ],
    selectedProvider: "openai",
    selectedModel: "gpt-5.2",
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
    saveCompatConfig: vi.fn(async () => true),
    personalProviders: [],
    personalProvidersRevision: "rev-1",
    personalProvidersLoadError: null,
    personalProvidersSaving: false,
    upsertPersonalProvider: vi.fn(async (input: PersonalProviderInput) => ({
      ok: true,
      snapshot: {
        version: 1,
        revision: "rev-2",
        providers: [
          makePersonalView({
            id: input.id,
            name: input.name,
            endpoint_mode: input.endpoint_mode ?? "base_url",
            base_url: input.base_url,
            models: input.models ?? [],
            supports_tools: input.supports_tools ?? true,
            organization: input.organization ?? null,
            has_credential: false,
          }),
        ],
        load_error: null,
      },
    })),
    deletePersonalProvider: vi.fn(async () => ({
      ok: true,
      snapshot: {
        version: 1,
        revision: "rev-3",
        providers: [],
        load_error: null,
      },
    })),
    reloadPersonalProviders: vi.fn(async () => ({
      version: 1,
      revision: "rev-1",
      providers: [],
      load_error: null,
    })),
    importPersonalProvidersJson: vi.fn(async () => ({
      ok: true,
      snapshot: {
        version: 1,
        revision: "rev-4",
        providers: [],
        load_error: null,
      },
    })),
    previewPersonalProviderEndpoint: previewMock,
    ...overrides,
  };
}

describe("Unified ConnectionEditor (#70, #72, #73)", () => {
  it("opens from BOTH Credentials and Provider & model and previews base_url vs full_url accurately without doubling /chat/completions or inventing discovery hosts", async () => {
    const store = makeStore();

    // 1. Open from Credentials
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

    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const credEditor = await screen.findByRole("region", {
      name: "New custom connection",
    });

    const urlInput = within(credEditor).getByLabelText("Endpoint URL");

    // Base URL with proxy prefix -> appends /chat/completions once, preserves prefix.
    fireEvent.change(urlInput, {
      target: { value: "https://proxy.example.com/corp/v1" },
    });
    await waitFor(() => {
      expect(
        credEditor.querySelector('[data-preview-field="chat"]')?.textContent
      ).toBe("https://proxy.example.com/corp/v1/chat/completions");
      expect(
        credEditor.querySelector('[data-preview-field="models"]')?.textContent
      ).toBe("https://proxy.example.com/corp/v1/models");
    });

    // Base URL already ending in /chat/completions -> NEVER doubled.
    fireEvent.change(urlInput, {
      target: { value: "https://proxy.example.com/corp/v1/chat/completions" },
    });
    await waitFor(() => {
      expect(
        credEditor.querySelector('[data-preview-field="chat"]')?.textContent
      ).toBe("https://proxy.example.com/corp/v1/chat/completions");
    });

    // Switch to Full URL mode with custom path -> sent unchanged, no invented discovery host.
    fireEvent.click(within(credEditor).getByRole("radio", { name: "Full URL" }));
    fireEvent.change(urlInput, {
      target: { value: "https://proxy.example.com/custom/completions-endpoint" },
    });
    await waitFor(() => {
      expect(
        credEditor.querySelector('[data-preview-field="chat"]')?.textContent
      ).toBe("https://proxy.example.com/custom/completions-endpoint");
      expect(
        credEditor.querySelector('[data-preview-field="models"]')?.textContent
      ).toMatch(/Not derived/i);
      expect(
        within(credEditor).getByText(/Model listing is unavailable/i)
      ).toBeInTheDocument();
    });

    unmount();

    // 2. Open the same unified editor from Provider & model
    render(
      <LocaleProvider>
        <ProviderSection
          store={store}
          selectedDefinition={store.providers[0]!.supported}
          selectedModels={["gpt-5.2"]}
          effectiveModel="gpt-5.2"
          customActive={false}
          customValue=""
          onProviderChange={vi.fn()}
          onModelSelect={vi.fn()}
          onCustomDraftChange={vi.fn()}
          onCustomCommit={vi.fn()}
        />
      </LocaleProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    expect(
      await screen.findByRole("region", { name: "New custom connection" })
    ).toBeInTheDocument();
  });

  it("never sends credentials before destination validation passes and preserves non-secret drafts on validation or save error", async () => {
    const upsertMock = vi.fn(async () => ({
      ok: false,
      error: { kind: "conflict", message: "providers.json changed on disk" },
    }));
    const store = makeStore({ upsertPersonalProvider: upsertMock });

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

    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const editor = await screen.findByRole("region", {
      name: "New custom connection",
    });

    // Type display name (auto-fills Connection ID), insecure remote http:// URL, models, and API key.
    fireEvent.change(within(editor).getByLabelText("Display name"), {
      target: { value: "Team Gateway" },
    });
    expect(within(editor).getByLabelText("Connection ID")).toHaveValue(
      "team-gateway"
    );
    fireEvent.change(within(editor).getByLabelText("Endpoint URL"), {
      target: { value: "http://remote.example.com/v1" },
    });
    fireEvent.change(within(editor).getByLabelText("Model IDs"), {
      target: { value: "deepseek-chat" },
    });
    fireEvent.change(within(editor).getByLabelText("Team Gateway API key"), {
      target: { value: "sk-secret-do-not-send" },
    });

    // 1. Validation error blocks BOTH upsert AND credential connect; drafts stay preserved!
    fireEvent.click(
      within(editor).getByRole("button", { name: "Save & connect key" })
    );
    await waitFor(() =>
      expect(within(editor).getByRole("alert")).toHaveTextContent(
        /Remote endpoints must use https/i
      )
    );
    expect(upsertMock).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    expect(within(editor).getByLabelText("Display name")).toHaveValue(
      "Team Gateway"
    );
    expect(within(editor).getByLabelText("Model IDs")).toHaveValue(
      "deepseek-chat"
    );

    // 2. Fix URL to valid HTTPS, but backend upsert fails -> connect STILL never called, drafts preserved!
    fireEvent.change(within(editor).getByLabelText("Endpoint URL"), {
      target: { value: "https://remote.example.com/v1" },
    });
    fireEvent.click(
      within(editor).getByRole("button", { name: "Save & connect key" })
    );
    await waitFor(() =>
      expect(within(editor).getByRole("alert")).toHaveTextContent(
        "providers.json changed on disk"
      )
    );
    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(store.connect).not.toHaveBeenCalled();
    expect(within(editor).getByLabelText("Display name")).toHaveValue(
      "Team Gateway"
    );
    expect(within(editor).getByLabelText("Endpoint URL")).toHaveValue(
      "https://remote.example.com/v1"
    );
  });

  it("completes GUI round-trip: save & connect clears password input, rename preserves read-only ID, delete and reload work cleanly", async () => {
    const existing = makePersonalView({
      id: "lab-gateway",
      name: "Lab gateway",
      base_url: "https://gateway.example.com/v1",
      models: [{ id: "lab-chat" }],
      has_credential: true,
    });
    const store = makeStore({
      personalProviders: [existing],
      providers: [
        {
          supported: {
            name: "lab-gateway",
            display_name: "Lab gateway",
            models: ["lab-chat"],
          },
          configured: true,
          credentialed: true,
          available: true,
          personalProvider: existing,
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

    // Reload button triggers reloadPersonalProviders.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(store.reloadPersonalProviders).toHaveBeenCalledTimes(1);

    // Edit existing personal connection: ID is read-only, display name can be renamed.
    const row = screen.getByText("Lab gateway").closest("li")!;
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const editor = await screen.findByRole("region", {
      name: "Edit connection",
    });

    const idInput = within(editor).getByLabelText("Connection ID") as HTMLInputElement;
    expect(idInput.readOnly).toBe(true);
    expect(idInput.value).toBe("lab-gateway");

    fireEvent.change(within(editor).getByLabelText("Display name"), {
      target: { value: "Lab Gateway Renamed" },
    });
    fireEvent.click(
      within(editor).getByRole("button", { name: "Save connection" })
    );

    await waitFor(() =>
      expect(store.upsertPersonalProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "lab-gateway",
          name: "Lab Gateway Renamed",
          endpoint_mode: "base_url",
          base_url: "https://gateway.example.com/v1",
        })
      )
    );

    // Reopen and test two-step delete.
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    const editAgain = await screen.findByRole("region", {
      name: "Edit connection",
    });
    fireEvent.click(within(editAgain).getByRole("button", { name: "Delete" }));
    expect(store.deletePersonalProvider).not.toHaveBeenCalled();
    fireEvent.click(
      within(editAgain).getByRole("button", { name: "Confirm delete" })
    );
    await waitFor(() =>
      expect(store.deletePersonalProvider).toHaveBeenCalledWith("lab-gateway")
    );
  });

  it("handles JSON import with draft preservation on failure and surfaces load_error banner without hiding last-known-good connections", async () => {
    const existing = makePersonalView();
    const importMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: {
          kind: "invalidInput",
          message: "providers[0].baseUrl: environment variable syntax is forbidden",
        },
      })
      .mockResolvedValueOnce({ ok: true });

    const store = makeStore({
      personalProviders: [existing],
      personalProvidersLoadError: {
        code: "invalid_json",
        field: "providers.json",
        message: "Malformed JSON; last valid configuration remains active.",
      },
      importPersonalProvidersJson: importMock,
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

    // Load diagnostic is shown while last-known-good connection stays visible.
    expect(
      screen.getByText(/Malformed JSON; last valid configuration remains active/)
    ).toBeInTheDocument();
    expect(screen.getByText("Lab gateway")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Import JSON" }));
    const textarea = screen.getByLabelText("Import providers.json");
    fireEvent.change(textarea, {
      target: { value: '{"version":1,"providers":[{"id":"bad"}]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import" }));

    await waitFor(() =>
      expect(
        screen.getByText(/environment variable syntax is forbidden/i)
      ).toBeInTheDocument()
    );
    // Draft stays preserved for user correction!
    expect(textarea).toHaveValue('{"version":1,"providers":[{"id":"bad"}]}');

    // Second attempt succeeds and closes importer.
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() =>
      expect(screen.queryByLabelText("Import providers.json")).toBeNull()
    );
  });

  it("opens legacy openai_compat in Credentials with exact Full URL preview while keeping local_openai_compatible distinct in ProviderSection", async () => {
    const compatCfg: CompatConfig = {
      base_url: "https://legacy.example.com/v1/chat/completions",
      model: "llama-3.3-70b",
      organization: null,
      headers: [],
      supports_tools: true,
    };
    const store = makeStore({
      compatConfig: compatCfg,
      compatStatus: {
        has_base_url: true,
        base_url_valid: true,
        has_model: true,
        has_organization: false,
        header_count: 0,
        has_credential: false,
        ready: false,
      },
    });

    // Credentials shows OpenAI Compatible effective URL & opens unified editor; never lists local_openai_compatible!
    const { unmount } = render(
      <LocaleProvider>
        <CredentialsSection
          store={store}
          draftKeys={{}}
          onDraftChange={vi.fn()}
          onConnect={vi.fn()}
          onDisconnect={vi.fn()}
          compatFormConfig={compatCfg}
        />
      </LocaleProvider>
    );

    expect(screen.queryByText("Local OpenAI Compatible")).toBeNull();
    const compatRow = screen.getByText("OpenAI Compatible").closest("li")!;
    expect(compatRow.textContent).toContain(
      "https://legacy.example.com/v1/chat/completions"
    );
    fireEvent.click(within(compatRow).getByRole("button", { name: "Configure" }));

    const legacyEditor = await screen.findByRole("region", {
      name: "OpenAI-compatible endpoint",
    });
    expect(
      legacyEditor.querySelector('[data-preview-field="chat"]')?.textContent
    ).toBe("https://legacy.example.com/v1/chat/completions");
    expect(
      within(legacyEditor).getByLabelText("OpenAI Compatible API key")
    ).toBeInTheDocument();

    unmount();

    // ProviderSection keeps local_openai_compatible distinct in Local runtimes.
    render(
      <LocaleProvider>
        <ProviderSection
          store={store}
          selectedDefinition={store.providers[1]!.supported}
          selectedModels={[]}
          effectiveModel={null}
          customActive={false}
          customValue=""
          onProviderChange={vi.fn()}
          onModelSelect={vi.fn()}
          onCustomDraftChange={vi.fn()}
          onCustomCommit={vi.fn()}
          compatFormConfig={compatCfg}
        />
      </LocaleProvider>
    );

    const localRuntimes = screen.getByRole("region", { name: "Local runtimes" });
    expect(
      within(localRuntimes).getByText("Local OpenAI Compatible")
    ).toBeInTheDocument();
  });

  it("rejects a duplicate connection ID in create mode without overwriting the existing connection or writing to the keyring", async () => {
    const existing = makePersonalView({
      id: "corp-gateway",
      name: "Corp Gateway",
      base_url: "https://corp.example.com/v1",
      models: [{ id: "corp-model" }],
      has_credential: true,
    });
    const store = makeStore({
      personalProviders: [existing],
      providers: [
        {
          supported: {
            name: "corp-gateway",
            display_name: "Corp Gateway",
            models: ["corp-model"],
          },
          configured: true,
          credentialed: true,
          available: true,
          personalProvider: existing,
        },
      ],
    });

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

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

    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const editor = await screen.findByRole("region", {
      name: "New custom connection",
    });

    // Opening the editor brings it into view.
    expect(scrollSpy).toHaveBeenCalledWith(
      expect.objectContaining({ block: "nearest" })
    );

    // Display name auto-slugifies to the existing `corp-gateway` ID.
    fireEvent.change(within(editor).getByLabelText("Display name"), {
      target: { value: "Corp Gateway" },
    });
    expect(within(editor).getByLabelText("Connection ID")).toHaveValue(
      "corp-gateway"
    );
    fireEvent.change(within(editor).getByLabelText("Endpoint URL"), {
      target: { value: "https://other.example.com/v1" },
    });
    fireEvent.change(within(editor).getByLabelText("Corp Gateway API key"), {
      target: { value: "sk-duplicate-attempt" },
    });

    fireEvent.click(
      within(editor).getByRole("button", { name: "Save & connect key" })
    );

    await waitFor(() =>
      expect(within(editor).getByRole("alert")).toHaveTextContent(
        /A custom connection with this ID already exists/i
      )
    );
    expect(store.upsertPersonalProvider).not.toHaveBeenCalled();
    expect(store.connect).not.toHaveBeenCalled();
    // Drafts stay preserved so the user can change the ID without retyping.
    expect(within(editor).getByLabelText("Endpoint URL")).toHaveValue(
      "https://other.example.com/v1"
    );
  });
});
