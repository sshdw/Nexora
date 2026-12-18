//! The pane's opening mode (R4-02) — which composer the user meets.
//!
//! The composer itself is covered in Composer.test.tsx with the mode handed
//! to it. What was never pinned anywhere is the half ConversationView owns:
//! the pane's INITIAL value. It opened in Chat, so the Agent-first composer
//! render was reachable only after a click, and R4-02 was never true in the
//! running app even though every composer test passed. These two tests pin
//! the seam between the two components, plus the pill group's title copy —
//! a title that still called Agent "opt-in" while Agent is the default is
//! the same defect in words.
//!
//! jsdom computes no cascade: what is asserted is presence/absence and ARIA
//! state, which is what decides the mode the user is in.

import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { listen } from "@tauri-apps/api/event";

import { tr } from "../lib/strings";
import type { Attachment, CommandError, Message, WorkQueueItem } from "../lib/tauri";
import type { ConversationStore } from "../lib/useConversation";
import type { AgentRunView } from "../lib/useAgentRun";
import { useWorkQueue } from "../lib/useWorkQueue";
import type { AutonomyStore } from "../lib/useAutonomy";
import type { ComposerPromptDraftStore } from "../lib/useComposerContext";
import type { WorkspaceStore } from "../lib/useWorkspace";
import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import RunStopScopeProvider from "./RunStopScopeProvider";
import ConversationView from "./ConversationView";

const {
  agentSetModeMock,
  cancelAgentRunMock,
  startAgentRunMock,
  decideRunPlanMock,
  continueAgentRunMock,
  extendAgentRunMock,
  reloadAgentMock,
  applyPlanDecisionMock,
  sendChatMock,
  listPromptSkillsMock,
  compactConversationContextMock,
} = vi.hoisted(() => ({
  agentSetModeMock: vi.fn(async () => {}),
  cancelAgentRunMock: vi.fn(async () => {}),
  startAgentRunMock: vi.fn(async () => ({ run_id: 99 })),
  decideRunPlanMock: vi.fn(async () => ({
    plan: {
      id: 1,
      run_id: 42,
      conversation_id: 1,
      plan_content: "1. Plan step",
      decision_status: "accepted" as const,
      decision_reply: null,
      implemented_run_id: 100,
      created_at: 1000,
      decided_at: 1005,
    },
    launched_run_id: 100,
  })),
  continueAgentRunMock: vi.fn(async () => ({ run_id: 101 })),
  extendAgentRunMock: vi.fn(async () => {}),
  reloadAgentMock: vi.fn(async () => {}),
  applyPlanDecisionMock: vi.fn(),
  sendChatMock: vi.fn<ConversationStore["send"]>(async () => null),
  listPromptSkillsMock: vi.fn<
    (_id: number, query?: string) => Promise<import("../lib/tauri").PromptSkill[]>
  >(async () => []),
  compactConversationContextMock: vi.fn(async () => ({
    status: "compacted" as const,
    conversation_id: 1,
    run_id: null,
    event_id: 77,
    reason: "manual" as const,
    goal: "Alpha",
    active_plan: "none",
    key_decisions: "none",
    touched_files: [],
    summary: "Summary",
    before_tokens: 10_000,
    after_tokens: 2_000,
    summarized_messages: 3,
    retained_messages: 1,
    created_at: 1001,
  })),
}));

vi.mock("@tauri-apps/api/event", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: vi.fn(async (name: string) => {
    if (name === "work-queue-updated") throw new Error("queue events not configured in this fixture");
    return () => {};
  }),
}));

vi.mock("../lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/tauri")>()),
  agentSetMode: agentSetModeMock,
  cancelAgentRun: cancelAgentRunMock,
  startAgentRun: startAgentRunMock,
  decideRunPlan: decideRunPlanMock,
  continueAgentRun: continueAgentRunMock,
  extendAgentRun: extendAgentRunMock,
  listPromptSkills: listPromptSkillsMock,
  compactConversationContext: compactConversationContextMock,
}));

// The pane owns three hooks that all reach the backend. They are replaced
// wholesale: this file is about the mode the pane STARTS in, not about
// history, attachments or runs, and an empty conversation is the state the
// app opens on. `conversationMessages` lets the message-body describe block
// (ADD-01) seed exactly the rows it pins without touching the others.
let conversationMessages: Message[] = [];
let draftAttachments: Attachment[] = [];
const reloadConversationMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../lib/useConversation", () => ({
  useConversation: () => {
    const [error, setError] = useState<CommandError | null>(null);
    const [sending, setSending] = useState(false);
    return {
      messages: conversationMessages,
      loading: false,
      error,
      sending,
      reload: reloadConversationMock,
      send: async (...args: Parameters<ConversationStore["send"]>) => {
        setError(null);
        setSending(true);
        const failure = await sendChatMock(...args);
        setError(failure);
        setSending(false);
        return failure;
      },
    };
  },
}));

vi.mock("../lib/useAttachments", () => ({
  useAttachments: () => ({
    attachments: draftAttachments,
    error: null,
    busy: false,
    pickAndAttach: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
  }),
}));

let agentRuns: AgentRunView[] = [];
vi.mock("../lib/useAgentRun", () => ({
  useAgentRun: () => ({
    runs: agentRuns,
    loading: false,
    error: null,
    reload: reloadAgentMock,
    // AC-102/ADD-08 lazy-steps seam added to the store.
    loadRunSteps: vi.fn(async () => {}),
    expandStep: vi.fn(),
    collapseStep: vi.fn(),
    applyPlanDecision: applyPlanDecisionMock,
  }),
}));

function autonomyStub(overrides: Partial<AutonomyStore> = {}): AutonomyStore {
  return {
    access: {
      profile: "standard",
      loading: false,
      saving: false,
      error: null,
      reload: vi.fn(async () => {}),
      setProfile: vi.fn(async () => null),
    },
    ...overrides,
  };
}

function workspaceStub(): WorkspaceStore {
  return {
    root: null,
    configured: false,
    recent: [],
    roots: [],
    loading: false,
    saving: false,
    error: null,
    reload: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    selectRecent: vi.fn(async () => null),
    addRootFolder: vi.fn(async () => null),
    addRoot: vi.fn(async () => null),
    removeRoot: vi.fn(async () => null),
  };
}

/** The pane wired the way App wires it, with a lifted test draft. */
function pane(
  draft = "",
  setDraft: (value: string) => void = () => {},
  conversationId = 1,
) {
  return (
    <LocaleProvider>
      <ConversationView
        key={conversationId}
        conversationId={conversationId}
        selectedProvider="gemini"
        selectedModel="gemini-3.6-flash"
        models={["gemini-3.6-flash"]}
        onSelectModel={() => {}}
        modelError={null}
        autonomy={autonomyStub()}
        onOpenSettings={() => {}}
        draft={draft}
        setDraft={setDraft}
        workspace={workspaceStub()}
      />
    </LocaleProvider>
  );
}

/** Switch the pane to Chat mode via the `/chat` slash command (Stage 13 #10
 *  removed the toolbar Chat|Agent pills while preserving `/chat`). */
function switchModeViaSlash(command: "/chat" | "/agent") {
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
  const listbox = screen.getByRole("listbox", {
    name: "Available slash commands",
  });
  fireEvent.click(
    within(listbox).getByRole("option", { name: new RegExp(command) })
  );
}

beforeEach(() => {
  vi.mocked(listen).mockReset();
  conversationMessages = [];
  draftAttachments = [];
  agentRuns = [];
  agentSetModeMock.mockClear();
  cancelAgentRunMock.mockReset().mockResolvedValue(undefined);
  startAgentRunMock.mockClear();
  decideRunPlanMock.mockClear();
  continueAgentRunMock.mockClear();
  extendAgentRunMock.mockClear();
  reloadAgentMock.mockClear();
  applyPlanDecisionMock.mockClear();
  sendChatMock.mockReset();
  sendChatMock.mockResolvedValue(null);
  listPromptSkillsMock.mockReset();
  listPromptSkillsMock.mockResolvedValue([]);
  compactConversationContextMock.mockClear();
  window.localStorage.setItem(LOCALE_KEY, "en");
});

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(LOCALE_KEY);
  vi.restoreAllMocks();
});

