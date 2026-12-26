//! Direct component pins for `ModelPicker` (AC-211 minimum set, review 03
//! §6.3 item 4). The composer-integrated path (open, filter, arrow keys,
//! Enter/Escape/click pick, error and settings footer) is already covered in
//! `Composer.test.tsx` through the real `Composer`; this file pins the
//! picker's own contract where only a direct render reaches it: the active
//! row initializing on the current selection when it survives the filter
//! (first row otherwise), hover moving the active row, the search query
//! resetting on close so a reopen shows the unfiltered list, and the
//! empty-filter Escape path closing without a pick.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import ModelPicker, { splitDistinguishingLabel } from "./ModelPicker";

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  );
});

afterAll(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(LOCALE_KEY);
});

type PickerProps = Parameters<typeof ModelPicker>[0];

function renderPicker(overrides: Partial<PickerProps> = {}) {
  const props: PickerProps = {
    selectedModel: "gpt-5.2",
    models: ["gpt-5.2", "gpt-5.2-mini", "claude-sonnet-4"],
    onSelectModel: () => {},
    onOpenSettings: () => {},
    ...overrides,
  };
  return render(
    <LocaleProvider>
      <ModelPicker {...props} />
    </LocaleProvider>
  );
}

const trigger = () =>
  screen.getByRole("button", { name: "Agent mode and model" });
const openPicker = () => fireEvent.click(trigger());
const list = () => screen.getByRole("listbox", { name: "Model" });
const search = () => screen.getByRole("searchbox", { name: "Search models" });

