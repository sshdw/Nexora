import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import type { AgentRunView } from "../lib/useAgentRun";
import RightOverviewPanel, {
  INSPECTOR_WIDTH_DEFAULT,
  type InspectorTab,
  type RightOverviewPanelProps,
} from "./RightOverviewPanel";
import { parseFileTarget } from "./inspector/FilesTab";
import {
  extractSubagentChangedFiles,
  resolveSubagentPrompt,
} from "./inspector/SubagentsTab";

const { mockInvoke, mockListen, xtermInstances } = vi.hoisted(() => {
  const mockInvoke = vi.fn();
  const mockListen = vi.fn(async () => () => {});
  const xtermInstances: Array<{
    cols: number;
    rows: number;
    options: Record<string, unknown>;
    loadAddon: ReturnType<typeof vi.fn>;
    open: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    onData: ReturnType<typeof vi.fn>;
    clearTextureAtlas: ReturnType<typeof vi.fn>;
  }> = [];
  return { mockInvoke, mockListen, xtermInstances };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mockListen }));

vi.mock("@xterm/xterm", () => {
  class MockTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown>;
    loadAddon = vi.fn();
    open = vi.fn();
    write = vi.fn();
    clear = vi.fn();
    reset = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    clearTextureAtlas = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));

    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      xtermInstances.push(this);
    }
  }
  return { Terminal: MockTerminal };
});

vi.mock("@xterm/addon-fit", () => {
  class MockFitAddon {
    fit = vi.fn();
  }
  return { FitAddon: MockFitAddon };
});

function makeRunWithSubagents(): AgentRunView {
  return {
    run_id: 42,
    conversation_id: 1,
    status: "running",
    model: "gpt-5.2",
    started_at: 1_700_000_000,
    finished_at: null,
    error: null,
    steps_loaded: true,
    total_steps: 2,
    pending_approval: null,
    pending_question: null,
    steps: [
      {
        id: 101,
        step_id: 101,
        run_id: 42,
        seq: 1,
        kind: "tool_call",
        tool_name: "spawn_subagent",
        arguments: JSON.stringify({
          title: "Implement Inspector",
          task: "Build the 6-tab RightOverviewPanel and wire deep-links.",
        }),
        observation: '{"subagent_id":"sub-1","status":"running"}',
        observation_len: 43,
        observation_truncated: false,
        observation_full: null,
        observation_loading: false,
        observation_error: null,
        status: "ok",
        started_at: 1_700_000_002,
        duration_ms: 120,
      },
    ],
    subagents: [
      {
        subagent_id: "sub-1",
        title: "Implement Inspector",
        status: "running",
        model: "gemini-4-neon-high",
        effort: "high",
        access: "workspace_write",
        worktree_isolated: false,
        steps_taken: 3,
        max_turns: 12,
        started_at: 1_700_000_002,
        finished_at: null,
        result_summary: null,
        error: null,
        patch_applied: false,
        patch_conflict: false,
        steps: [
          {
            seq: 1,
            kind: "tool_call",
            tool_name: "read_file",
            target: "src/App.tsx",
            status: "ok",
            observation: "Read 1322 lines",
          },
          {
            seq: 2,
            kind: "tool_call",
            tool_name: "write_file",
            target: "src/components/RightOverviewPanel.tsx",
            status: "succeeded",
            observation: "Created RightOverviewPanel.tsx",
          },
        ],
      },
      {
        subagent_id: "sub-2",
        title: "Verify Tokens",
        status: "completed",
        model: "gpt-5.2-mini",
        effort: null,
        access: "read_only",
        worktree_isolated: false,
        steps_taken: 2,
        max_turns: 8,
        started_at: 1_700_000_000,
        finished_at: 1_700_000_010,
        result_summary: "All 5 surface steps verified.",
        error: null,
        patch_applied: false,
        patch_conflict: false,
        steps: [],
      },
    ],
  };
}