describe("pane default mode (R4-02 / Stage 13 #10)", () => {
  it("opens the pane in Agent mode without Chat|Agent toolbar pills, with Attach files in + menu", () => {
    render(pane());

    expect(
      screen.queryByRole("radiogroup", { name: "Agent mode" })
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Plan mode" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Access profile" })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      screen.getByRole("menuitem", { name: "Attach files" })
    ).toBeEnabled();
    expect(
      screen.getByRole("menuitemcheckbox", { name: /Plan mode/ })
    ).toBeEnabled();
  });

  it("keeps Chat reachable via /chat and holds the choice for the session", () => {
    const { rerender } = render(pane());

    switchModeViaSlash("/chat");
    expect(screen.queryByRole("button", { name: "Plan mode" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Access profile" })).toBeNull();

    // The mode is pane state, not a per-render constant: a re-render of the
    // same pane (here via the lifted draft) does not send the user back to
    // Agent, and nothing is persisted to the database.
    rerender(pane("half-typed"));
    expect(screen.queryByRole("button", { name: "Plan mode" })).toBeNull();
  });

  it("opens on a real, typeable field with Send unarmed until there is a draft", () => {
    // What visual QA saw on a fresh conversation: a composer card with no
    // visible input, and a Send that read as armed. The field is the
    // composer's own (pinned in Composer.test.tsx); what the PANE owns is
    // the arming — `canSend` requires a non-empty trimmed draft, so an
    // empty conversation cannot send and Send is disabled. A draft arms it.
    const { rerender } = render(pane(""));

    const field = screen.getByLabelText("Message");
    expect(field).toHaveAttribute("role", "textbox");
    expect(field).toHaveAttribute("data-composer-input", "true");
    expect(field).toHaveAttribute("contenteditable", "true");
    expect(field).toHaveAttribute(
      "placeholder",
      "Ask anything, or describe a task"
    );

    const send = screen.getByRole("button", { name: /Send/ });
    expect(send).toBeDisabled();

    rerender(pane("half-typed"));
    expect(screen.getByRole("button", { name: /Send/ })).toBeEnabled();

    // Whitespace is not a draft: the guard trims before it counts.
    rerender(pane("   "));
    expect(screen.getByRole("button", { name: /Send/ })).toBeDisabled();
  });
});

describe("mode pill title copy", () => {
  for (const locale of ["en", "ru"] as const) {
    it(`describes a Chat/Agent switch in ${locale}, without opt-in or attachments`, () => {
      const title = tr(locale, "conv.agentToggleTitle");
      const [chat, agent] =
        locale === "en" ? ["Chat", "Agent"] : ["Чат", "Агент"];

      expect(title.toLowerCase()).toContain(chat.toLowerCase());
      expect(title.toLowerCase()).toContain(agent.toLowerCase());
      expect(title).not.toMatch(/opt-in|опциональн/i);
      expect(title).not.toMatch(/attach|вложен/i);
    });
  }
});

describe("message bodies (ADD-01)", () => {
  it("parses ASSISTANT bodies as markdown and keeps USER bodies plain text", () => {
    // The seam the ADD-01 swap owns: only model-authored bodies are
    // markdown-interpreted (05-ADD §3.1) — user text is data, not formatting.
    // jsdom computes no cascade: what is pinned is element presence and
    // absence, which is what decides "interpreted" vs "escaped text".
    conversationMessages = [
      {
        id: 1,
        conversation_id: 1,
        role: "user",
        content: "**not bold** [x](https://a.example)",
        provider_id: null,
        model_name: null,
        created_at: 1_700_000_000,
      },
      {
        id: 2,
        conversation_id: 1,
        role: "assistant",
        content: "**bold** [x](https://a.example)",
        provider_id: 1,
        model_name: "gemini-3.6-flash",
        created_at: 1_700_000_060,
      },
    ];
    render(pane());

    // Assistant side: the emphasis became an element, the link became the
    // copy-only affordance — never an anchor (02-SECURITY §4.2 req 3).
    const assistantBody = screen
      .getByText("bold")
      .closest<HTMLElement>(".nex-message-body");
    expect(assistantBody).not.toBeNull();
    expect(assistantBody?.querySelector("strong")).not.toBeNull();
    expect(assistantBody?.querySelector("a")).toBeNull();
    expect(assistantBody?.querySelector("[href]")).toBeNull();
    expect(
      within(assistantBody!).getByRole("button", { name: "Copy link" })
    ).toBeInTheDocument();

    // User side: the same syntax survives literally as one escaped text
    // node — no strong, no link affordance, no structure.
    const userBody = screen
      .getByText("**not bold** [x](https://a.example)")
      .closest<HTMLElement>(".nex-message-body");
    expect(userBody).not.toBeNull();
    expect(userBody?.querySelector("strong")).toBeNull();
    expect(userBody?.querySelector("a")).toBeNull();
    expect(
      within(userBody!).queryByRole("button", { name: "Copy link" })
    ).toBeNull();
  });
});

describe("Stage 5 PR 5B & UI-PR 6: ConversationView Plan toggle & Thinking integration", () => {
  it("shows Agent-only Plan toggle inside + menu, renders dismissible chip when active, and hides in Chat", () => {
    render(pane());

    expect(screen.queryByRole("button", { name: "Turn off Plan mode" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const planMenuItem = screen.getByRole("menuitemcheckbox", {
      name: /Plan mode/,
    });
    expect(planMenuItem).toHaveAttribute("aria-checked", "false");
    fireEvent.click(planMenuItem);
    expect(
      screen.getByRole("button", { name: "Turn off Plan mode" })
    ).toBeInTheDocument();

    switchModeViaSlash("/chat");
    expect(screen.queryByRole("button", { name: "Turn off Plan mode" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      screen.queryByRole("menuitemcheckbox", { name: /Plan mode/ })
    ).toBeNull();
  });
});

describe("managed attachments in Chat", () => {
  let stageDraft: (value: string) => void;

  function DraftPane({
    conversationId = 1,
    keyed = false,
  }: {
    conversationId?: number;
    keyed?: boolean;
  }) {
    const [draft, setDraft] = useState("Read this file");
    stageDraft = setDraft;
    return (
      <LocaleProvider>
        <ConversationView
          key={keyed ? conversationId : undefined}
          conversationId={conversationId}
          selectedProvider="gemini"
          selectedModel="gemini-3.6-flash"
          models={["gemini-3.6-flash"]}
          onSelectModel={() => {}}
          modelError={null}
          autonomy={autonomyStub()}
          onOpenSettings={() => {}}
          draft={draft}
          setDraft={setDraft}
          workspace={workspaceStub()}
        />
      </LocaleProvider>
    );
  }

  function selectChat() {
    switchModeViaSlash("/chat");
  }

  beforeEach(() => {
    draftAttachments = [
      {
        id: 8,
        conversation_id: 1,
        message_id: null,
        file_name: "note.txt",
        file_path: "backend-only",
        file_size_bytes: 12,
        mime_type: "text/plain",
      },
    ];
  });

  it("retains text and the draft attachment after admission rejection, then retries", async () => {
    sendChatMock.mockResolvedValueOnce({
      kind: "invalid_input",
      message: "This model does not support attachments.",
    });
    const { container } = render(<DraftPane />);
    selectChat();

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This model does not support attachments."
      )
    );

    expect(screen.getByLabelText("Message")).toHaveValue("Read this file");
    expect(screen.getByText("note.txt")).toBeInTheDocument();
    expect(container.querySelectorAll(".nex-message")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Message")).toHaveValue("")
    );
    expect(sendChatMock).toHaveBeenNthCalledWith(
      1,
      "Read this file",
      "gemini",
      "gemini-3.6-flash",
      [8],
      null
    );
    expect(sendChatMock).toHaveBeenNthCalledWith(
      2,
      "Read this file",
      "gemini",
      "gemini-3.6-flash",
      [8],
      null
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(container.querySelectorAll(".nex-message")).toHaveLength(0);
  });

  it("keeps request failures retryable while rendering only persisted history", async () => {
    sendChatMock.mockImplementationOnce(async () => {
      conversationMessages = [
        {
          id: 1,
          conversation_id: 1,
          role: "user",
          content: "Read this file",
          provider_id: null,
          model_name: null,
          created_at: 1,
        },
      ];
      return { kind: "request", message: "Provider is offline." };
    });
    const { container } = render(<DraftPane />);
    selectChat();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Provider is offline."
      )
    );
    expect(screen.getByLabelText("Message")).toHaveValue("Read this file");
    expect(container.querySelectorAll(".nex-message-user")).toHaveLength(1);
    expect(container.querySelectorAll(".nex-message-assistant")).toHaveLength(
      0
    );
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  for (const failure of [
    null,
    { kind: "invalid_input", message: "Attachments are unsupported." },
  ]) {
    it(`preserves a newer staged draft when the pending send ${failure ? "fails" : "succeeds"}`, async () => {
      let finish!: (result: CommandError | null) => void;
      sendChatMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      render(<DraftPane />);
      selectChat();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      // App can stage a Prompt Library entry while the composer is busy.
      act(() => stageDraft("A newer staged prompt"));
      await act(async () => {
        finish(failure);
      });

      expect(screen.getByLabelText("Message")).toHaveValue(
        "A newer staged prompt"
      );
      expect(screen.getByText("note.txt")).toBeInTheDocument();
    });
  }

  it("does not clear a draft edited back to its submitted text", async () => {
    let finish!: (result: CommandError | null) => void;
    sendChatMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    render(<DraftPane />);
    selectChat();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    act(() => stageDraft("A different staged prompt"));
    act(() => stageDraft("Read this file"));
    await act(async () => {
      finish(null);
    });

    expect(screen.getByLabelText("Message")).toHaveValue("Read this file");
  });

  for (const keyed of [false, true]) {
    it(`does not clear another conversation's draft after a pending send succeeds (${keyed ? "remounted" : "reused"} pane)`, async () => {
      let finish!: (result: CommandError | null) => void;
      sendChatMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      );
      const { rerender } = render(<DraftPane keyed={keyed} />);
      selectChat();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      rerender(<DraftPane conversationId={2} keyed={keyed} />);
      await act(async () => {
        finish(null);
      });

      expect(screen.getByLabelText("Message")).toHaveValue("Read this file");
    });
  }
});

describe("managed attachments in Agent", () => {
  it("sends the visible draft IDs through Agent IPC", async () => {
    draftAttachments = [{ id: 8, conversation_id: 1, message_id: null, file_name: "note.rs", file_path: "backend-only", file_size_bytes: 12, mime_type: "text/plain" }];
    render(pane("Read this file"));
    expect(screen.getByText("note.rs")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(startAgentRunMock).toHaveBeenCalledWith(1, "Read this file", "gemini", "gemini-3.6-flash", null, false, [8]));
  });

  it("renders missing historical attachments without exposing backend paths", () => {
    conversationMessages = [{ id: 1, conversation_id: 1, role: "user", content: "earlier", provider_id: null, model_name: null, created_at: 1, attachments: [{ id: 8, conversation_id: 1, message_id: 1, file_name: "legacy.pdf", file_path: "private-backend-path", file_size_bytes: 12, mime_type: "application/pdf", availability: "missing" }] }];
    render(pane(""));
    expect(screen.getByText("legacy.pdf")).toBeInTheDocument();
    expect(screen.getByText("Missing")).toBeInTheDocument();
    expect(screen.queryByText("private-backend-path")).not.toBeInTheDocument();
  });
});

describe("Stage 6 PR 6B: Plan decision flow and safe Continue", () => {
  it("submits with isPlan=true when Plan toggle is active", async () => {
    render(pane("Design the migration"));

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Plan mode/ }));
    expect(
      screen.getByRole("button", { name: "Turn off Plan mode" })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(startAgentRunMock).toHaveBeenCalledWith(
        1,
        "Design the migration",
        "gemini",
        "gemini-3.6-flash",
        null,
        true,
        []
      );
    });
  });

  it("reconciles a rejected custom launch without applying an invented Plan decision", async () => {
    agentRuns = [{
      run_id: 42, conversation_id: 1, status: "completed", model: "fixture",
      started_at: 1000, finished_at: 1002, error: null, steps: [], steps_loaded: true,
      total_steps: 1, pending_approval: null, is_plan: true, plan_content: "1. Plan step",
      plan_decision_status: "pending",
    }];
    decideRunPlanMock.mockRejectedValueOnce({
      kind: "request", message: "the agent worker could not start; check the conversation before retrying",
    });
    render(pane());
    fireEvent.click(screen.getByRole("button", { name: "Custom reply" }));
    fireEvent.change(screen.getByLabelText("Custom reply"), { target: { value: "Implement the first step" } });
    fireEvent.click(within(screen.getByRole("region", { name: "Start implementation?" })).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(reloadAgentMock).toHaveBeenCalledTimes(1));
    expect(applyPlanDecisionMock).not.toHaveBeenCalled();
    expect(decideRunPlanMock).toHaveBeenCalledTimes(1);
  });

  it("renders composer-adjacent Plan decision prompt on reload, exits Plan mode on Yes/Custom reply, and records No cleanly", async () => {
    agentRuns = [
      {
        run_id: 42,
        conversation_id: 1,
        status: "completed",
        model: "gemini-3.6-flash",
        started_at: 1000,
        finished_at: 1002,
        error: null,
        steps: [],
        steps_loaded: true,
        total_steps: 1,
        pending_approval: null,
        pending_question: null,
        is_plan: true,
        plan_content: "1. Read files\n2. Plan diff",
        plan_decision_status: "pending",
      },
    ];

    const { rerender } = render(pane());

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Plan mode/ }));
    expect(
      screen.getByRole("button", { name: "Turn off Plan mode" })
    ).toBeInTheDocument();

    expect(screen.getByText("Start implementation?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));

    await waitFor(() => {
      expect(decideRunPlanMock).toHaveBeenCalledWith(
        42,
        "accepted",
        null,
        "gemini",
        "gemini-3.6-flash",
        null
      );
    });
    expect(
      screen.queryByRole("button", { name: "Turn off Plan mode" })
    ).toBeNull();
    expect(applyPlanDecisionMock).toHaveBeenCalled();

    decideRunPlanMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "No" }));
    await waitFor(() => {
      expect(decideRunPlanMock).toHaveBeenCalledWith(
        42,
        "rejected",
        null,
        null,
        null,
        null
      );
    });

    decideRunPlanMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Plan mode/ }));
    fireEvent.click(screen.getByRole("button", { name: "Custom reply" }));
    fireEvent.change(screen.getByLabelText("Custom reply"), {
      target: { value: "Implement step 1 only" },
    });
    fireEvent.click(
      within(
        screen.getByRole("region", { name: "Start implementation?" })
      ).getByRole("button", { name: "Send" })
    );
    await waitFor(() => {
      expect(decideRunPlanMock).toHaveBeenCalledWith(
        42,
        "custom_reply",
        "Implement step 1 only",
        "gemini",
        "gemini-3.6-flash",
        null
      );
    });
    expect(
      screen.queryByRole("button", { name: "Turn off Plan mode" })
    ).toBeNull();

    agentRuns = [
      {
        ...agentRuns[0]!,
        plan_decision_status: "accepted",
      },
    ];
    rerender(pane());
    expect(screen.queryByText("Start implementation?")).toBeNull();
  });

  it("wires Continue button on interrupted run to continueAgentRun rather than extendAgentRun", async () => {
    agentRuns = [
      {
        run_id: 77,
        conversation_id: 1,
        status: "interrupted",
        interrupted: true,
        model: "gemini-3.6-flash",
        started_at: 1000,
        finished_at: 1002,
        error: "app shutdown",
        steps: [],
        steps_loaded: true,
        total_steps: 2,
        pending_approval: null,
        pending_question: null,
      },
    ];

    render(pane());

    expect(continueAgentRunMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => {
      expect(continueAgentRunMock).toHaveBeenCalledWith(
        77,
        "gemini",
        "gemini-3.6-flash",
        null
      );
    });
    expect(extendAgentRunMock).not.toHaveBeenCalled();
  });
});

