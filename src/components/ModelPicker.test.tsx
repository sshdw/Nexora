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
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { LocaleProvider } from "../lib/useLocale";
import ModelPicker from "./ModelPicker";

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

  it("moves the active row on real pointer motion without picking", () => {
    const onSelectModel = vi.fn();
    renderPicker({ onSelectModel });
    openPicker();
    const options = within(list()).getAllByRole("option");
    fireEvent.mouseMove(options[1]!, { clientX: 88, clientY: 120 });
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

  it("omits Effort slider, Low/Medium/High buttons, and effort pill for a clean model list (#31)", () => {
    renderPicker({
      selectedConnectionId: "gemini",
      selectedModel: "gemini-3.6-flash",
      capabilities: {
        connection_id: "gemini",
        model_id: "gemini-3.6-flash",
        context_window: 1000000,
        max_output_tokens: 65536,
        supported_efforts: ["low", "medium", "high"],
        supports_thinking: true,
        supports_attachments: true,
        supports_tools: true,
        provenance: "manual_override",
        has_manual_override: true,
      },
      selectedEffort: "high",
      onSelectEffort: vi.fn(),
    });

    // Trigger carries static PopoverAnchor wrapper and no effort pill.
    const btn = trigger();
    expect(btn.closest('[data-slot="popover-anchor"]')).not.toBeNull();
    expect(btn.querySelector(".nex-composer-model-effort-pill")).toBeNull();

    openPicker();

    expect(screen.queryByRole("slider", { name: "Effort" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Effort" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Low" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Medium" })).toBeNull();
    expect(screen.queryByRole("button", { name: "High" })).toBeNull();
    expect(screen.queryByTestId("effort-unsupported")).toBeNull();
    expect(screen.queryByText("Manual override")).toBeNull();
  });

  it("groups models across multiple preset connections cleanly without effort controls", () => {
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
    expect(screen.queryByRole("group", { name: "Effort" })).toBeNull();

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

    const trigger = screen.getByRole("button", {
      name: "Agent mode and model",
    });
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

  it("renders Local — Ollama group with context window, capability labels, and unknown capacity", () => {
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
    expect(thinOption.textContent).toContain("Unknown");

    fireEvent.click(thinOption);
    expect(onSelectConnectionModel).toHaveBeenCalledWith(
      "local_openai_compatible",
      "thin-local"
    );
  });
});

const sharedGroups = [
  {
    connectionId: "direct",
    connectionName: "Direct",
    models: ["same/ultra"],
    modelLabels: { "same/ultra": "Aster Ultra" },
  },
  {
    connectionId: "host",
    connectionName: "Hosted",
    models: ["same/ultra"],
    modelLabels: { "same/ultra": "Hosted Aster" },
  },
];

describe("connection-scoped model rows", () => {
  it("duplicate_ids_remain_bound_to_selected_connection", () => {
    const select = vi.fn();
    renderPicker({
      connectionGroups: sharedGroups,
      selectedModel: "same/ultra",
      selectedConnectionId: "host",
      onSelectConnectionModel: select,
    });
    openPicker();
    const direct = within(list()).getByRole("group", { name: "Direct" });
    const hosted = within(list()).getByRole("group", { name: "Hosted" });
    expect(within(hosted).getByRole("option")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(within(direct).getByRole("option")).toHaveAttribute(
      "aria-selected",
      "false"
    );
    expect(within(hosted).getByText("same/ultra")).toBeVisible();
    expect(within(hosted).getByText("Unknown")).toBeVisible();
    fireEvent.change(search(), { target: { value: "same/ultra" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(2);
    fireEvent.change(search(), { target: { value: "ASTER ULTRA" } });
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(select.mock.calls).toEqual([["direct", "same/ultra"]]);
  });

  it("retains the navigated identity when a refreshed list changes row order", () => {
    const props = {
      models: [],
      selectedModel: "same/ultra",
      selectedConnectionId: "direct",
      connectionGroups: sharedGroups,
      onSelectModel: vi.fn(),
      onSelectConnectionModel: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const view = renderPicker(props);
    openPicker();
    fireEvent.keyDown(search(), { key: "End" });
    view.rerender(
      <LocaleProvider>
        <ModelPicker
          {...props}
          connectionGroups={[...sharedGroups].reverse()}
        />
      </LocaleProvider>
    );
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(props.onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  it("preserves missing selection and does not pick a same-id alternative", async () => {
    const props = {
      models: ["same/ultra"],
      selectedModel: "same/ultra",
      selectedConnectionId: "host",
      connectionGroups: [sharedGroups[0]!],
      onSelectModel: vi.fn(),
      onSelectConnectionModel: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const view = renderPicker(props);
    openPicker();
    expect(screen.getByRole("status")).toHaveTextContent("same/ultra");
    expect(within(list()).getByRole("option")).toHaveAttribute(
      "aria-selected",
      "false"
    );
    view.rerender(
      <LocaleProvider>
        <ModelPicker {...props} connectionGroups={[]} />
      </LocaleProvider>
    );
    expect(screen.queryByRole("option")).toBeNull();
    view.rerender(
      <LocaleProvider>
        <ModelPicker {...props} connectionGroups={sharedGroups} />
      </LocaleProvider>
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(trigger()).toHaveTextContent("Hosted Aster");
    expect(props.onSelectModel).not.toHaveBeenCalled();
    expect(props.onSelectConnectionModel).not.toHaveBeenCalled();
  });
});

it("does not borrow label, capacity, or a flat dispatch across connection identities", () => {
  const onSelectModel = vi.fn();
  const caps = {
    connection_id: "direct",
    model_id: "same/ultra",
    context_window: 131072,
    max_output_tokens: null,
    supported_efforts: [],
    supports_thinking: false,
    supports_attachments: false,
    supports_tools: false,
    provenance: "unknown" as const,
    has_manual_override: false,
    field_sources: {
      context_window: "fallback_hint" as const,
      max_output_tokens: "unknown" as const,
      supports_thinking: "unknown" as const,
      supports_attachments: "unknown" as const,
      supports_tools: "unknown" as const,
      supported_efforts: "unknown" as const,
    },
  };
  renderPicker({
    connectionGroups: [
      sharedGroups[0]!,
      { ...sharedGroups[1]!, modelLabels: undefined },
    ],
    selectedConnectionId: "direct",
    selectedModel: "same/ultra",
    modelLabels: { "same/ultra": "Other connection's label" },
    onSelectModel,
    capabilities: caps,
    capabilitiesByKey: new Map([["host::same/ultra", caps]]),
  });
  openPicker();
  expect(
    within(list()).getByRole("option", { name: "Aster Ultra" })
  ).toHaveTextContent("131K (fallback)");
  const host = within(list()).getByRole("option", { name: "same/ultra" });
  expect(host).toHaveTextContent("Unknown");
  expect(host).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(host);
  expect(onSelectModel).not.toHaveBeenCalled();
});

describe("search edits and catalog refresh use distinct focus rules", () => {
  const currentSelection = {
    selectedConnectionId: "direct",
    selectedModel: "same/ultra",
    connectionGroups: sharedGroups,
  };

  function activeOption() {
    const id = search().getAttribute("aria-activedescendant");
    return id ? document.getElementById(id) : null;
  }

  it("commits the surviving highlighted connection after typing a shared ID", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({ ...currentSelection, onSelectConnectionModel });
    openPicker();
    fireEvent.keyDown(search(), { key: "End" });
    expect(activeOption()).toHaveAttribute("data-connection-id", "host");

    fireEvent.change(search(), { target: { value: "s" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(2);
    expect(activeOption()).toHaveAttribute("data-connection-id", "host");
    expect(activeOption()).toHaveAttribute("aria-selected", "false");
    expect(onSelectConnectionModel).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  it("moves to the remaining selectable result after a deliberate filter, without committing", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({ ...currentSelection, onSelectConnectionModel });
    openPicker();
    fireEvent.keyDown(search(), { key: "End" });
    fireEvent.change(search(), { target: { value: "Direct" } });
    expect(activeOption()).toHaveAttribute("data-connection-id", "direct");
    expect(onSelectConnectionModel).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["direct", "same/ultra"],
    ]);
  });

  it("does not retarget a removed opening row to another connection after refresh", () => {
    const onSelectConnectionModel = vi.fn();
    const display = {
      ...currentSelection,
      models: [],
      onSelectModel: vi.fn(),
      onOpenSettings: vi.fn(),
      onSelectConnectionModel,
    };
    const { rerender } = renderPicker(display);
    openPicker();
    expect(activeOption()).toHaveAttribute("data-connection-id", "direct");
    rerender(
      <LocaleProvider>
        <ModelPicker {...display} connectionGroups={[sharedGroups[1]!]} />
      </LocaleProvider>
    );
    expect(screen.getByRole("status")).toHaveTextContent("same/ultra");
    expect(activeOption()).toBeNull();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(activeOption()).toHaveAttribute("data-connection-id", "host");
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  function removeHighlightedRoute() {
    const onSelectConnectionModel = vi.fn();
    const third = {
      connectionId: "third",
      connectionName: "Third",
      models: ["same/ultra"],
    };
    const display = {
      selectedConnectionId: "third",
      selectedModel: "same/ultra",
      connectionGroups: [...sharedGroups, third],
      models: [],
      onSelectModel: vi.fn(),
      onOpenSettings: vi.fn(),
      onSelectConnectionModel,
    };
    const { rerender } = renderPicker(display);
    openPicker();
    fireEvent.keyDown(search(), { key: "Home" });
    const point = { clientX: 88, clientY: 120 };
    fireEvent.mouseMove(activeOption()!, point);
    expect(activeOption()).toHaveAttribute("data-connection-id", "direct");
    rerender(
      <LocaleProvider>
        <ModelPicker
          {...display}
          connectionGroups={[sharedGroups[1]!, third]}
        />
      </LocaleProvider>
    );
    expect(activeOption()).toBeNull();
    return { onSelectConnectionModel, point };
  }

  it("ignores catalog-induced pointer entry, but reacts to genuine movement", () => {
    const { onSelectConnectionModel, point } = removeHighlightedRoute();
    const replacement = within(list()).getAllByRole("option")[0]!;
    fireEvent.mouseEnter(replacement, point);
    fireEvent.mouseMove(replacement, point);
    expect(activeOption()).toBeNull();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel).not.toHaveBeenCalled();

    fireEvent.mouseMove(replacement, { ...point, clientY: point.clientY + 2 });
    expect(activeOption()).toHaveAttribute("data-connection-id", "host");
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  it("keeps a shared query disarmed after removal but honors a connection-specific edit", () => {
    const { onSelectConnectionModel } = removeHighlightedRoute();
    fireEvent.change(search(), { target: { value: "s" } });
    expect(within(list()).getAllByRole("option")).toHaveLength(2);
    expect(activeOption()).toBeNull();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel).not.toHaveBeenCalled();

    fireEvent.change(search(), { target: { value: "Hosted" } });
    expect(activeOption()).toHaveAttribute("data-connection-id", "host");
    expect(onSelectConnectionModel).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  it("still accepts an explicit click on a replacement without moving the pointer", () => {
    const { onSelectConnectionModel } = removeHighlightedRoute();
    fireEvent.click(within(list()).getAllByRole("option")[0]!);
    expect(onSelectConnectionModel.mock.calls).toEqual([
      ["host", "same/ultra"],
    ]);
  });

  it("offers a button to clear zero results, restores search focus, and doesn't commit", () => {
    const onSelectConnectionModel = vi.fn();
    renderPicker({ ...currentSelection, onSelectConnectionModel });
    openPicker();
    fireEvent.change(search(), { target: { value: "excluded" } });
    expect(activeOption()).toBeNull();
    const clear = screen.getByRole("button", { name: "Clear search" });
    clear.focus();
    expect(clear).toHaveFocus();
    fireEvent.click(clear);
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("");
    expect(activeOption()).toHaveAttribute("data-connection-id", "direct");
    expect(onSelectConnectionModel).not.toHaveBeenCalled();
  });
});

it("does not move the active descendant to a disabled route after a filter edit", () => {
  const onSelectModel = vi.fn();
  renderPicker({
    connectionGroups: sharedGroups,
    selectedModel: "same/ultra",
    selectedConnectionId: "direct",
    onSelectModel,
  });
  openPicker();

  fireEvent.change(search(), { target: { value: "Hosted" } });
  expect(within(list()).getByRole("option")).toHaveAttribute(
    "aria-disabled",
    "true"
  );
  expect(search()).not.toHaveAttribute("aria-activedescendant");
  fireEvent.keyDown(search(), { key: "ArrowDown" });
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(onSelectModel).not.toHaveBeenCalled();
});