function setupDefaultMocks() {
  mockInvoke.mockImplementation(
    async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "git_info":
          return {
            branch: "task/stage13-ui-pr5-right-overview-panel",
            files: [
              { path: "src/App.tsx", status: "modified" },
              {
                path: "src/components/RightOverviewPanel.tsx",
                status: "untracked",
              },
            ],
            files_overflow: 0,
            commits: [],
            conflicts: [],
            merge_in_progress: false,
          };
        case "git_branches":
          return [
            {
              name: "task/stage13-ui-pr5-right-overview-panel",
              is_current: true,
            },
          ];
        case "git_stash_list":
          return [];
        case "list_workspace_file_tree":
          return {
            files: ["src/App.tsx", "src/index.css", "src/components/RightOverviewPanel.tsx"],
            truncated: false,
          };
        case "preview_prompt_context": {
          const selector = args?.selector as
            | { kind: "folder" | "file"; path: string }
            | undefined;
          return {
            reference: { selector, revision: "rev-file" },
            label: selector?.path ?? "",
            text: "line 1\nline 2\nline 3\nline 4\nline 5",
            omitted: false,
          };
        }
        case "terminal_pty_spawn":
          return {
            session_id: "pty-inspector-1",
            shell_name: "pwsh",
            cwd: "D:\\projects\\nx",
          };
        case "terminal_pty_kill":
          return true;
        case "list_tasks":
          return [
            {
              id: 7,
              title: "Run nightly verification",
              description: null,
              status: "running",
              conversation_id: 1,
              provider: "openai",
              model: "gpt-5.2",
              max_steps: 5,
              current_step: 2,
              total_steps: 5,
              report: null,
              run_id: null,
              created_at: Math.floor(Date.now() / 1000) - 42,
              updated_at: Math.floor(Date.now() / 1000),
            },
            {
              id: 8,
              title: "Audit dependencies",
              description: null,
              status: "completed",
              conversation_id: 1,
              provider: "openai",
              model: "gpt-5.2",
              max_steps: 3,
              current_step: 3,
              total_steps: 3,
              report: "Clean",
              run_id: null,
              created_at: 1_700_000_000,
              updated_at: 1_700_000_014,
            },
          ];
        case "list_task_steps":
          return [
            {
              id: 1,
              task_id: Number(args?.taskId ?? 7),
              seq: 1,
              title: "Run tests",
              status: "completed",
              result: null,
              run_id: null,
              started_at: 1_700_000_000,
              finished_at: 1_700_000_005,
            },
          ];
        case "stop_task_run":
          return true;
        case "conversation_context_stats":
          return {
            conversation_id: 1,
            has_token_data: true,
            total_tokens: 43_500,
            input_tokens: 30_000,
            output_tokens: 13_500,
            reasoning_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            message_count: 12,
            context_limit: 128_000,
            context_window: 128_000,
            usage_percent: 34,
            total_cost_micro_usd: 150_000,
            compaction_count: 0,
            last_compacted_at: null,
            category_breakdown: {
              system_skills_tokens: 4_200,
              messages_tokens: 28_100,
              attachments_tokens: 1_200,
              tool_output_tokens: 10_000,
            },
          };
        case "compact_conversation_context":
          return {
            status: "compacted",
            summarized_messages: 6,
            retained_messages: 4,
          };
        case "list_agent_runs":
          return [];
        case "get_setting":
          return null;
        default:
          return null;
      }
    }
  );
}

function renderPanel(overrides: Partial<RightOverviewPanelProps> = {}) {
  const props: RightOverviewPanelProps = {
    open: true,
    activeTab: "diff",
    onTabChange: vi.fn(),
    onClose: vi.fn(),
    overlay: false,
    width: INSPECTOR_WIDTH_DEFAULT,
    onWidthChange: vi.fn(),
    conversationId: 1,
    workspaceRoot: "/ws/one",
    runs: [makeRunWithSubagents()],
    selectedSubagent: null,
    onSelectSubagent: vi.fn(),
    onKillSubagent: vi.fn(),
    onLoadRunSteps: vi.fn(),
    targetFile: null,
    onOpenFile: vi.fn(),
    selectedProvider: "openai",
    selectedModel: "gpt-5.2",
    ...overrides,
  };
  const view = render(
    <LocaleProvider>
      <RightOverviewPanel {...props} />
    </LocaleProvider>
  );
  return { ...view, props };
}