describe("Stage 12 PR 1: streaming Markdown, smart scroll, and IPC error formatting", () => {
  it("renders streaming agent response through MessageMarkdown preserving headings and lists", () => {
    agentRuns = [
      {
        run_id: 99,
        conversation_id: 1,
        status: "running",
        model: "gemini-3.6-flash",
        started_at: 1000,
        finished_at: null,
        error: null,
        steps: [],
        steps_loaded: true,
        total_steps: 0,
        pending_approval: null,
        pending_question: null,
        streaming_text: "## Summary\n\n- First item\n- Second item\n\n```ts\nconst x = 1;\n```",
      },
    ];

    const { container } = render(pane());
    const streamingArticle = container.querySelector(".nex-message-streaming");
    expect(streamingArticle).not.toBeNull();
    expect(streamingArticle!.querySelector("h2")?.textContent).toBe("Summary");
    expect(streamingArticle!.querySelectorAll("ul > li")).toHaveLength(2);
    expect(streamingArticle!.querySelector("pre code")?.textContent).toContain("const x = 1;");
  });

  it("does not hijack scroll when user scrolled up and shows the scroll-to-bottom button", () => {
    const { container, rerender } = render(pane());
    const thread = container.querySelector(".nex-thread") as HTMLDivElement;

    Object.defineProperty(thread, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(thread, "clientHeight", { value: 400, configurable: true });
    thread.scrollTop = 100;
    fireEvent.scroll(thread);

    const jumpBtn = screen.getByRole("button", { name: "Scroll to bottom" });
    expect(jumpBtn).toBeInTheDocument();

    agentRuns = [
      {
        run_id: 100,
        conversation_id: 1,
        status: "running",
        model: "gemini-3.6-flash",
        started_at: 1000,
        finished_at: null,
        error: null,
        steps: [],
        steps_loaded: true,
        total_steps: 0,
        pending_approval: null,
        pending_question: null,
        streaming_text: "New streamed token",
      },
    ];
    rerender(pane());

    expect(thread.scrollTop).toBe(100);

    fireEvent.click(jumpBtn);
    expect(thread.scrollTop).toBe(1200);
    expect(screen.queryByRole("button", { name: "Scroll to bottom" })).toBeNull();
  });

  it("extracts CommandError.message instead of rendering [object Object]", async () => {
    startAgentRunMock.mockRejectedValueOnce({
      kind: "request",
      message: "Provider timed out",
    });

    render(pane("Test prompt"));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Provider timed out");
    expect(alert.textContent).not.toContain("[object Object]");
  });
});

describe("agent admission and authoritative thread history", () => {
  async function routeStoredHistory(stored: Message[]) {
    const history = await vi.importActual<typeof import("../lib/useConversation")>("../lib/useConversation");
    const hook = await import("../lib/useConversation");
    vi.spyOn(hook, "useConversation").mockImplementation(history.useConversation);
    const api = await import("../lib/tauri");
    return vi.spyOn(api, "conversationHistory").mockImplementation(async () => [...stored]);
  }

  it("shows the stored user turn exactly once above its live run before finished", async () => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    reloadAgentMock.mockRejectedValueOnce(new Error("run list temporarily unavailable"));
    startAgentRunMock.mockImplementationOnce(async () => {
      stored.push({ id: 53, conversation_id: 1, role: "user", content: "Keep working",
        provider_id: null, model_name: null, created_at: 1000 });
      agentRuns = [{ run_id: 99, conversation_id: 1, status: "running", model: "gemini-3.6-flash",
        started_at: 1000, finished_at: null, error: null, steps: [], steps_loaded: true,
        total_steps: 0, pending_approval: null }];
      return { run_id: 99 }; // No terminal event is emitted.
    });
    function Editor() {
      const [draft, setDraft] = useState("Keep working");
      return pane(draft, setDraft);
    }
    render(<Editor />);
    await waitFor(() => expect(history).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const thread = screen.getByRole("log");
    const run = await within(thread).findByRole("region", { name: /99/ });
    await waitFor(() => expect(thread.querySelectorAll('[data-message-id="53"]')).toHaveLength(1));
    expect(thread.querySelector('[data-message-id="53"]')?.nextElementSibling).toBe(run);
    expect(startAgentRunMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(thread).getAllByText("Keep working")).toHaveLength(1);
  });

  async function routePausedQueue() {
    agentRuns = [{
      run_id: 80, conversation_id: 1, status: "cancelled", model: "gemini-3.6-flash",
      started_at: 990, finished_at: 991, error: null, steps: [], steps_loaded: true,
      total_steps: 0, pending_approval: null,
    }];
    const item: WorkQueueItem = {
      id: 7, conversation_id: 1, content: "Queued request", provider: "gemini",
      model: "gemini-3.6-flash", effort: null, position: 0, status: "queued",
      created_at: 992, updated_at: 992,
    };
    const api = await import("../lib/tauri");
    const list = vi.spyOn(api, "listWorkQueue")
      .mockImplementation(async (id) => id === 1 ? [item] : []);
    return { list, start: vi.spyOn(api, "runNextWorkItem") };
  }

  it("reads an automatic rejection after the preceding Finished read, without guessing a run link", async () => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    await routePausedQueue();
    const events = await captureThreadEvents();
    const setDraft = vi.fn();
    render(pane("Unsent", setDraft));
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    await act(async () => {
      events.get("agent-run-event")!({ type: "finished", run_id: 80, event: {
        conversation_id: 1, status: "completed", final_content: "Done", error: null,
      } });
    });
    await waitFor(() => expect(history).toHaveBeenCalledTimes(3));
    stored.push({ id: 76, conversation_id: 1, role: "user", content: "Written before rejection",
      provider_id: null, model_name: null, created_at: 1000 });
    const queueEvent = events.get("work-queue-updated")!;
    await act(async () => {
      queueEvent({ conversation_id: 1 }); // Ordinary update: no history read.
      queueEvent({ conversation_id: 2, auto_admission_failed: true });
    });
    expect(history).toHaveBeenCalledTimes(3);
    await act(async () => { queueEvent({ conversation_id: 1, auto_admission_failed: true }); });
    const thread = screen.getByRole("log");
    await within(thread).findByText("Written before rejection");
    expect(history).toHaveBeenCalledTimes(4);
    expect(thread.querySelectorAll('[data-message-id="76"]')).toHaveLength(1);
    expect(within(thread).getAllByRole("region")).toHaveLength(1); // Only the pre-existing run.
    expect(setDraft).not.toHaveBeenCalled();
  });

  it("reads a live run with no queue notice and links only when a receipt arrives", async () => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    await routePausedQueue();
    const events = await captureThreadEvents();
    const view = render(pane("Unsent"));
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
    const previous = agentRuns[0];
    stored.push(...[77, 78].map((id): Message => ({ id, conversation_id: 1, role: "user", content: "Repeat",
      provider_id: null, model_name: null, created_at: 1000 })));
    const live = { ...previous, run_id: 108, started_at: 1000, finished_at: null, status: "running" };
    agentRuns = [previous, live]; // Run projection arrived, but no queue notice.
    view.rerender(pane("Unsent"));
    const thread = screen.getByRole("log");
    const run = await within(thread).findByRole("region", { name: "Agent run 108" });
    await waitFor(() => expect(within(thread).getAllByText("Repeat")).toHaveLength(2));
    expect(thread.querySelector('[data-message-id="77"]')?.nextElementSibling).not.toBe(run);
    expect(history).toHaveBeenCalledTimes(3);
    agentRuns = [previous, { ...live, steps_loaded: false }];
    view.rerender(pane("Unsent"));
    expect(history).toHaveBeenCalledTimes(3);
    await act(async () => { events.get("work-queue-updated")!({
      conversation_id: 1, auto_started_run_id: 108, user_message_id: 77,
    }); });
    expect(history).toHaveBeenCalledTimes(4);
    expect(thread.querySelector('[data-message-id="77"]')?.nextElementSibling).toBe(run);
  });

  it("orders two same-second automatic admissions from real live run frames", async () => {
    const stored: Message[] = [];
    await routeStoredHistory(stored);
    const actualRunHook = await vi.importActual<typeof import("../lib/useAgentRun")>("../lib/useAgentRun");
    const runHook = await import("../lib/useAgentRun");
    vi.spyOn(runHook, "useAgentRun").mockImplementation(actualRunHook.useAgentRun);
    const api = await import("../lib/tauri");
    vi.spyOn(api, "listAgentRuns").mockResolvedValue([]);
    vi.spyOn(api, "listConversationRunEvents").mockResolvedValue({
      events: [], next_cursor: 0, high_water_event_id: 0, has_more: false,
    });
    vi.spyOn(api, "listWorkQueue").mockResolvedValue([]);
    const events = await captureThreadEvents();
    let now = 1_000_100;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    render(pane("Unsent"));
    const thread = screen.getByRole("log");
    const runEvent = events.get("agent-run-event")!;
    const queueEvent = events.get("work-queue-updated")!;

    function promote(runId: number, messageId: number) {
      // Both SQLite rows use second 1000; network delivery creates distinct
      // fractional clock estimates in real useAgentRun placeholders.
      stored.push({ id: messageId, conversation_id: 1, role: "user", content: "Repeat",
        provider_id: null, model_name: null, created_at: 1000 });
      runEvent({ type: "step", conversation_id: 1, run_id: runId, event: {
        step_id: runId * 10, seq: 1, kind: "tool_call", status: "running",
        tool_name: "read_file", arguments: "{}", observation: null,
        observation_len: null, observation_truncated: false, duration_ms: null,
      } });
      queueEvent({ conversation_id: 1, auto_started_run_id: runId, user_message_id: messageId });
    }
    await act(async () => { promote(19, 71); });
    await within(thread).findByRole("region", { name: "Agent run 19" });
    await act(async () => {
      runEvent({ type: "finished", run_id: 19, event: {
        conversation_id: 1, status: "completed", final_content: null, error: null,
      } });
    });
    now = 1_000_200;
    await act(async () => { promote(20, 72); });
    const completed = within(thread).getByRole("region", { name: "Agent run 19" });
    const held = await within(thread).findByRole("region", { name: "Agent run 20" });
    expect(within(thread).getAllByText("Repeat")).toHaveLength(2);
    expect(thread.querySelector('[data-message-id="71"]')?.nextElementSibling).toBe(completed);
    expect(thread.querySelector('[data-message-id="72"]')?.nextElementSibling).toBe(held);
    expect(api.listAgentRuns).toHaveBeenCalledTimes(1); // No persisted metadata replaced the live runs.
    expect(startAgentRunMock).not.toHaveBeenCalled();
  });

  it("reconciles a frame-first held run to its durable input with no queue notice", async () => {
    const stored: Message[] = [];
    await routeStoredHistory(stored);
    const actualRunHook = await vi.importActual<typeof import("../lib/useAgentRun")>("../lib/useAgentRun");
    const hook = await import("../lib/useAgentRun");
    vi.spyOn(hook, "useAgentRun").mockImplementation(actualRunHook.useAgentRun);
    const api = await import("../lib/tauri");
    const listRuns = vi.spyOn(api, "listAgentRuns").mockResolvedValue([]);
    vi.spyOn(api, "listConversationRunEvents").mockResolvedValue({
      events: [], next_cursor: 0, high_water_event_id: 0, has_more: false,
    });
    vi.spyOn(api, "listWorkQueue").mockResolvedValue([]);
    const events = await captureThreadEvents();
    render(pane("Unsent"));
    await waitFor(() => expect(listRuns).toHaveBeenCalledTimes(1));
    stored.push(...[71, 72].map((id): Message => ({
      id, conversation_id: 1, role: "user", content: "Repeat",
      provider_id: null, model_name: null, created_at: 1000,
    })));
    listRuns.mockResolvedValue([{
      id: 20, accepted_user_message_id: 71, status: "running", finished_at: null,
      conversation_id: 1, model: "fixture", mode: "supervised", started_at: 1000,
      total_steps: 0, interrupted: false, final_content: null, error: null,
      spent_micro_usd: null, limit_micro_usd: null,
    }]);
    await act(async () => {
      events.get("agent-run-event")!({ type: "step", conversation_id: 1, run_id: 20, event: {
        step_id: 200, seq: 1, kind: "tool_call", status: "running", tool_name: "read_file",
        arguments: "{}", observation: null, observation_len: null,
        observation_truncated: false, duration_ms: null,
      } });
    });
    const thread = screen.getByRole("log");
    const held = await within(thread).findByRole("region", { name: "Agent run 20" });
    await waitFor(() => expect(thread.querySelector('[data-message-id="71"]')?.nextElementSibling).toBe(held));
    expect(within(thread).getAllByText("Repeat")).toHaveLength(2);
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(startAgentRunMock).not.toHaveBeenCalled();
  });

  it("cold reopens exact same-second pairs without queue events or a live receipt", async () => {
    const stored = [71, 72, 73, 74].map((id): Message => ({
      id, conversation_id: 1, role: "user", content: "Repeat",
      provider_id: null, model_name: null, created_at: 1000,
    }));
    await routeStoredHistory(stored);
    const actualRunHook = await vi.importActual<typeof import("../lib/useAgentRun")>("../lib/useAgentRun");
    const hook = await import("../lib/useAgentRun");
    vi.spyOn(hook, "useAgentRun").mockImplementation(actualRunHook.useAgentRun);
    const api = await import("../lib/tauri");
    vi.spyOn(api, "listAgentRuns").mockResolvedValue(
      [
        { id: 20, accepted_user_message_id: 73, status: "running", finished_at: null },
        { id: 19, accepted_user_message_id: 71, status: "error", finished_at: 1000 },
        { id: 18, accepted_user_message_id: null, status: "cancelled", finished_at: 1000 },
      ].map(row => ({
        ...row, conversation_id: 1, model: "fixture", mode: "supervised", started_at: 1000,
        total_steps: 0, interrupted: row.id === 19, final_content: null, error: null,
        spent_micro_usd: null, limit_micro_usd: null,
      }))
    );
    vi.spyOn(api, "listConversationRunEvents").mockResolvedValue({
      events: [], next_cursor: 0, high_water_event_id: 0, has_more: false,
    });
    vi.spyOn(api, "listWorkQueue").mockResolvedValue([]);
    await captureThreadEvents(); // Register listeners; none deliver an event.
    function verify(thread: HTMLElement) {
      const accepted = within(thread).getByRole("region", { name: "Agent run 19" });
      const held = within(thread).getByRole("region", { name: "Agent run 20" });
      const unknown = within(thread).getByRole("region", { name: "Agent run 18" });
      expect(thread.querySelector('[data-message-id="71"]')?.nextElementSibling).toBe(accepted);
      expect(thread.querySelector('[data-message-id="72"]')?.nextElementSibling).toBe(thread.querySelector('[data-message-id="73"]'));
      expect(thread.querySelector('[data-message-id="73"]')?.nextElementSibling).toBe(held);
      expect(thread.querySelector('[data-message-id="74"]')?.nextElementSibling).toBe(unknown);
      expect(within(thread).getAllByText("Repeat")).toHaveLength(4);
    }
    const first = render(pane("Unsent"));
    await waitFor(() => verify(screen.getByRole("log")));
    first.unmount();
    render(pane("Unsent"));
    await waitFor(() => verify(screen.getByRole("log")));
    expect(startAgentRunMock).not.toHaveBeenCalled();
  });

  it("keeps two identical same-second inputs with the runs identified by direct and automatic receipts", async () => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    const events = await captureThreadEvents();
    const first: Message = { id: 201, conversation_id: 1, role: "user", content: "Repeat",
      created_at: 1000, provider_id: null, model_name: null };
    const previous: AgentRunView = { run_id: 14, conversation_id: 1, status: "completed", model: "test",
      started_at: 1000, finished_at: 1000, error: null, steps: [], steps_loaded: true,
      total_steps: 0, pending_approval: null };
    startAgentRunMock.mockImplementationOnce(async () => {
      stored.push(first);
      agentRuns = [previous]; // This run finished before its admission response arrived.
      return { run_id: 14, user_message_id: 201 };
    });
    render(pane("Repeat"));
    await waitFor(() => expect(history).toHaveBeenCalledWith(1));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    const thread = screen.getByRole("log");
    await within(thread).findByRole("region", { name: "Agent run 14" });

    stored.push({ ...first, id: 205 });
    agentRuns = [{ ...previous, run_id: 17, status: "running", finished_at: null }, previous];
    const notice = { conversation_id: 1, auto_started_run_id: 17, user_message_id: 205 };
    await act(async () => {
      events.get("work-queue-updated")!(notice);
      events.get("work-queue-updated")!(notice);
    });
    const firstRun = within(thread).getByRole("region", { name: "Agent run 14" });
    const secondRun = await within(thread).findByRole("region", { name: "Agent run 17" });
    expect(thread.querySelector('[data-message-id="201"]')?.nextElementSibling).toBe(firstRun);
    expect(thread.querySelector('[data-message-id="205"]')?.nextElementSibling).toBe(secondRun);
    expect(within(thread).getAllByText("Repeat")).toHaveLength(2);
  });

  it("shows one persisted queued turn before its run finishes, without waiting for the queue refresh", async () => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    const { list, start } = await routePausedQueue();
    let finishQueueRead!: (items: WorkQueueItem[]) => void;
    const queuedListRefresh = new Promise<WorkQueueItem[]>((resolve) => { finishQueueRead = resolve; });
    let accept!: () => void;
    const acceptance = new Promise<void>((resolve) => { accept = resolve; });
    start.mockImplementationOnce(async () => {
      await acceptance;
      stored.push({
        id: 62, conversation_id: 1, role: "user", content: "Queued request",
        provider_id: null, model_name: null, created_at: 1000,
      });
      stored.push({ ...stored[0], id: 63 });
      agentRuns = [...agentRuns, {
        ...agentRuns[0], run_id: 102, started_at: 1000, finished_at: null, status: "running",
      }];
      list.mockReturnValueOnce(queuedListRefresh);
      return { run_id: 102, user_message_id: 62 };
    });
    const setDraft = vi.fn();
    render(pane("Unrelated draft", setDraft));
    const button = await screen.findByRole("button", { name: "Run next" });
    const thread = screen.getByRole("log");
    expect(thread.querySelector('[data-message-id="62"]')).toBeNull();

    fireEvent.click(button);
    try {
      expect(within(thread).queryByText("Queued request")).not.toBeInTheDocument();
      await act(async () => { accept(); });
      const run = await within(thread).findByRole("region", { name: "Agent run 102" });
      await waitFor(() => expect(thread.querySelectorAll('[data-message-id="62"]')).toHaveLength(1));
      expect(thread.querySelector('[data-message-id="62"]')?.nextElementSibling).toBe(run);
      expect(history).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledExactlyOnceWith(1);
      expect(startAgentRunMock).not.toHaveBeenCalled();
      expect(setDraft).not.toHaveBeenCalled();
    } finally {
      await act(async () => { finishQueueRead([]); });
    }
  });

  it("reconciles persisted history after a rejected queue claim without clearing the draft", async () => {
    const stored: Message[] = [];
    await routeStoredHistory(stored);
    const { start } = await routePausedQueue();
    start.mockImplementationOnce(async () => {
      stored.push({ id: 64, conversation_id: 1, role: "user", content: "Written before rejection",
        provider_id: null, model_name: null, created_at: 1000 });
      throw { kind: "request", message: "Queue admission rejected" };
    });
    const setDraft = vi.fn();
    render(pane("Unsent", setDraft));
    fireEvent.click(await screen.findByRole("button", { name: "Run next" }));
    const thread = screen.getByRole("log");
    expect(await within(thread).findByText("Written before rejection")).toBeInTheDocument();
    expect(thread.querySelectorAll('[data-message-id="64"]')).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Queue admission rejected");
    expect(setDraft).not.toHaveBeenCalled();
  });

  async function captureThreadEvents(firstQueueReady?: Promise<void>, disposeFirst = vi.fn()) {
    const events = await import("@tauri-apps/api/event");
    const handlers = new Map<string, (payload: unknown) => void>();
    const subscribers = new Map<string, Set<(payload: unknown) => void>>();
    let held = false;
    vi.spyOn(events, "listen").mockReset().mockImplementation(async (name, handler) => {
      const relay = (payload: unknown) => handler({ event: name, id: 0, payload: payload as never });
      const install = () => {
        let group = subscribers.get(name);
        if (!group) {
          group = new Set();
          subscribers.set(name, group);
        }
        const listeners = group;
        listeners.add(relay);
        // A saved emitter represents the subscriptions of that visit. Old
        // emitters must not deliver to a newer A → B → A subscription.
        handlers.set(name, (payload) => {
          for (const subscriber of listeners) subscriber(payload);
        });
        return () => {
          listeners.delete(relay);
          if (listeners.size === 0 && subscribers.get(name) === listeners) {
            subscribers.delete(name);
          }
        };
      };
      if (name === "work-queue-updated" && firstQueueReady && !held) {
        held = true;
        await firstQueueReady;
        const stop = install();
        return () => { stop(); disposeFirst(); };
      }
      return install();
    });
    return handlers;
  }

  async function delayFirstQueueRegistration() {
    let register!: () => void;
    const ready = new Promise<void>((resolve) => { register = resolve; });
    const dispose = vi.fn();
    const handlers = await captureThreadEvents(ready, dispose);
    return { handlers, register, dispose };
  }

  it("catches up once when a held run was promoted before the queue listener registered", async () => {
    const previous: Message = {
      id: 74, conversation_id: 1, role: "assistant", content: "Last answer",
      provider_id: null, model_name: null, created_at: 998,
    };
    const stored = [previous];
    const history = await routeStoredHistory(stored);
    await routePausedQueue();
    const { handlers, register } = await delayFirstQueueRegistration();
    const setDraft = vi.fn();
    const { rerender } = render(pane("Unrelated draft", setDraft));
    const thread = screen.getByRole("log");
    await within(thread).findByText("Last answer");
    expect(history).toHaveBeenCalledTimes(1);

    // The listener isn't installed yet: the promotion event isn't buffered.
    stored.push({ ...previous, id: 75, role: "user", content: "Promoted during registration", created_at: 1000 });
    agentRuns = [{ ...agentRuns[0], run_id: 107, started_at: 1000, finished_at: null, status: "running" }];
    expect(handlers.has("work-queue-updated")).toBe(false);
    handlers.get("work-queue-updated")?.({ conversation_id: 1, auto_started_run_id: 107 });
    expect(thread.querySelector('[data-message-id="75"]')).toBeNull();
    await act(async () => { register(); });
    expect(thread.querySelectorAll('[data-message-id="75"]')).toHaveLength(1);
    expect(history).toHaveBeenCalledTimes(2);

    rerender(pane("Unrelated draft", setDraft));
    const run = await within(thread).findByRole("region", { name: "Agent run 107" });
    expect(thread.querySelector('[data-message-id="75"]')?.nextElementSibling).toBe(run);
    expect(setDraft).not.toHaveBeenCalled();
  });

  it.each([false, true])("disposes a late registration without reading history (return to A: %s)", async (returnToA) => {
    const history = await routeStoredHistory([]);
    await routePausedQueue();
    const { register, dispose } = await delayFirstQueueRegistration();
    const { unmount, rerender } = render(pane("A draft"));
    await waitFor(() => expect(history).toHaveBeenCalledExactlyOnceWith(1));
    if (returnToA) {
      rerender(pane("B draft", undefined, 2));
      rerender(pane("A draft"));
      await act(async () => {});
    } else {
      unmount();
    }
    const reads = history.mock.calls.length;
    await act(async () => { register(); });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(history).toHaveBeenCalledTimes(reads);
  });

  it("keeps one subscription and initial catch-up when the history callback changes", async () => {
    await routePausedQueue();
    const { handlers, register } = await delayFirstQueueRegistration();
    const before = vi.fn();
    const after = vi.fn();
    const { rerender } = renderHook(
      ({ refresh }) => useWorkQueue(1, () => refresh()),
      { initialProps: { refresh: before } },
    );
    rerender({ refresh: after });
    expect(before).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    await act(async () => { register(); });
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
    const listen = (await import("@tauri-apps/api/event")).listen;
    expect(vi.mocked(listen).mock.calls.filter(([name]) => name === "work-queue-updated")).toHaveLength(1);
    await act(async () => {
      handlers.get("work-queue-updated")?.({ conversation_id: 1, auto_started_run_id: 108 });
    });
    expect(after).toHaveBeenCalledTimes(2);
  });

  it("reconciles a promoted user turn after the prior Finished read has already completed", async () => {
    const user: Message = {
      id: 71, conversation_id: 1, role: "user", content: "Previous request",
      provider_id: null, model_name: null, created_at: 990,
    };
    const stored: Message[] = [user];
    const history = await routeStoredHistory(stored);
    const { list, start } = await routePausedQueue();
    const events = await captureThreadEvents();
    const setDraft = vi.fn();
    render(pane("Unrelated draft", setDraft));
    const thread = screen.getByRole("log");
    await within(thread).findByText("Previous request");
    await waitFor(() => expect(history).toHaveBeenCalledTimes(2)); // Initial plus registration catch-up.
    const before = history.mock.calls.length;
    const queueEvent = events.get("work-queue-updated")!;
    const finishedEvent = events.get("agent-run-event")!;

    // Ordinary queue edits/cancellations don't announce an accepted run.
    await act(async () => { queueEvent({ conversation_id: 1 }); });
    expect(history).toHaveBeenCalledTimes(before);
    stored.push({ ...user, id: 72, role: "assistant", content: "Previous answer", created_at: 998 });
    await act(async () => {
      finishedEvent({ type: "finished", run_id: 80, event: {
        conversation_id: 1, status: "completed", final_content: "Previous answer", error: null,
      } });
    });
    await within(thread).findByText("Previous answer");
    expect(history).toHaveBeenCalledTimes(before + 1);

    stored.push({ ...user, id: 73, content: "Auto-promoted request", created_at: 1000 });
    agentRuns = [{ ...agentRuns[0], run_id: 103, started_at: 1000, finished_at: null, status: "running" }];
    list.mockResolvedValue([]);
    await act(async () => {
      queueEvent({ conversation_id: 1, auto_started_run_id: 103 });
      queueEvent({ conversation_id: 1, auto_started_run_id: 103 });
      queueEvent({ conversation_id: 2, auto_started_run_id: 104 });
    });
    const run = await within(thread).findByRole("region", { name: "Agent run 103" });
    expect(thread.querySelectorAll('[data-message-id="73"]')).toHaveLength(1);
    expect(thread.querySelector('[data-message-id="73"]')?.nextElementSibling).toBe(run);
    expect(history).toHaveBeenCalledTimes(before + 2);
    expect(start).not.toHaveBeenCalled();
    expect(startAgentRunMock).not.toHaveBeenCalled();
    expect(setDraft).not.toHaveBeenCalled();
  });

  it("drops a late automatic promotion notification from the first A visit after A → B → A", async () => {
    const history = await routeStoredHistory([]);
    await routePausedQueue();
    const events = await captureThreadEvents();
    const { rerender } = render(pane("A draft"));
    await waitFor(() => expect(history).toHaveBeenCalledWith(1));
    const oldQueueEvent = events.get("work-queue-updated")!;
    rerender(pane("B draft", undefined, 2));
    rerender(pane("A draft"));
    await act(async () => {});
    const before = history.mock.calls.length;
    const currentQueueEvent = events.get("work-queue-updated")!;
    expect(currentQueueEvent).not.toBe(oldQueueEvent);
    await act(async () => {
      oldQueueEvent({ conversation_id: 1, auto_started_run_id: 105 });
      currentQueueEvent({ conversation_id: 2, auto_started_run_id: 106 });
    });
    expect(history).toHaveBeenCalledTimes(before);
    expect(screen.getByRole("log").querySelector("[data-message-id]")).toBeNull();
  });

  it.each([false, true])("ignores queue acceptance from an old conversation visit (return to A: %s)", async (returnToA) => {
    const current: Message = {
      id: 63, conversation_id: returnToA ? 1 : 2, role: "user", content: "Current turn",
      provider_id: null, model_name: null, created_at: 1000,
    };
    const history = await routeStoredHistory([]);
    const { start } = await routePausedQueue();
    let accept!: (value: { run_id: number }) => void;
    const acceptance = new Promise<{ run_id: number }>((resolve) => { accept = resolve; });
    start.mockReturnValueOnce(acceptance);
    const setDraft = vi.fn();
    const { rerender } = render(pane("Original draft", setDraft));
    fireEvent.click(await screen.findByRole("button", { name: "Run next" }));
    history.mockImplementation(async (id) => id === current.conversation_id ? [current] : []);
    rerender(pane("Current draft", setDraft, 2));
    if (returnToA) rerender(pane("Current draft", setDraft, 1));
    const thread = screen.getByRole("log");
    await within(thread).findByText("Current turn");
    const reads = history.mock.calls.length;
    await act(async () => { accept({ run_id: 102 }); });
    expect(history).toHaveBeenCalledTimes(reads);
    expect(thread.querySelectorAll("[data-message-id]")).toHaveLength(1);
    expect(thread.querySelector('[data-message-id="63"]')).toBeInTheDocument();
    expect(setDraft).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves an unaccepted draft and reads only what was persisted (write: %s)", async (persisted) => {
    const stored: Message[] = [];
    const history = await routeStoredHistory(stored);
    startAgentRunMock.mockImplementationOnce(async () => {
      if (persisted) stored.push({ id: 61, conversation_id: 1, role: "user", content: "Try again",
        provider_id: null, model_name: null, created_at: 1000 });
      throw { kind: "request", message: "Start rejected" };
    });
    const setDraft = vi.fn();
    render(pane("Try again", setDraft));
    await waitFor(() => expect(history).toHaveBeenCalledWith(1));
    await act(async () => {});
    const before = history.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Start rejected");
    await waitFor(() => expect(history).toHaveBeenCalledTimes(before + 1));
    const thread = screen.getByRole("log");
    expect(thread.querySelectorAll('[data-message-id="61"]')).toHaveLength(persisted ? 1 : 0);
    expect(setDraft).not.toHaveBeenCalledWith("");
    expect(startAgentRunMock).toHaveBeenCalledTimes(1);
  });
});