describe("ModelPicker — active row and query lifecycle", () => {
  it("lands the active row on the current selection when it survives the filter", () => {
    renderPicker({ selectedModel: "claude-sonnet-4" });
    openPicker();
    const options = within(list()).getAllByRole("option");
    // The selection is the third row: the active descendant names it, not
    // the first row.
    expect(search()).toHaveAttribute("aria-activedescendant", options[2]!.id);
    expect(options[2]).toHaveAttribute("data-active", "true");
  });

  it("falls back to the first row when the selection is not in the list", () => {
    renderPicker({ selectedModel: null });
    openPicker();
    const options = within(list()).getAllByRole("option");
    expect(search()).toHaveAttribute("aria-activedescendant", options[0]!.id);
  });

  it("moves the active row on hover without picking", () => {
    const onSelectModel = vi.fn();
    renderPicker({ onSelectModel });
    openPicker();
    const options = within(list()).getAllByRole("option");
    fireEvent.mouseEnter(options[1]!);
    expect(search()).toHaveAttribute("aria-activedescendant", options[1]!.id);
    expect(options[1]).toHaveAttribute("data-active", "true");
    expect(onSelectModel).not.toHaveBeenCalled();
  });

  it("picks the hovered row on click and re-renders from the prop only", async () => {
    const onSelectModel = vi.fn();
    const { rerender } = renderPicker({ onSelectModel });
    openPicker();
    fireEvent.click(screen.getByRole("option", { name: "claude-sonnet-4" }));
    expect(onSelectModel).toHaveBeenCalledWith("claude-sonnet-4");
    // The picker keeps no copy of the selection: the trigger still shows the
    // prop value until the provider store answers.
    expect(trigger()).toHaveTextContent("gpt-5.2");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    // The store answering (new prop) is what moves the trigger label.
    rerender(
      <LocaleProvider>
        <ModelPicker
          selectedModel="claude-sonnet-4"
          models={["gpt-5.2", "gpt-5.2-mini", "claude-sonnet-4"]}
          onSelectModel={onSelectModel}
          onOpenSettings={() => {}}
        />
      </LocaleProvider>
    );
    expect(trigger()).toHaveTextContent("claude-sonnet-4");
  });

  it("resets the search query on close so a reopen shows the full list", async () => {
    renderPicker();
    openPicker();
    fireEvent.change(search(), { target: { value: "mini" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(1);

    fireEvent.keyDown(search(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    openPicker();
    expect(within(list()).getAllByRole("option")).toHaveLength(3);
    expect(search()).toHaveValue("");
  });

  it("closes with Escape when the filter matches nothing, without picking", async () => {
    const onSelectModel = vi.fn();
    renderPicker({ onSelectModel });
    openPicker();
    fireEvent.change(search(), { target: { value: "no such model" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByText("No models match your search")).toBeInTheDocument();

    fireEvent.keyDown(search(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
    expect(onSelectModel).not.toHaveBeenCalled();
  });
});

describe("ModelPicker — connection grouping and effort capabilities", () => {
  it("groups models by connection_id and dispatches connection-aware selection", async () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({
      selectedConnectionId: "openai",
      selectedModel: "gpt-5.6-terra",
      models: ["gpt-5.6-terra", "claude-sonnet-5"],
      connectionGroups: [
        {
          connectionId: "openai",
          connectionName: "OpenAI",
          models: ["gpt-5.6-terra"],
        },
        {
          connectionId: "anthropic",
          connectionName: "Anthropic",
          models: ["claude-sonnet-5"],
        },
      ],
      onSelectConnectionModel,
    });
    openPicker();
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    expect(screen.getByText("Anthropic")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "claude-sonnet-5" }));
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "anthropic",
      "claude-sonnet-5"
    );
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("pins a clean Effort row outside the scrolling list with Default + supported levels only (#78, #89)", () => {
    const onSelectEffort = vi.fn();
    renderPicker({
      selectedConnectionId: "gemini",
      selectedModel: "gemini-3.6-flash",
      models: ["gemini-3.6-flash", "gemini-3.1-pro-preview"],
      capabilities: {
        connection_id: "gemini",
        model_id: "gemini-3.6-flash",
        context_window: 1_000_000,
        max_output_tokens: 65_536,
        supported_efforts: ["low", "high", "max"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "api_metadata",
        field_provenance: {
          context_window: "api_metadata",
          max_output_tokens: "api_metadata",
          supported_efforts: "api_metadata",
          supports_thinking: "api_metadata",
          supports_attachments: "api_metadata",
          supports_tools: "api_metadata",
        },
        has_manual_override: false,
      },
      selectedEffort: "high",
      onSelectEffort,
    });

    // Trigger carries static PopoverAnchor wrapper and no noisy effort pill.
    const btn = trigger();
    expect(btn.closest('[data-slot="popover-anchor"]')).not.toBeNull();
    expect(btn.querySelector(".nex-composer-model-effort-pill")).toBeNull();

    openPicker();

    // Never a slider, and the Effort radiogroup lives outside the scrolling listbox.
    expect(screen.queryByRole("slider", { name: "Effort" })).toBeNull();
    const listbox = list();
    const effortGroup = screen.getByRole("radiogroup", { name: "Effort" });
    expect(listbox.contains(effortGroup)).toBe(false);
    expect(
      listbox.compareDocumentPosition(effortGroup) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Shows ONLY Default + advertised levels (no fabricated Medium or Extra high).
    const radios = within(effortGroup).getAllByRole("radio");
    expect(radios.map((r) => r.textContent)).toEqual([
      "Default",
      "Low",
      "High",
      "Max",
    ]);
    expect(within(effortGroup).queryByRole("radio", { name: "Medium" })).toBeNull();
    expect(within(effortGroup).queryByRole("radio", { name: "Extra high" })).toBeNull();
    expect(within(effortGroup).getByRole("radio", { name: "High" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.getByText("Source: API")).toBeInTheDocument();

    // Clicking Default omits effort override (`null`); clicking Max sets `"max"`.
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "Default" }));
    expect(onSelectEffort).toHaveBeenCalledWith(null);
    fireEvent.click(within(effortGroup).getByRole("radio", { name: "Max" }));
    expect(onSelectEffort).toHaveBeenCalledWith("max");
  });

  it("hides the Effort row cleanly when a model supports thinking but has no configurable effort levels (#89)", () => {
    renderPicker({
      selectedConnectionId: "nvidia",
      selectedModel: "nvidia/nemotron-3-ultra-550b-a55b",
      models: ["nvidia/nemotron-3-ultra-550b-a55b"],
      capabilities: {
        connection_id: "nvidia",
        model_id: "nvidia/nemotron-3-ultra-550b-a55b",
        context_window: 1_000_000,
        max_output_tokens: 32_768,
        supported_efforts: [],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      selectedEffort: "high",
      onSelectEffort: vi.fn(),
    });

    openPicker();
    expect(screen.queryByRole("radiogroup", { name: "Effort" })).toBeNull();
    expect(screen.queryByRole("slider", { name: "Effort" })).toBeNull();
  });

  it("falls back visibly to Default when a previously saved effort is unsupported on the active model", () => {
    const onSelectEffort = vi.fn();
    renderPicker({
      selectedConnectionId: "openai",
      selectedModel: "gpt-5.2",
      models: ["gpt-5.2"],
      capabilities: {
        connection_id: "openai",
        model_id: "gpt-5.2",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supported_efforts: ["low", "high"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "built_in_catalog",
        has_manual_override: false,
      },
      selectedEffort: "max",
      onSelectEffort,
    });

    openPicker();
    const effortGroup = screen.getByRole("radiogroup", { name: "Effort" });
    expect(
      within(effortGroup).getByRole("radio", { name: "Default" })
    ).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("status")).toHaveTextContent(
      "Saved effort “Max” isn’t supported on this model — using Default."
    );
  });

  it("groups models across multiple preset connections with distinct headers and pinned effort controls", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({
      selectedConnectionId: "deepseek",
      selectedModel: "deepseek-reasoner",
      connectionGroups: [
        {
          connectionId: "deepseek",
          connectionName: "DeepSeek",
          models: ["deepseek-chat", "deepseek-reasoner"],
        },
        {
          connectionId: "xai",
          connectionName: "xAI",
          models: ["grok-3", "grok-3-mini"],
        },
        {
          connectionId: "mistral",
          connectionName: "Mistral",
          models: ["mistral-large-latest", "codestral-latest"],
        },
      ],
      capabilities: {
        connection_id: "deepseek",
        model_id: "deepseek-reasoner",
        context_window: 128000,
        max_output_tokens: 64000,
        supported_efforts: ["low", "medium", "high"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "built_in_catalog",
        has_manual_override: false,
      },
      selectedEffort: "high",
      onSelectEffort: vi.fn(),
      onSelectConnectionModel,
    });
    openPicker();

    expect(screen.getByText("DeepSeek")).toBeInTheDocument();
    expect(screen.getByText("xAI")).toBeInTheDocument();
    expect(screen.getByText("Mistral")).toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "Effort" })).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Effort" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "grok-3-mini" }));
    expect(onSelectConnectionModel).toHaveBeenCalledWith("xai", "grok-3-mini");
  });

  it("renders returned display names in trigger and options while dispatching the underlying model slug", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({
      selectedModel: "gpt-5.4-plan",
      selectedConnectionId: "chatgpt_subscription",
      models: ["gpt-5.4-plan", "gpt-5.4-mini-plan"],
      connectionGroups: [
        {
          connectionId: "chatgpt_subscription",
          connectionName: "ChatGPT subscription",
          models: ["gpt-5.4-plan", "gpt-5.4-mini-plan"],
          modelLabels: {
            "gpt-5.4-plan": "GPT-5.4",
            "gpt-5.4-mini-plan": "GPT-5.4 Mini",
          },
        },
      ],
      onSelectConnectionModel,
    });

    const trigger = screen.getByRole("button", { name: "Agent mode and model" });
    expect(trigger).toHaveTextContent("GPT-5.4");

    openPicker();
    expect(screen.getByRole("option", { name: "GPT-5.4" })).toBeInTheDocument();
    const miniOption = screen.getByRole("option", { name: "GPT-5.4 Mini" });
    fireEvent.click(miniOption);
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "chatgpt_subscription",
      "gpt-5.4-mini-plan"
    );
  });

  it("renders Local — Ollama group with context window, capability labels, and n/a when unknown", () => {
    const onSelectConnectionModel = vi.fn();
    const capabilitiesByKey = new Map([
      [
        "ollama::gemma4:latest",
        {
          connection_id: "ollama",
          model_id: "gemma4:latest",
          context_window: 8192,
          max_output_tokens: null,
          supported_efforts: ["low", "medium", "high"],
          supports_thinking: true,
          supports_attachments: true,
          supports_tools: true,
          provenance: "api_metadata" as const,
          has_manual_override: false,
        },
      ],
      [
        "local_openai_compatible::thin-local",
        {
          connection_id: "local_openai_compatible",
          model_id: "thin-local",
          context_window: null,
          max_output_tokens: null,
          supported_efforts: [],
          supports_thinking: false,
          supports_attachments: false,
          supports_tools: false,
          provenance: "unknown" as const,
          has_manual_override: false,
        },
      ],
    ]);

    renderPicker({
      selectedConnectionId: "ollama",
      selectedModel: "gemma4:latest",
      models: ["gemma4:latest", "thin-local"],
      connectionGroups: [
        {
          connectionId: "ollama",
          connectionName: "Local — Ollama",
          models: ["gemma4:latest"],
        },
        {
          connectionId: "local_openai_compatible",
          connectionName: "Local — OpenAI Compatible",
          models: ["thin-local"],
        },
      ],
      capabilitiesByKey,
      onSelectConnectionModel,
    });

    openPicker();
    expect(screen.getByText("Local — Ollama")).toBeInTheDocument();
    expect(screen.getByText("Local — OpenAI Compatible")).toBeInTheDocument();

    const gemmaOption = screen.getByRole("option", { name: "gemma4:latest" });
    expect(gemmaOption.textContent).toContain("8.2K");
    expect(gemmaOption.textContent).toContain("Tools");
    expect(gemmaOption.textContent).toContain("Vision");
    expect(gemmaOption.textContent).toContain("Thinking");

    const thinOption = screen.getByRole("option", { name: "thin-local" });
    expect(thinOption.textContent).toContain("n/a");

    fireEvent.click(thinOption);
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "local_openai_compatible",
      "thin-local"
    );
  });

  it("distinguishes identical model IDs across two custom connections and updates effort options per (connectionId, modelId)", async () => {
    const onSelectConnectionModel = vi.fn();
    const onSelectEffort = vi.fn();
    const capabilitiesByKey = new Map([
      [
        "gateway-a::example-chat",
        {
          connection_id: "gateway-a",
          model_id: "example-chat",
          context_window: 128_000,
          max_output_tokens: 16_384,
          supported_efforts: ["low", "high", "max"],
          supports_thinking: true,
          supports_attachments: false,
          supports_tools: true,
          provenance: "api_metadata" as const,
          has_manual_override: false,
        },
      ],
      [
        "gateway-b::example-chat",
        {
          connection_id: "gateway-b",
          model_id: "example-chat",
          context_window: null,
          max_output_tokens: null,
          supported_efforts: [],
          supports_thinking: false,
          supports_attachments: false,
          supports_tools: true,
          provenance: "unknown" as const,
          has_manual_override: false,
        },
      ],
    ]);

    const connectionGroups = [
      {
        connectionId: "gateway-a",
        connectionName: "Gateway A",
        models: ["example-chat"],
        modelLabels: { "example-chat": "Lab Chat" },
      },
      {
        connectionId: "gateway-b",
        connectionName: "Gateway B",
        models: ["example-chat"],
        modelLabels: { "example-chat": "Staging Chat" },
      },
    ];

    const { rerender } = renderPicker({
      selectedConnectionId: "gateway-a",
      selectedModel: "example-chat",
      models: ["example-chat"],
      connectionGroups,
      capabilities: capabilitiesByKey.get("gateway-a::example-chat")!,
      capabilitiesByKey,
      selectedEffort: "high",
      onSelectEffort,
      onSelectConnectionModel,
    });

    // Trigger disambiguates the active connection for duplicate model IDs.
    expect(trigger().querySelector(".nex-composer-model-conn")).toHaveTextContent(
      "Gateway A"
    );
    expect(trigger()).toHaveTextContent("Lab Chat");

    openPicker();
    expect(within(list()).getByText("Gateway A")).toBeInTheDocument();
    expect(within(list()).getByText("Gateway B")).toBeInTheDocument();

    // Both options expose exact wire ID subtly and carry distinct connection IDs.
    const options = within(list()).getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAttribute("data-connection-id", "gateway-a");
    expect(options[0]).toHaveAttribute("data-model-id", "example-chat");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[0]!.querySelector(".nex-composer-model-option-id")).toHaveTextContent(
      "example-chat"
    );
    expect(options[1]).toHaveAttribute("data-connection-id", "gateway-b");
    expect(options[1]).toHaveAttribute("aria-selected", "false");

    // Searchable by exact wire ID AND by connection name/ID.
    fireEvent.change(search(), { target: { value: "gateway-b" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(1);
    fireEvent.change(search(), { target: { value: "example-chat" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(2);

    // Effort row reflects gateway-a::example-chat.
    expect(screen.getByRole("radiogroup", { name: "Effort" })).toBeInTheDocument();

    // Clicking gateway-b dispatches exact (connectionId, modelId).
    fireEvent.click(within(list()).getAllByRole("option")[1]!);
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "gateway-b",
      "example-chat"
    );
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());

    // Rerendering with gateway-b::example-chat updates trigger and hides Effort row.
    rerender(
      <LocaleProvider>
        <ModelPicker
          selectedConnectionId="gateway-b"
          selectedModel="example-chat"
          models={["example-chat"]}
          connectionGroups={connectionGroups}
          capabilities={capabilitiesByKey.get("gateway-b::example-chat")!}
          capabilitiesByKey={capabilitiesByKey}
          selectedEffort={null}
          onSelectEffort={onSelectEffort}
          onSelectModel={() => {}}
          onSelectConnectionModel={onSelectConnectionModel}
          onOpenSettings={() => {}}
        />
      </LocaleProvider>
    );
    expect(trigger().querySelector(".nex-composer-model-conn")).toHaveTextContent(
      "Gateway B"
    );
    openPicker();
    expect(screen.queryByRole("radiogroup", { name: "Effort" })).toBeNull();
  });

  it("keeps distinguishing suffixes (Super / Ultra / Pro) intact in a non-truncating tail alongside metadata", () => {
    expect(splitDistinguishingLabel("nvidia/nemotron-3-super-120b-a12b")).toEqual({
      head: "nvidia/nemotron-3",
      tail: "-super-120b-a12b",
    });
    expect(splitDistinguishingLabel("nvidia/nemotron-3-ultra-550b-a55b")).toEqual({
      head: "nvidia/nemotron-3",
      tail: "-ultra-550b-a55b",
    });

    const capabilitiesByKey = new Map([
      [
        "nvidia::nvidia/nemotron-3-super-120b-a12b",
        {
          connection_id: "nvidia",
          model_id: "nvidia/nemotron-3-super-120b-a12b",
          context_window: 1_000_000,
          max_output_tokens: 32_768,
          supported_efforts: [],
          supports_thinking: true,
          supports_attachments: false,
          supports_tools: true,
          provenance: "api_metadata" as const,
          has_manual_override: false,
        },
      ],
      [
        "nvidia::nvidia/nemotron-3-ultra-550b-a55b",
        {
          connection_id: "nvidia",
          model_id: "nvidia/nemotron-3-ultra-550b-a55b",
          context_window: 1_000_000,
          max_output_tokens: 32_768,
          supported_efforts: [],
          supports_thinking: true,
          supports_attachments: false,
          supports_tools: true,
          provenance: "api_metadata" as const,
          has_manual_override: false,
        },
      ],
    ]);

    renderPicker({
      selectedConnectionId: "nvidia",
      selectedModel: "nvidia/nemotron-3-ultra-550b-a55b",
      connectionGroups: [
        {
          connectionId: "nvidia",
          connectionName: "NVIDIA NIM",
          models: [
            "nvidia/nemotron-3-super-120b-a12b",
            "nvidia/nemotron-3-ultra-550b-a55b",
          ],
        },
      ],
      capabilitiesByKey,
    });

    openPicker();
    const superOpt = screen.getByRole("option", {
      name: "nvidia/nemotron-3-super-120b-a12b",
    });
    const ultraOpt = screen.getByRole("option", {
      name: "nvidia/nemotron-3-ultra-550b-a55b",
    });
    expect(superOpt.querySelector(".nex-composer-model-option-tail")).toHaveTextContent(
      "-super-120b-a12b"
    );
    expect(ultraOpt.querySelector(".nex-composer-model-option-tail")).toHaveTextContent(
      "-ultra-550b-a55b"
    );
    // Metadata sits on the secondary sub-row, never competing with the model name row.
    expect(
      ultraOpt.querySelector(".nex-composer-model-option-row .nex-composer-model-option-meta")
    ).toBeNull();
    expect(
      ultraOpt.querySelector(".nex-composer-model-option-sub .nex-composer-model-option-meta")
    ).toHaveTextContent("1M · Tools · Thinking");
  });

  it("surfaces unavailable / stale saved selections with explicit recovery cue without silent substitution", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({
      selectedConnectionId: "nvidia",
      selectedModel: "nvidia/removed-model-v1",
      models: ["nvidia/nemotron-3-ultra-550b-a55b"],
      connectionGroups: [
        {
          connectionId: "nvidia",
          connectionName: "NVIDIA NIM",
          models: ["nvidia/nemotron-3-ultra-550b-a55b"],
          isStale: true,
        },
      ],
      capabilities: {
        connection_id: "nvidia",
        model_id: "nvidia/removed-model-v1",
        context_window: 128_000,
        max_output_tokens: 16_000,
        supported_efforts: ["low", "high"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      onSelectEffort: vi.fn(),
      onSelectConnectionModel,
    });

    // Trigger keeps the saved model name honestly and marks it unavailable.
    expect(trigger()).toHaveTextContent("nvidia/removed-model-v1");
    expect(trigger()).toHaveAttribute("data-selection-status", "unavailable");
    expect(onSelectConnectionModel).not.toHaveBeenCalled();

    openPicker();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Saved model “nvidia/removed-model-v1” is unavailable on this connection."
    );
    expect(screen.getByText("Stale")).toBeInTheDocument();
    // Effort row stays hidden while the saved selection is unavailable.
    expect(screen.queryByRole("radiogroup", { name: "Effort" })).toBeNull();

    // Explicit recovery button switches only when clicked.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Switch to nvidia/nemotron-3-ultra-550b-a55b",
      })
    );
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "nvidia",
      "nvidia/nemotron-3-ultra-550b-a55b"
    );
  });

  it("supports keyboard navigation across Effort radio options and returns focus to trigger on Escape", async () => {
    const onSelectEffort = vi.fn();
    renderPicker({
      selectedConnectionId: "openai",
      selectedModel: "gpt-5.2",
      models: ["gpt-5.2", "gpt-5.2-mini"],
      capabilities: {
        connection_id: "openai",
        model_id: "gpt-5.2",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supported_efforts: ["low", "medium", "high"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "built_in_catalog",
        has_manual_override: false,
      },
      selectedEffort: null,
      onSelectEffort,
    });

    openPicker();
    const effortGroup = screen.getByRole("radiogroup", { name: "Effort" });
    const defaultRadio = within(effortGroup).getByRole("radio", {
      name: "Default",
    });
    defaultRadio.focus();
    fireEvent.keyDown(defaultRadio, { key: "ArrowRight" });
    expect(onSelectEffort).toHaveBeenLastCalledWith("low");

    const lowRadio = within(effortGroup).getByRole("radio", { name: "Low" });
    fireEvent.keyDown(lowRadio, { key: "End" });
    expect(onSelectEffort).toHaveBeenLastCalledWith("high");

    const highRadio = within(effortGroup).getByRole("radio", { name: "High" });
    fireEvent.keyDown(highRadio, { key: "Home" });
    expect(onSelectEffort).toHaveBeenLastCalledWith(null);

    fireEvent.keyDown(defaultRadio, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    await waitFor(() => expect(trigger()).toHaveFocus());
  });

  it("renders Russian localization cleanly for Effort levels, provenance, and unavailable recovery", () => {
    window.localStorage.setItem(LOCALE_KEY, "ru");
    renderPicker({
      selectedConnectionId: "openai",
      selectedModel: "gpt-5.2",
      models: ["gpt-5.2"],
      capabilities: {
        connection_id: "openai",
        model_id: "gpt-5.2",
        context_window: 400_000,
        max_output_tokens: 128_000,
        supported_efforts: ["low", "high", "max"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
        is_stale: true,
      },
      selectedEffort: "medium",
      onSelectEffort: vi.fn(),
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Режим агента и модель" })
    );
    const effortGroup = screen.getByRole("radiogroup", {
      name: "Уровень размышлений",
    });
    expect(
      within(effortGroup)
        .getAllByRole("radio")
        .map((r) => r.textContent)
    ).toEqual(["По умолчанию", "Низкий", "Высокий", "Макс"]);
    expect(screen.getByText("Источник: API (устарело)")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Сохранённый уровень «Средний» не поддерживается этой моделью — используется «По умолчанию»."
    );
  });

  it("never silently substitutes a connection or marks multiple rows selected when selectedConnectionId is null in groupedMode", () => {
    renderPicker({
      selectedConnectionId: null,
      selectedModel: "example-chat",
      models: ["example-chat"],
      connectionGroups: [
        {
          connectionId: "gateway-a",
          connectionName: "Gateway A",
          models: ["example-chat"],
          modelLabels: { "example-chat": "Lab Chat" },
        },
        {
          connectionId: "gateway-b",
          connectionName: "Gateway B",
          models: ["example-chat"],
          modelLabels: { "example-chat": "Staging Chat" },
        },
      ],
      capabilities: {
        connection_id: "gateway-a",
        model_id: "example-chat",
        context_window: 128_000,
        max_output_tokens: 16_000,
        supported_efforts: ["low", "high"],
        supports_thinking: true,
        supports_attachments: false,
        supports_tools: true,
        provenance: "api_metadata",
        has_manual_override: false,
      },
      selectedEffort: "high",
      onSelectEffort: vi.fn(),
    });

    // Trigger must NOT substitute Gateway A's display label or connection badge.
    expect(trigger()).toHaveTextContent("example-chat");
    expect(trigger()).not.toHaveTextContent("Lab Chat");
    expect(trigger().querySelector(".nex-composer-model-conn")).toBeNull();
    expect(trigger()).toHaveAttribute("data-selection-status", "unavailable");

    openPicker();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Saved model “example-chat” is unavailable on this connection."
    );
    // Neither gateway's row may be marked selected or carry a checkmark.
    const options = within(list()).getAllByRole("option");
    expect(options).toHaveLength(2);
    for (const opt of options) {
      expect(opt).toHaveAttribute("aria-selected", "false");
      expect(opt.querySelector(".nex-composer-model-option-check")).toBeNull();
    }
    // Effort row stays hidden because active connection is unknown/unavailable.
    expect(screen.queryByRole("radiogroup", { name: "Effort" })).toBeNull();
  });

  it("omits the Switch-to recovery button when selectionUnavailableReason reports a blocked connection", () => {
    renderPicker({
      selectedConnectionId: "personal-lab",
      selectedModel: "example-chat",
      models: [],
      connectionGroups: [
        {
          connectionId: "personal-lab",
          connectionName: "Lab gateway",
          models: ["example-chat"],
        },
      ],
      selectionUnavailableReason: "Reconnect required",
      onSelectConnectionModel: vi.fn(),
    });

    openPicker();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Saved model “example-chat” is unavailable: Reconnect required"
    );
    expect(
      screen.queryByRole("button", { name: /Switch to/ })
    ).toBeNull();
  });
});