describe("RightOverviewPanel (Stage 13 UI-PR 5)", () => {
  const realMatchMedia = window.matchMedia;
  const realScrollIntoView = Element.prototype.scrollIntoView;
  const realResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    localStorage.setItem(LOCALE_KEY, "en");
    mockInvoke.mockReset();
    mockListen.mockClear();
    xtermInstances.length = 0;
    setupDefaultMocks();
    Element.prototype.scrollIntoView = vi.fn();
    globalThis.ResizeObserver = class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    cleanup();
    window.matchMedia = realMatchMedia;
    Element.prototype.scrollIntoView = realScrollIntoView;
    globalThis.ResizeObserver = realResizeObserver;
  });

  it("renders nothing when closed", () => {
    const { container } = renderPanel({ open: false });
    expect(container.firstChild).toBeNull();
  });

  it("retains an inert exit shell, cancels stale teardown on reopen, and removes it after close", () => {
    vi.useFakeTimers();
    try {
      const view = renderPanel({ overlay: true, activeTab: "subagents" });
      const panel = screen.getByRole("complementary", { name: "Overview panel" });
      const setOpen = (open: boolean) =>
        view.rerender(
          <LocaleProvider>
            <RightOverviewPanel {...view.props} open={open} />
          </LocaleProvider>
        );
      setOpen(false);
      expect(panel).toHaveAttribute("data-state", "closed");
      expect(panel).toHaveAttribute("inert");
      act(() => vi.advanceTimersByTime(55));
      setOpen(true);
      act(() => vi.advanceTimersByTime(200));
      expect(screen.getByRole("complementary", { name: "Overview panel" })).toBe(panel);
      expect(panel).not.toHaveAttribute("inert");
      setOpen(false);
      act(() => vi.advanceTimersByTime(141));
      expect(panel).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders 400px docked mode with resize handle vs <1180px overlay mode without resize handle", () => {
    const docked = renderPanel({ overlay: false, width: 400 });
    const asideDocked = screen.getByLabelText("Overview panel");
    expect(asideDocked).toHaveAttribute("data-mode", "docked");
    expect(asideDocked).toHaveClass("is-docked");
    expect(asideDocked).toHaveStyle({ width: "400px" });
    const separator = screen.getByRole("separator", {
      name: "Resize overview panel",
    });
    expect(separator).toHaveAttribute("aria-valuenow", "400");
    fireEvent.keyDown(separator, { key: "ArrowLeft" });
    expect(docked.props.onWidthChange).toHaveBeenCalledWith(416);

    docked.unmount();

    const overlay = renderPanel({ overlay: true, width: 400 });
    const asideOverlay = screen.getByLabelText("Overview panel");
    expect(asideOverlay).toHaveAttribute("data-mode", "overlay");
    expect(asideOverlay).toHaveClass("is-overlay");
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(overlay.props.onClose).toHaveBeenCalledTimes(1);
  });

  it("exposes all 6 tabs with 0ms switching and keyboard roving navigation", () => {
    const onTabChange = vi.fn();
    renderPanel({ activeTab: "diff", onTabChange });
    const expectedLabels = [
      "Review / Diff",
      "Files",
      "Terminal",
      "Subagents",
      "Background Tasks",
      "Context",
    ];
    const tablist = screen.getByRole("tablist", {
      name: "Overview panel tabs",
    });
    const tabs = within(tablist).getAllByRole("tab");
    expect(tabs.map((el) => el.getAttribute("aria-label"))).toEqual(
      expectedLabels
    );
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    expect(onTabChange).toHaveBeenCalledWith("files");

    fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
    expect(onTabChange).toHaveBeenCalledWith("files");
    fireEvent.keyDown(tabs[0]!, { key: "End" });
    expect(onTabChange).toHaveBeenCalledWith("context");
  });

  it("renders Review / Diff tab via embedded VersionControlPanel with single-row subheader and no boilerplate", async () => {
    renderPanel({ activeTab: "diff" });
    expect(
      await screen.findByText("src/components/RightOverviewPanel.tsx")
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Back to conversations" })
    ).toBeNull();
    expect(
      screen.queryByText(/Git status for the open workspace/i)
    ).toBeNull();
    expect(screen.getByRole("tab", { name: "Working tree" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Timeline" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
  });

  it("renders calm PanelEmptyState when workspace is not a git repo, reserving alert for real errors", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "git_info") {
        throw {
          kind: "version_control",
          message: "the workspace is not inside a git repository",
        };
      }
      return [];
    });

    const view = renderPanel({ activeTab: "diff" });
    expect(await screen.findByText("Not a git repository")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    view.unmount();

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "git_info") {
        throw { kind: "version_control", message: "git binary failed" };
      }
      return [];
    });

    renderPanel({ activeTab: "diff" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "git binary failed"
    );
  });

  it("renders recognizable Gauge icon on Context tab and standardized PanelEmptyState across empty tabs", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_tasks") return [];
      if (cmd === "git_info") return null;
      return null;
    });

    const view = renderPanel({
      activeTab: "context",
      conversationId: null,
      runs: [],
    });
    const contextTab = screen.getByRole("tab", { name: "Context" });
    expect(contextTab.querySelector('svg[data-state="na"]')).toBeNull();
    expect(contextTab.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("No active conversation")).toBeInTheDocument();

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel
          {...view.props}
          activeTab="subagents"
          runs={[]}
        />
      </LocaleProvider>
    );
    expect(screen.getByText("No subagents yet")).toBeInTheDocument();

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel
          {...view.props}
          activeTab="tasks"
          runs={[]}
        />
      </LocaleProvider>
    );
    expect(await screen.findByText("No background tasks")).toBeInTheDocument();

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel
          {...view.props}
          activeTab="files"
          conversationId={null}
          workspaceRoot={null}
          runs={[]}
        />
      </LocaleProvider>
    );
    expect(await screen.findByText("No files discovered")).toBeInTheDocument();
    expect(screen.getByText("No active conversation")).toBeInTheDocument();
  });

  it("renders Files tab with tree listing and deep-links to line anchors from onOpenFile", async () => {
    renderPanel({
      activeTab: "files",
      targetFile: { path: "src/App.tsx#L2-L3", token: 1, workspaceRoot: "/ws/one" },
    });

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("preview_prompt_context", {
        workspaceRoot: "/ws/one",
        conversationId: 1,
        selector: { kind: "file", path: "src/App.tsx" },
      })
    );
    expect(await screen.findByText("L2–L3")).toBeInTheDocument();
    expect(await screen.findByText("line 2")).toBeInTheDocument();
    const breadcrumb = screen.getByRole("navigation", { name: "File path" });
    fireEvent.click(within(breadcrumb).getByRole("button", { name: "src" }));
    expect(within(screen.getByRole("region", { name: "Workspace files" })).getByRole("button", { name: "src" }))
      .toHaveFocus();
    expect(within(breadcrumb).getByText("App.tsx").closest("li")).toHaveAttribute("aria-current", "page");
    expect(screen.getByText("Lines: 5")).toBeInTheDocument();
    const highlighted = document.querySelectorAll(
      ".nex-files-code-line.is-highlighted"
    );
    expect(highlighted).toHaveLength(2);

    fireEvent.click(await screen.findByRole("button", { name: "index.css" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("preview_prompt_context", {
        workspaceRoot: "/ws/one",
        conversationId: 1,
        selector: { kind: "file", path: "src/index.css" },
      })
    );
    expect(screen.queryByText("L2–L3")).not.toBeInTheDocument();
  });

  it("renders the Subagents rail and reader together with delegated prompt, steps, changed files, and Stop action", () => {
    const onSelectSubagent = vi.fn();
    const onKillSubagent = vi.fn();

    const master = renderPanel({
      activeTab: "subagents",
      selectedSubagent: null,
      onSelectSubagent,
      onKillSubagent,
    });
    expect(screen.getByText("Active (1)")).toBeInTheDocument();
    expect(screen.getByText("Completed (1)")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Implement Inspector/i })
    );
    expect(onSelectSubagent).toHaveBeenCalledWith({
      runId: 42,
      subagentId: "sub-1",
    });
    master.unmount();

    renderPanel({
      activeTab: "subagents",
      selectedSubagent: { runId: 42, subagentId: "sub-1" },
      onSelectSubagent,
      onKillSubagent,
    });
    expect(
      screen.getByText(
        "Build the 6-tab RightOverviewPanel and wire deep-links."
      )
    ).toBeInTheDocument();
    expect(screen.getByText("Steps (2)")).toBeInTheDocument();
    expect(screen.getByText("Changed files (1)")).toBeInTheDocument();

    expect(
      screen.getByRole("heading", { name: "Changed files (1)" }).closest("section")
    ).toHaveTextContent("src/components/RightOverviewPanel.tsx");

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onKillSubagent).toHaveBeenCalledWith(42, "sub-1");

    expect(screen.getByRole("button", { name: /Implement Inspector/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: /Verify Tokens/ })).toBeInTheDocument();
    expect(screen.getAllByRole("region", { name: "Tool output" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Back" })).not.toBeInTheDocument();
  });

  it("renders Background Tasks tab with active/recent groups, elapsed time, and Stop action", async () => {
    renderPanel({ activeTab: "tasks" });
    expect(
      await screen.findByText("Run nightly verification")
    ).toBeInTheDocument();
    expect(screen.getByText("Audit dependencies")).toBeInTheDocument();
    expect(screen.getByText("Active (1)")).toBeInTheDocument();
    expect(screen.getByText("Recent (1)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("stop_task_run", { taskId: 7 })
    );
  });

  it("renders Context tab with breakdown, budget slider, and Compact now action", async () => {
    renderPanel({ activeTab: "context" });
    expect(await screen.findByText("44K / 128K used")).toBeInTheDocument();
    expect(screen.getAllByText("34%").length).toBeGreaterThan(0);
    expect(screen.getByText("System/Skills")).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Context budget" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        "compact_conversation_context",
        expect.objectContaining({ conversationId: 1 })
      )
    );
  });

  it("mounts Terminal tab with reduced-motion cursorBlink=false and customGlyphs=true and preserves PTY across tab switches", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const view = renderPanel({ activeTab: "terminal" });
    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("terminal_pty_spawn", {
        cols: 80,
        rows: 24,
      })
    );
    expect(xtermInstances).toHaveLength(1);
    expect(xtermInstances[0]!.options.cursorBlink).toBe(false);
    expect(xtermInstances[0]!.options.customGlyphs).toBe(true);

    // Switching to another tab hides Terminal without killing the PTY session.
    const nextTab: InspectorTab = "files";
    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel {...view.props} activeTab={nextTab} />
      </LocaleProvider>
    );
    await act(async () => {});
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "terminal_pty_kill",
      expect.anything()
    );
    expect(
      document.getElementById("nex-inspector-panel-terminal")
    ).toHaveAttribute("hidden");
  });

  it("parses file anchors, subagent prompts, and changed files cleanly", () => {
    expect(parseFileTarget("./src/App.tsx#L42-L50")).toEqual({
      path: "src/App.tsx",
      lineStart: 42,
      lineEnd: 50,
    });
    expect(parseFileTarget("src\\index.css:12:4")).toEqual({
      path: "src/index.css",
      lineStart: 12,
      lineEnd: 12,
    });
    const run = makeRunWithSubagents();
    const sub = run.subagents![0]!;
    expect(resolveSubagentPrompt(run, sub)).toBe(
      "Build the 6-tab RightOverviewPanel and wire deep-links."
    );
    expect(extractSubagentChangedFiles(sub)).toEqual([
      "src/components/RightOverviewPanel.tsx",
    ]);
  });

  it("lists only successful file mutations and names an unrecognized tool without a target", () => {
    const run = makeRunWithSubagents();
    const child = run.subagents![0]!;
    const steps = [
      ...child.steps,
      ...[
        ["edit_file", "succeeded", "src/changed.ts"],
        ["write_file", "denied", "src/denied.ts"],
        ["edit_file", "failed", "src/failed.ts"],
        ["write_file", "cancelled", "src/cancelled.ts"],
        ["write_file", "succeeded", "/old/workspace/legacy.ts"],
        ["custom_checker", "failed", null],
      ].map(([tool_name, status, target], i) => ({
        seq: i + child.steps.length + 1,
        kind: "tool_call",
        tool_name,
        status,
        target,
        observation: null,
      })),
    ];
    renderPanel({
      activeTab: "subagents",
      runs: [{ ...run, subagents: [{ ...child, steps }] }],
      selectedSubagent: { runId: run.run_id, subagentId: child.subagent_id },
    });

    const unknownCall = screen.getByText("custom_checker").closest("li")!;
    expect(within(unknownCall).getByText("Called")).toBeInTheDocument();
    expect(within(unknownCall).getByText("failed")).toBeInTheDocument();
    const files = within(
      screen.getByRole("heading", { name: "Changed files (2)" }).closest("section")!
    );
    expect(files.getByText("src/changed.ts")).toBeInTheDocument();
    expect(
      files.queryByText(/(denied|failed|cancelled|legacy)\.ts/)
    ).not.toBeInTheDocument();
  });

  it.each([
    { worktree_isolated: false, turn_generation: 1 },
    { worktree_isolated: true, turn_generation: 1 },
    { worktree_isolated: false, turn_generation: 2 },
  ])("does not preview a recorded change without trusted original root provenance (%j)", (scope) => {
    const run = makeRunWithSubagents();
    const child = { ...run.subagents![0]!, ...scope };
    const onOpenFile = vi.fn();
    renderPanel({
      activeTab: "subagents",
      runs: [{ ...run, subagents: [child] }],
      selectedSubagent: { runId: run.run_id, subagentId: child.subagent_id },
      onOpenFile,
    });

    const files = screen.getByRole("heading", { name: "Changed files (1)" }).closest("section")!;
    const path = "src/components/RightOverviewPanel.tsx";
    fireEvent.click(within(files).getByText(path));
    expect(within(files).queryByRole("button")).not.toBeInTheDocument();
    expect(within(files).queryByRole("link")).not.toBeInTheDocument();
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("opens only a clean changed file certified for the current workspace", () => {
    const run = makeRunWithSubagents();
    const child = run.subagents![0]!;
    const onOpenFile = vi.fn();
    const clean = "src/components/RightOverviewPanel.tsx";
    const view = renderPanel({
      activeTab: "subagents",
      runs: [{ ...run, subagents: [{ ...child, steps: [
        { ...child.steps[1]!, changed_file_workspace: "/ws/one" },
        { ...child.steps[1]!, seq: 12, target: "src/elsewhere.ts", changed_file_workspace: "/ws/two" },
        { ...child.steps[1]!, seq: 13, target: "../escape.ts", changed_file_workspace: "/ws/one" },
        { ...child.steps[1]!, seq: 14, target: "src/example#L14", changed_file_workspace: "/ws/one" },
        { ...child.steps[1]!, seq: 15, target: " leading.md", changed_file_workspace: "/ws/one" },
      ] }] }],
      selectedSubagent: { runId: run.run_id, subagentId: child.subagent_id },
      onOpenFile,
    });
    const files = within(screen.getByRole("heading", { name: "Changed files (4)" }).closest("section")!);
    fireEvent.click(files.getByRole("button", { name: clean }));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(clean);
    expect(files.getByText("src/elsewhere.ts").closest("button")).toBeNull();
    expect(files.queryByText("../escape.ts")).toBeNull();
    expect(files.getByText("src/example#L14").closest("button")).toBeNull();
    expect(files.getByText("leading.md").closest("button")).toBeNull();

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel {...view.props} workspaceRoot="/ws/two" />
      </LocaleProvider>
    );
    expect(files.getByText(clean).closest("button")).toBeNull();
    expect(files.getByRole("button", { name: "src/elsewhere.ts" })).toBeInTheDocument();
  });

  it("uses only the exact child and its actual task field, without fetching a capped observation", () => {
    const run = makeRunWithSubagents();
    const child = run.subagents![0]!;
    const step = run.steps[0]!;
    const exact = { ...step,
      arguments: JSON.stringify({ task: "Actual task", prompt: "Ignored field" }),
      observation: JSON.stringify({ subagents: [{ subagent_id: "sub-1" }] }),
    };
    expect(resolveSubagentPrompt({ ...run, steps: [exact] }, child)).toBe("Actual task");
    expect(resolveSubagentPrompt({ ...run, steps: [{ ...exact, arguments: '{"prompt":"not a task"}' }] }, child)).toBeNull();
    const clipped = { ...step,
      arguments: JSON.stringify({ task: "Do not guess", title: child.title, wait: true }),
      observation: '{"subagents":[{"result":"capped',
      observation_truncated: true,
      observation_full: '{"subagent_id":"sub-1"}',
    };
    const unrelated = { ...step, observation: '{"subagent_id":"sub-10"}' };
    renderPanel({
      activeTab: "subagents", runs: [{ ...run, steps: [unrelated, clipped] }],
      selectedSubagent: { runId: run.run_id, subagentId: child.subagent_id },
    });
    expect(screen.getByText(/delegated prompt is unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText("Do not guess")).not.toBeInTheDocument();
    expect(mockInvoke.mock.calls.some(([command]) => command === "get_agent_step_observation")).toBe(false);
  });

  it("renders prior-generation Markdown under the previous result heading after a stop", () => {
    const onOpenFile = vi.fn();
    const fixture = makeRunWithSubagents();
    const child = {
      ...fixture.subagents![1]!, status: "cancelled", turn_generation: 2, result_summary_generation: 1,
      result_summary: "**Completed review** See `src/App.tsx`.", error_code: "cancelled" as const,
    };
    renderPanel({ activeTab: "subagents", runs: [{ ...fixture, status: "completed", subagents: [child] }],
      selectedSubagent: { runId: 42, subagentId: child.subagent_id }, onOpenFile });
    expect(screen.getByText("Last completed result")).toBeInTheDocument();
    expect(screen.getByText("Worked for 10s")).toBeInTheDocument();
    expect(screen.getByText("Completed review").tagName).toBe("STRONG");
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /src\/App\.tsx/ }));
    expect(onOpenFile).toHaveBeenCalledWith("src/App.tsx");
  });

  it.each([true, false])(
    "visibly distinguishes siblings and preserves rail focus only if still owned (%s)",
    (keepFocus) => {
    const run = makeRunWithSubagents();
    const first = run.subagents![0]!;
    const second = { ...run.subagents![1]!, title: first.title, status: "running", finished_at: null };
    const view = renderPanel({ activeTab: "subagents", runs: [{ ...run, subagents: [first, second] }],
      selectedSubagent: { runId: 42, subagentId: first.subagent_id } });
    const firstButton = screen.getByRole("button", { name: /42:sub-1/ });
    expect(screen.getByText("42:sub-1")).toBeVisible();
    expect(screen.getByText("42:sub-2")).toBeVisible();
    expect(firstButton.compareDocumentPosition(screen.getByRole("button", { name: "Stop" })))
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    act(() => firstButton.focus());
    expect(firstButton).toHaveFocus();
    if (!keepFocus) {
      const readerTitle = screen.getByRole("heading", { name: first.title });
      fireEvent.pointerDown(readerTitle);
      // jsdom doesn't perform the browser's default focus change.
      act(() => firstButton.blur());
      fireEvent.click(readerTitle);
      expect(document.body).toHaveFocus();
    }
    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel {...view.props} runs={[{
          ...run, subagents: [{ ...first, status: "finished_unknown" }, second],
        }]} />
      </LocaleProvider>
    );
    const regrouped = screen.getByRole("button", { name: /Finished, outcome unavailable.*42:sub-1/ });
    expect(regrouped).toBe(firstButton);
    expect(keepFocus ? regrouped : document.body).toHaveFocus();
    expect(screen.getByText("Finished, outcome unavailable")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("isolates ContextTab stats and in-flight compaction across conversation switches", async () => {
    let resolveCompactA: ((value: unknown) => void) | null = null;
    mockInvoke.mockImplementation(
      async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd === "conversation_context_stats") {
          const cid = Number(args?.conversationId);
          return {
            conversation_id: cid,
            has_token_data: true,
            total_tokens: cid === 1 ? 43_500 : 12_000,
            input_tokens: cid === 1 ? 30_000 : 8_000,
            output_tokens: cid === 1 ? 13_500 : 4_000,
            reasoning_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            message_count: 6,
            context_limit: 128_000,
            context_window: 128_000,
            usage_percent: cid === 1 ? 34 : 9,
            total_cost_micro_usd: 50_000,
            compaction_count: 0,
            last_compacted_at: null,
            category_breakdown: {
              system_skills_tokens: 2_000,
              messages_tokens: 8_000,
              attachments_tokens: 0,
              tool_output_tokens: 2_000,
            },
          };
        }
        if (cmd === "compact_conversation_context") {
          return new Promise((resolve) => {
            resolveCompactA = resolve;
          });
        }
        if (cmd === "get_setting") return null;
        return null;
      }
    );

    const view = renderPanel({ activeTab: "context", conversationId: 1 });
    expect(await screen.findByText("44K / 128K used")).toBeInTheDocument();
    expect(screen.getAllByText("34%").length).toBeGreaterThan(0);

    // Start compaction on conversation 1, then switch to conversation 2 before it settles.
    fireEvent.click(screen.getByRole("button", { name: "Compact now" }));
    expect(screen.getByRole("button", { name: "Compacting…" })).toBeDisabled();

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel {...view.props} activeTab="context" conversationId={2} />
      </LocaleProvider>
    );

    expect(await screen.findByText("12K / 128K used")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compact now" })).toBeEnabled();

    // Settling conversation 1's compaction must NOT leak feedback or stats into conversation 2.
    await act(async () => {
      resolveCompactA?.({
        status: "compacted",
        summarized_messages: 5,
        retained_messages: 2,
      });
    });
    expect(screen.getByText("12K / 128K used")).toBeInTheDocument();
    expect(screen.queryByText(/Summarized 5/i)).toBeNull();
    expect(screen.queryByText("44K / 128K used")).toBeNull();
  });

  it("does not re-fire SubagentsTab onLoadRunSteps across parent rerenders while steps_loaded is false", () => {
    const unloadedRun: AgentRunView = {
      ...makeRunWithSubagents(),
      steps_loaded: false,
      steps: [],
    };
    const loadStepsA = vi.fn();
    const loadStepsB = vi.fn();

    const view = renderPanel({
      activeTab: "subagents",
      runs: [unloadedRun],
      selectedSubagent: { runId: 42, subagentId: "sub-1" },
      onLoadRunSteps: loadStepsA,
    });
    expect(loadStepsA).toHaveBeenCalledTimes(1);
    expect(loadStepsA).toHaveBeenCalledWith(42);

    // Parent rerenders with a new callback reference while steps are still unloaded.
    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel
          {...view.props}
          activeTab="subagents"
          runs={[unloadedRun]}
          selectedSubagent={{ runId: 42, subagentId: "sub-1" }}
          onLoadRunSteps={loadStepsB}
        />
      </LocaleProvider>
    );
    expect(loadStepsA).toHaveBeenCalledTimes(1);
    expect(loadStepsB).not.toHaveBeenCalled();
  });

  it("clears old Files state on workspace switch and ignores late list and preview results", async () => {
    let finishOldList!: (value: { files: string[]; truncated: boolean }) => void;
    let finishOldPreview!: (value: { text: string }) => void;
    const oldList = new Promise<{ files: string[]; truncated: boolean }>((resolve) => {
      finishOldList = resolve;
    });
    const oldPreview = new Promise<{ text: string }>((resolve) => {
      finishOldPreview = resolve;
    });
    let firstListing = true;
    mockInvoke.mockImplementation(async (command, args) => {
      if (command === "list_workspace_file_tree") {
        if (args.workspaceRoot === "/ws/two") {
          return { files: ["new.txt"], truncated: true };
        }
        if (firstListing) {
          firstListing = false;
          return { files: ["old.txt"], truncated: false };
        }
        return oldList;
      }
      if (command === "preview_prompt_context") return oldPreview;
      return null;
    });

    const view = renderPanel({
      activeTab: "files",
      targetFile: { path: "old.txt#L2", token: 2, workspaceRoot: "/ws/one" },
    });
    expect(await screen.findByRole("button", { name: "old.txt" })).toBeInTheDocument();
    expect(screen.getByText("L2")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter or open workspace file" }), {
      target: { value: "old" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel {...view.props} workspaceRoot="/ws/two" />
      </LocaleProvider>
    );
    expect(await screen.findByRole("button", { name: "new.txt" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Filter or open workspace file" })).toHaveValue("");
    expect(screen.queryByText("L2")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "old.txt" })).not.toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Only part of the workspace");
    expect(mockInvoke.mock.calls.filter(([command]) => command === "preview_prompt_context")).toHaveLength(1);
    expect(mockInvoke).toHaveBeenCalledWith("list_workspace_file_tree", { workspaceRoot: "/ws/two" });

    await act(async () => {
      finishOldList({ files: ["late.txt"], truncated: false });
      finishOldPreview({ text: "old file content" });
    });
    expect(screen.queryByRole("button", { name: "late.txt" })).not.toBeInTheDocument();
    expect(screen.queryByText("old file content")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "new.txt" })).toBeInTheDocument();
  });

  it("distinguishes ignored-only results and highlights preview syntax without changing text", async () => {
    mockInvoke.mockImplementation(async (cmd) => {
      if (cmd === "list_workspace_file_tree") return { files: [], truncated: false, all_ignored: true };
      if (cmd === "preview_prompt_context") return { text: 'const x = "a // b"; // quiet', omitted: false };
      return null;
    });
    renderPanel({
      activeTab: "files",
      targetFile: { path: "src/App.tsx#L1", token: 1, workspaceRoot: "/ws/one" },
    });
    expect(await screen.findByText("Everything here is ignored by .gitignore.")).toBeInTheDocument();
    expect(screen.getByText("const")).toHaveClass("nex-files-syntax-keyword");
    expect(screen.getByText('"a // b"')).toHaveClass("nex-files-syntax-string");
    expect(screen.getByText("// quiet")).toHaveClass("nex-files-syntax-comment");
    expect(document.querySelector(".nex-files-line-text")?.textContent).toBe('const x = "a // b"; // quiet');
  });

  it("shows an ignored/filtered empty state and opens matching nested branches on search", async () => {
    renderPanel({ activeTab: "files" });
    await screen.findByRole("button", { name: "src" });
    const filter = screen.getByRole("textbox", { name: "Filter or open workspace file" });
    fireEvent.change(filter, { target: { value: "no-result" } });
    expect(screen.getByText("No files match that filter.")).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: "RightOverviewPanel.tsx" } });
    expect(screen.getByRole("button", { name: "components" })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "RightOverviewPanel.tsx" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "App.tsx" })).toBeNull();
  });

  it("shows calm PanelEmptyState in FilesTab when clicking a file on null conversation and auto-loads once active", async () => {
    const view = renderPanel({
      activeTab: "files",
      conversationId: null,
    });

    const folder = await screen.findByRole("button", { name: "src" });
    expect(folder).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "components" })).toBeNull();
    fireEvent.click(folder);
    const nested = screen.getByRole("button", { name: "components" });
    fireEvent.click(nested);
    expect(nested).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(folder);
    expect(screen.queryByRole("button", { name: "RightOverviewPanel.tsx" })).toBeNull();
    fireEvent.click(folder);

    const fileBtn = await screen.findByRole("button", {
      name: "RightOverviewPanel.tsx",
    });
    fireEvent.click(fileBtn);

    // Must show calm PanelEmptyState, never a red role="alert" error banner.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("No active conversation")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "File path" }))
      .toHaveAttribute("title", "src/components/RightOverviewPanel.tsx");

    // Once conversationId becomes non-null, the already-selected file auto-loads.
    view.rerender(
      <LocaleProvider>
        <RightOverviewPanel
          {...view.props}
          activeTab="files"
          conversationId={5}
        />
      </LocaleProvider>
    );

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("preview_prompt_context", {
        workspaceRoot: "/ws/one",
        conversationId: 5,
        selector: { kind: "file", path: "src/components/RightOverviewPanel.tsx" },
      })
    );
    expect(await screen.findByText("line 1")).toBeInTheDocument();
  });
});