describe("Stage 13 UI-PR 4: Thread bubbles, no You/Assistant headers, hover actions, Ctrl+F, Scrubber", () => {
  it("requests Stop once across pointer, keyboard and pane return until the run becomes terminal", async () => {
    const run = {
      run_id: 42,
      conversation_id: 1,
      status: "running",
      model: "gemini-3.6-flash",
      started_at: 1000,
      finished_at: null,
      error: null,
      steps: [],
      steps_loaded: true,
      total_steps: 0,
      pending_approval: null,
    } satisfies AgentRunView;
    agentRuns = [run];
    let acceptStop!: () => void;
    cancelAgentRunMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => { acceptStop = resolve; })
    );
    function PaneWithDraft() {
      const [draft, setDraft] = useState("Focus on unit tests");
      return pane(draft, setDraft);
    }
    function ScopedPane({ show = true }: { show?: boolean }) {
      return <RunStopScopeProvider>{show ? <PaneWithDraft /> : null}</RunStopScopeProvider>;
    }
    const view = render(<ScopedPane />);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send clarification" })).toBeEnabled();
    const initial = screen.getByRole("button", { name: "Stop agent run" });
    initial.focus();
    fireEvent.click(initial);
    const stopping = screen.getByRole("button", { name: "Stopping agent run…" });
    expect(stopping).toBe(initial);
    expect(stopping).toHaveFocus();
    expect(stopping).toHaveAttribute("aria-busy", "true");
    expect(stopping).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(stopping, { key: "Enter" });
    fireEvent.click(stopping, { detail: 0 });
    expect(cancelAgentRunMock).toHaveBeenCalledExactlyOnceWith(42);
    await act(async () => acceptStop());
    expect(stopping).toHaveAttribute("aria-busy", "true");
    view.rerender(<ScopedPane show={false} />);
    view.rerender(<ScopedPane />);
    fireEvent.click(screen.getByRole("button", { name: "Stopping agent run…" }));
    expect(cancelAgentRunMock).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Message")).toHaveTextContent("Focus on unit tests");
    agentRuns = [{ ...run, status: "cancelled", finished_at: 1001 }];
    view.rerender(<ScopedPane />);
    expect(screen.queryByRole("button", { name: "Stopping agent run…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  it("allows a deliberate Stop retry after IPC rejection without discarding the draft", async () => {
    const run = {
      run_id: 43, conversation_id: 1, status: "running", model: "fixture",
      started_at: 1000, finished_at: null, error: null, steps: [],
      steps_loaded: true, total_steps: 0, pending_approval: null,
    } satisfies AgentRunView;
    agentRuns = [run];
    cancelAgentRunMock.mockRejectedValueOnce(new Error("Stop request rejected"));
    const view = render(pane("Keep my clarification", vi.fn()));
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    await screen.findByText(/Stop request rejected/);
    expect(screen.getByLabelText("Message")).toHaveTextContent("Keep my clarification");
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    expect(cancelAgentRunMock).toHaveBeenCalledTimes(2);
    agentRuns = [{ ...run, status: "cancelled", finished_at: 1001 }];
    view.rerender(pane("Keep my clarification", vi.fn()));
  });

  it.each([false, true])("routes a late Stop rejection to the exact remounted run; reject while away=%s", async (away) => {
    const run = {
      run_id: 44, conversation_id: 1, status: "running", model: "fixture",
      started_at: 1000, finished_at: null, error: null, steps: [], steps_loaded: true,
      total_steps: 0, pending_approval: null,
    } satisfies AgentRunView;
    let rejectStop!: (reason: unknown) => void;
    cancelAgentRunMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectStop = reject; }));
    const withScope = (id: number) => (
      <RunStopScopeProvider>{pane("Keep the unsent draft", vi.fn(), id)}</RunStopScopeProvider>
    );
    agentRuns = [run];
    const view = render(withScope(1));
    const stopA = screen.getByRole("button", { name: "Stop agent run" });
    fireEvent.click(stopA);
    agentRuns = [{ ...run, conversation_id: 2, run_id: 45 }];
    view.rerender(withScope(2));
    expect(stopA).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop agent run" })).toBeEnabled();
    const reject = async () => {
      await act(async () => rejectStop({ message: "Stop was denied", payload: "Do not render extra fields" }));
    };
    if (away) await reject();
    expect(screen.queryByText("Stop was denied")).not.toBeInTheDocument();

    agentRuns = [run];
    view.rerender(withScope(1));
    if (!away) {
      expect(screen.getByRole("button", { name: "Stopping agent run…" })).toBeInTheDocument();
      await reject();
    }
    expect(screen.getAllByText("Stop was denied")).toHaveLength(1);
    expect(screen.queryByText("Do not render extra fields")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toHaveTextContent("Keep the unsent draft");
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    expect(screen.queryByText("Stop was denied")).not.toBeInTheDocument();
    expect(cancelAgentRunMock.mock.calls).toEqual([[44], [44]]);
  });

  it.each(["park only", "finished frame", "finished row"])(
    "distinguishes a budget %s when retiring a Stop request across a keyed pane remount",
    async (source) => {
      const run = {
        run_id: 46, conversation_id: 1, status: "budget_exhausted", model: "fixture",
        started_at: 1000, finished_at: null, error: null, steps: [], steps_loaded: true,
        total_steps: 0, pending_approval: null,
      } satisfies AgentRunView;
      agentRuns = [run];
      let rejectStop!: (reason: unknown) => void;
      cancelAgentRunMock.mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectStop = reject; }));
      const scoped = (show: boolean) => (
        <RunStopScopeProvider>{show ? pane("Keep budget clarification") : null}</RunStopScopeProvider>
      );
      const view = render(scoped(true));
      fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
      expect(screen.getByRole("button", { name: "Stopping agent run…" })).toBeInTheDocument();

      view.rerender(scoped(false));
      if (source === "finished frame") {
        // No mounted ConversationView or useAgentRun consumer: the scope
        // subscriber must retire the token from the discriminant alone.
        const handler = vi.mocked(listen).mock.calls.find(([name]) => name === "agent-run-event")?.[1];
        expect(handler).toBeDefined();
        act(() => handler?.({
          id: 1, event: "agent-run-event",
          payload: { type: "finished", run_id: 46,
            event: { conversation_id: 1, status: "budget_exhausted", final_content: null, error: null } },
        }));
      } else if (source === "finished row") {
        agentRuns = [{ ...run, finished_at: 1001 }];
      }
      view.rerender(scoped(true));

      const stopper = screen.queryByRole("button", { name: "Stopping agent run…" });
      if (source === "park only") expect(stopper).toBeInTheDocument();
      else expect(stopper).not.toBeInTheDocument();
      if (source !== "park only") {
        expect(screen.queryByRole("button", { name: "Stop agent run" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
      }
      await act(async () => rejectStop({ message: "Budget Stop denied" }));
      if (source === "park only") expect(screen.getAllByText("Budget Stop denied")).toHaveLength(1);
      else expect(screen.queryByText("Budget Stop denied")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Message")).toHaveTextContent("Keep budget clarification");
      expect(cancelAgentRunMock).toHaveBeenCalledExactlyOnceWith(46);
    }
  );

  it.each(["running", "paused", "budget_exhausted"])(
    "does not resurrect stale %s controls after a Finished frame arrived outside the keyed pane",
    async (status) => {
      const run = {
        run_id: 47, conversation_id: 1, status: "running", model: "fixture",
        started_at: 1000, finished_at: null, error: null, steps: [], steps_loaded: true,
        total_steps: 0, pending_approval: null,
      } satisfies AgentRunView;
      const withScope = (id: number) => (
        <RunStopScopeProvider>{pane("Keep the witness draft", vi.fn(), id)}</RunStopScopeProvider>
      );
      agentRuns = [run];
      const view = render(withScope(1));
      const oldStop = screen.getByRole("button", { name: "Stop agent run" });
      agentRuns = [{ ...run, conversation_id: 2, run_id: 48 }];
      view.rerender(withScope(2));
      expect(oldStop).not.toBeInTheDocument();
      const handler = vi.mocked(listen).mock.calls.find(([name]) => name === "agent-run-event")?.[1];
      act(() => handler?.({
        id: 1, event: "agent-run-event",
        payload: { type: "finished", run_id: 47,
          event: { conversation_id: 1, status: "budget_exhausted", final_content: null, error: null } },
      }));
      expect(screen.getByRole("button", { name: "Stop agent run" })).toBeEnabled();
      agentRuns = [{ ...run, status }];
      view.rerender(withScope(1));
      for (const name of ["Stop agent run", "Pause", "Resume", "Continue"]) {
        expect(screen.queryByRole("button", { name })).not.toBeInTheDocument();
      }
      expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
      expect(screen.getByLabelText("Message")).toHaveTextContent("Keep the witness draft");
      expect(cancelAgentRunMock).not.toHaveBeenCalled();
    }
  );

  it("removes You/Assistant/model headers, renders right user bubble + bare left assistant with Copy & Retry", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_180_000);
    const writeText = vi.fn(async () => {});
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      conversationMessages = [
        {
          id: 10,
          conversation_id: 1,
          role: "user",
          content: "Explain the thread layout",
          provider_id: null,
          model_name: null,
          created_at: 1_700_000_000,
        },
        {
          id: 11,
          conversation_id: 1,
          role: "assistant",
          content: "Here is the layout summary.",
          provider_id: 1,
          model_name: "gemini-3.6-flash",
          created_at: 1_700_000_060,
        },
      ];

      const { container } = render(pane());

      // No noisy You / Assistant / model_name headers in thread (#9, #14).
      expect(container.querySelector(".nex-message-meta")).toBeNull();
      expect(screen.queryByText("You")).toBeNull();
      expect(screen.queryByText("Assistant")).toBeNull();

      // User message is wrapped in a monochrome bubble; assistant is bare canvas.
      const userArticle = container.querySelector(
        'article[data-message-id="10"]'
      )!;
      expect(userArticle).toHaveClass("nex-message-user");
      expect(userArticle.querySelector(".nex-message-bubble")).not.toBeNull();

      const assistantArticle = container.querySelector(
        'article[data-message-id="11"]'
      )!;
      expect(assistantArticle).toHaveClass("nex-message-assistant");
      expect(assistantArticle.querySelector(".nex-message-bubble")).toBeNull();

      const assistantTime = assistantArticle.querySelector("time");
      expect(assistantTime).toHaveTextContent("2m");
      expect(assistantTime).toHaveAttribute("datetime", "2023-11-14T22:14:20.000Z");
      expect(assistantTime?.getAttribute("title")).toBeTruthy();
      expect(userArticle.querySelector("time")).not.toHaveTextContent("3m");

      // Copy works on user and assistant turns.
      fireEvent.click(
        within(userArticle as HTMLElement).getByRole("button", {
          name: "Copy message",
        })
      );
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("Explain the thread layout")
      );

      fireEvent.click(
        within(assistantArticle as HTMLElement).getByRole("button", {
          name: "Copy message",
        })
      );
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("Here is the layout summary.")
      );

      // Retry / Regenerate re-submits the preceding user prompt.
      fireEvent.click(
        within(assistantArticle as HTMLElement).getByRole("button", {
          name: "Retry",
        })
      );
      await waitFor(() =>
        expect(startAgentRunMock).toHaveBeenCalledWith(
          1,
          "Explain the thread layout",
          "gemini",
          "gemini-3.6-flash",
          null,
          false,
          []
        )
      );
    } finally {
      now.mockRestore();
      delete (window.navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("opens Ctrl+F find-in-thread bar instantly, counts & steps matches, and closes on Escape", () => {
    conversationMessages = [
      {
        id: 20,
        conversation_id: 1,
        role: "user",
        content: "Check alpha token once",
        provider_id: null,
        model_name: null,
        created_at: 1_700_000_000,
      },
      {
        id: 21,
        conversation_id: 1,
        role: "assistant",
        content: "Found alpha and another alpha here.",
        provider_id: 1,
        model_name: "gemini-3.6-flash",
        created_at: 1_700_000_060,
      },
    ];

    render(pane());
    expect(screen.queryByRole("search", { name: "Find in conversation" })).toBeNull();

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const searchBar = screen.getByRole("search", {
      name: "Find in conversation",
    });
    const input = within(searchBar).getByRole("searchbox");
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: "alpha" } });
    expect(within(searchBar).getByRole("status")).toHaveTextContent("1/3");

    fireEvent.click(
      within(searchBar).getByRole("button", { name: "Next match" })
    );
    expect(within(searchBar).getByRole("status")).toHaveTextContent("2/3");

    fireEvent.click(
      within(searchBar).getByRole("button", { name: "Previous match" })
    );
    expect(within(searchBar).getByRole("status")).toHaveTextContent("1/3");

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find in conversation" })).toBeNull();
  });

  it("preserves unsent composer draft and pending promptContext references when retrying an assistant message", async () => {
    conversationMessages = [
      {
        id: 30,
        conversation_id: 1,
        role: "user",
        content: "Summarize the diff",
        provider_id: null,
        model_name: null,
        created_at: 1_700_000_000,
      },
      {
        id: 31,
        conversation_id: 1,
        role: "assistant",
        content: "First summary attempt.",
        provider_id: 1,
        model_name: "gemini-3.6-flash",
        created_at: 1_700_000_060,
      },
    ];

    const setDraftSpy = vi.fn();
    const onDraftAcceptedSpy = vi.fn();
    const promptDraftUpdateSpy = vi.fn();
    const promptDraftStore: ComposerPromptDraftStore = {
      value: {
        workspaceRoot: null,
        explicit: [],
        contexts: [
          {
            label: "src/app.ts",
            reference: {
              selector: { kind: "file", path: "src/app.ts" },
              revision: "rev-1",
            },
          },
        ],
        excluded: [],
      },
      update: promptDraftUpdateSpy,
    };

    const { container } = render(
      <LocaleProvider>
        <ConversationView
          conversationId={1}
          selectedProvider="gemini"
          selectedModel="gemini-3.6-flash"
          models={["gemini-3.6-flash"]}
          onSelectModel={() => {}}
          modelError={null}
          autonomy={autonomyStub()}
          onOpenSettings={() => {}}
          draft="Unsent follow-up draft"
          setDraft={setDraftSpy}
          onDraftAccepted={onDraftAcceptedSpy}
          promptDraft={promptDraftStore}
          workspace={workspaceStub()}
        />
      </LocaleProvider>
    );

    const assistantArticle = container.querySelector(
      'article[data-message-id="31"]'
    ) as HTMLElement;
    fireEvent.click(
      within(assistantArticle).getByRole("button", { name: "Retry" })
    );

    await waitFor(() =>
      expect(startAgentRunMock).toHaveBeenCalledWith(
        1,
        "Summarize the diff",
        "gemini",
        "gemini-3.6-flash",
        null,
        false,
        []
      )
    );
    expect(setDraftSpy).not.toHaveBeenCalled();
    expect(onDraftAcceptedSpy).not.toHaveBeenCalled();
    expect(promptDraftUpdateSpy).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message")).toHaveValue(
      "Unsent follow-up draft"
    );
  });

  it("scopes Ctrl+F to the active/focused pane in Split view and updates matches during live streaming_text", () => {
    conversationMessages = [
      {
        id: 40,
        conversation_id: 1,
        role: "user",
        content: "Needle once",
        provider_id: null,
        model_name: null,
        created_at: 1_700_000_000,
      },
    ];

    const renderSplit = () => (
      <LocaleProvider>
        <div data-testid="primary-pane">
          <ConversationView
            conversationId={1}
            isActive
            selectedProvider="gemini"
            selectedModel="gemini-3.6-flash"
            models={["gemini-3.6-flash"]}
            onSelectModel={() => {}}
            modelError={null}
            autonomy={autonomyStub()}
            onOpenSettings={() => {}}
            draft=""
            setDraft={() => {}}
            workspace={workspaceStub()}
          />
        </div>
        <div data-testid="secondary-pane">
          <ConversationView
            conversationId={2}
            isActive={false}
            selectedProvider="gemini"
            selectedModel="gemini-3.6-flash"
            models={["gemini-3.6-flash"]}
            onSelectModel={() => {}}
            modelError={null}
            autonomy={autonomyStub()}
            onOpenSettings={() => {}}
            draft=""
            setDraft={() => {}}
            workspace={workspaceStub()}
          />
        </div>
      </LocaleProvider>
    );

    const { rerender } = render(renderSplit());
    const primaryPane = screen.getByTestId("primary-pane");
    const secondaryPane = screen.getByTestId("secondary-pane");

    // With focus outside both panes, Ctrl+F opens only in the active (primary) pane.
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const primaryFindBar = within(primaryPane).getByRole("search", {
      name: "Find in conversation",
    });
    expect(primaryFindBar).toBeInTheDocument();
    expect(
      within(secondaryPane).queryByRole("search", {
        name: "Find in conversation",
      })
    ).toBeNull();

    const primaryInput = within(primaryFindBar).getByRole("searchbox");
    expect(primaryInput).toHaveAttribute("type", "text");
    fireEvent.change(primaryInput, { target: { value: "needle" } });
    expect(within(primaryFindBar).getByRole("status")).toHaveTextContent("1/1");

    // Live agent streaming_text increments match count without closing find bar.
    agentRuns = [
      {
        run_id: 105,
        conversation_id: 1,
        status: "running",
        model: "gemini-3.6-flash",
        started_at: 1_700_000_010,
        finished_at: null,
        error: null,
        steps: [],
        steps_loaded: true,
        total_steps: 0,
        pending_approval: null,
        pending_question: null,
        streaming_text: "Streaming a second needle token",
      },
    ];
    rerender(renderSplit());
    expect(within(primaryFindBar).getByRole("status")).toHaveTextContent("1/2");

    // Focusing inside the secondary pane and pressing Ctrl+F opens find ONLY in
    // the secondary pane and closes the primary pane's find bar.
    const secondaryComposer = within(secondaryPane).getByLabelText("Message");
    secondaryComposer.focus();
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    expect(
      within(secondaryPane).getByRole("search", {
        name: "Find in conversation",
      })
    ).toBeInTheDocument();
    expect(
      within(primaryPane).queryByRole("search", {
        name: "Find in conversation",
      })
    ).toBeNull();
  });

  it("keeps Send stably armed while automatic skill matching is pending and allows submitting mid-debounce", async () => {
    const autoSkill: import("../lib/tauri").PromptSkill = {
      name: "animate",
      description: "Animation helper",
      scope: "personal",
      path: "animate/SKILL.md",
      reference: { source_id: "auto-animate", revision: "rev-1" },
      sha256: "hash",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: true,
    };
    listPromptSkillsMock.mockImplementation(async (_id: number, query?: string) =>
      query ? new Promise(() => {}) : [autoSkill]
    );

    const { rerender } = render(pane(""));
    await waitFor(() => expect(listPromptSkillsMock).toHaveBeenCalledTimes(1));

    // Typing triggers pending automatic skill match (140ms debounce + unresolved promise);
    // Send MUST remain stably enabled without flickering disabled.
    rerender(pane("Add a transition"));
    const sendBtn = screen.getByRole("button", { name: "Send message" });
    expect(sendBtn).toBeEnabled();
    expect(sendBtn).toHaveAttribute("data-state", "armed");

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(startAgentRunMock).toHaveBeenCalledWith(
        1,
        "Add a transition",
        "gemini",
        "gemini-3.6-flash",
        null,
        false,
        []
      );
    });
  });

  it("renders a compact dismissible compaction pill that auto-dismisses after 4s and clears immediately on send", async () => {
    const { container, rerender } = render(pane("/compact"));

    // 1. Trigger /compact -> renders .nex-composer-status-pill with Dismiss button.
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    const pill = await screen.findByRole("status");
    expect(pill).toHaveClass("nex-composer-status-pill");
    expect(pill).toHaveTextContent("Context compacted (3 folded, 1 kept).");

    // 2. Manual dismiss button clears it immediately.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(container.querySelector(".nex-composer-status-pill")).toBeNull();

    // 3. Sending a new message clears the pill immediately.
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    await screen.findByText("Context compacted (3 folded, 1 kept).");
    rerender(pane("Next prompt"));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(container.querySelector(".nex-composer-status-pill")).toBeNull()
    );

    // 4. Auto-dismisses after 4 seconds.
    vi.useFakeTimers();
    try {
      rerender(pane("/compact"));
      await act(async () => {
        fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
        await Promise.resolve();
      });
      expect(container.querySelector(".nex-composer-status-pill")).not.toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(4_000);
      });
      expect(container.querySelector(".nex-composer-status-pill")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("live-switches running and paused runs via agentSetMode when access profile changes in the composer", async () => {
    const makeRun = (
      runId: number,
      status: AgentRunView["status"]
    ): AgentRunView => ({
      run_id: runId,
      conversation_id: 1,
      status,
      model: "gemini-3.6-flash",
      started_at: 1000,
      finished_at: status === "completed" ? 1010 : null,
      error: null,
      steps: [],
      steps_loaded: true,
      total_steps: 0,
      pending_approval: null,
    });

    agentRuns = [
      makeRun(11, "running"),
      makeRun(12, "paused"),
      makeRun(13, "completed"),
    ];
    const autonomy = autonomyStub({
      access: {
        profile: "standard",
        fullAccessAcknowledged: true,
        loading: false,
        saving: false,
        error: null,
        reload: vi.fn(async () => {}),
        setProfile: vi.fn(async () => null),
      },
    });

    render(
      <LocaleProvider>
        <ConversationView
          conversationId={1}
          selectedProvider="gemini"
          selectedModel="gemini-3.6-flash"
          models={["gemini-3.6-flash"]}
          onSelectModel={() => {}}
          modelError={null}
          autonomy={autonomy}
          onOpenSettings={() => {}}
          draft=""
          setDraft={() => {}}
          workspace={workspaceStub()}
        />
      </LocaleProvider>
    );

    const accessTrigger = screen.getByRole("button", {
      name: tr("en", "access.label"),
    });
    fireEvent.click(accessTrigger);
    fireEvent.click(await screen.findByRole("radio", { name: "Full access" }));

    await waitFor(() => {
      expect(autonomy.access.setProfile).toHaveBeenCalledWith("full_access");
      expect(agentSetModeMock).toHaveBeenCalledWith(11, "full_autonomous");
      expect(agentSetModeMock).toHaveBeenCalledWith(12, "full_autonomous");
    });
    expect(agentSetModeMock).toHaveBeenCalledTimes(2);
  });
});
