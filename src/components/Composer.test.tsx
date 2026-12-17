//! Composer (#220) — behaviour, accessibility and the two hard gates.
//!
//! jsdom ships no layout and computes no cascade, so these pins
//! cover what jsdom CAN prove, and leave paint to the sheet:
//!
//!   1. BEHAVIOUR  Enter sends, Shift+Enter does not, the send
//!                 button is disabled by every guard that used to
//!                 disable it, attach/remove dispatch, the mode
//!                 pills switch agent mode, and the model picker
//!                 dispatches a selection instead of keeping one.
//!   2. TEACHING   the inline placeholder chips are read out of
//!                 src/lib/shortcuts.ts by id, so a rebound key
//!                 changes the chip with it. The ids are asserted
//!                 to exist — that is what keeps `shortcutKeys`'
//!                 soft failure from going silent.
//!   3. MOTION     the composer's autonomy explainer renders its
//!                 finished sentence instantly (plain text, no JS
//!                 timeline exists in the tree to gate — P7, review
//!                 06 D-15). Plus the reverse check: the global
//!                 gate in src/styles/motion.css still collapses
//!                 every animation already merged.
//!   4. THEME      src/styles/composer.css paints from shadcn
//!                 semantic tokens only, registers no animation
//!                 of its own (the gate is the one stylesheet's
//!                 job), and keeps the composer's reading measure
//!                 equal to the thread's.
//!   5. AGENT      Agent is the mode the pane opens on (R4-02); the
//!      POLICY    attach control is ABSENT there rather than a
//!                 disabled promise, the draft survives the switch
//!                 (a switch is not a send), and the model list —
//!                 a vertical list — opts out of the sliding pill.
//!
//! The paint itself, the hover/selected/focus looks and the
//! before/after screenshots are in the PR body; no timing
//! assertions anywhere (repo policy).

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readRepoFile } from "../test/readRepoFile";

import { SHORTCUTS, shortcutById, shortcutKeys } from "../lib/shortcuts";
import { tr } from "../lib/strings";
import { REDUCED_MOTION_QUERY } from "../lib/useReducedMotion";
import type { AutonomyStore } from "../lib/useAutonomy";
import type { Attachment, PromptSkill } from "../lib/tauri";
import { listPromptSkills, openExternalUrl, previewPromptContext, updatePromptSkill, viewPromptSkill } from "../lib/tauri";
import { type ComposerPromptDraft, useComposerContext } from "../lib/useComposerContext";
import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import type { WorkspaceStore } from "../lib/useWorkspace";
import ComposerAutonomyHint from "./ComposerAutonomyHint";
import Composer, { clampCaretPosition, type ComposerProps } from "./Composer";

const { tauriDragHandlers } = vi.hoisted(() => ({
  tauriDragHandlers: new Set<(event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(
      async (handler: (event: { payload: unknown }) => void) => {
        tauriDragHandlers.add(handler);
        return () => {
          tauriDragHandlers.delete(handler);
        };
      }
    ),
  }),
}));

vi.mock("../lib/tauri", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/tauri")>(),
  listPromptSkills: vi.fn().mockResolvedValue([]),
  openExternalUrl: vi.fn().mockResolvedValue(undefined),
  previewPromptContext: vi.fn(),
  updatePromptSkill: vi.fn(),
  viewPromptSkill: vi.fn(),
}));

// P7 (review 06 D-15): the vendored per-character typing component and
// its timeline dependency left the tree, and with them the file-wide
// tween spy this file used to prove the autonomy explainer starts no
// timeline. The no-timeline property is structural now — no timeline
// library exists to import — so the remaining assertions pin what the
// stylesheet gate still owns (see the REVERSE CHECK at the bottom of
// this file).

/** matchMedia that answers the reduced-motion query, and only that one. */
function mockReducedMotion(matches: boolean): void {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === REDUCED_MOTION_QUERY ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

afterEach(() => {
  cleanup();
  tauriDragHandlers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(listPromptSkills).mockReset().mockResolvedValue([]);
});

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

/** The composer only reads the workspace store through the context row; a
 *  root-less store is the honest default for a send-flow test. */
function workspaceStub(
  overrides: Partial<WorkspaceStore> = {}
): WorkspaceStore {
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
    ...overrides,
  };
}

function attachmentStub(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: 1,
    conversation_id: 1,
    message_id: null,
    file_name: "notes.md",
    file_path: "/tmp/notes.md",
    file_size_bytes: 2048,
    mime_type: "text/markdown",
    ...overrides,
  };
}

// The scene: Agent is the mode the pane opens on (R4-02), so the
// fixture opens there too. Tests that need Chat ask for it by name —
// which keeps every chat-only control's coverage honest instead of
// inheriting it from a default.
function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    draft: "",
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    sending: false,
    agentBusy: false,
    attachmentsBusy: false,
    canSend: false,
    attachments: [],
    onPickFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    agentMode: true,
    onAgentModeChange: vi.fn(),
    autonomy: autonomyStub(),
    selectedModel: "gemini-3.6-flash",
    models: ["gemini-3.6-flash", "gemini-3.1-pro-preview"],
    onSelectModel: vi.fn(),
    modelError: null,
    ready: true,
    onOpenSettings: vi.fn(),
    conversationId: 1,
    contextRevision: "",
    liveRunId: null,
    onStop: vi.fn(),
    workspace: workspaceStub(),
    autoFocusField: false,
    ...overrides,
  };
}

function renderComposer(overrides: Partial<ComposerProps> = {}) {
  const props = composerProps(overrides);
  const view = render(
    <LocaleProvider>
      <Composer {...props} />
    </LocaleProvider>
  );
  return { ...view, props };
}

/** A parent-shaped harness: the composer is controlled, so a mode
 *  switch and a draft only exist through an owner that holds both —
 *  exactly how ConversationView wires it (one draft per pane, one
 *  mode for the composer). Nothing here clears or sends on its own. */
function StatefulComposer({
  overrides = {},
  withPromptContext = false,
}: {
  overrides?: Partial<ComposerProps>;
  withPromptContext?: boolean;
}) {
  const [draft, setDraft] = useState(overrides.draft ?? "");
  const [agentMode, setAgentMode] = useState(overrides.agentMode ?? true);
  const Field = withPromptContext ? ComposerWithContext : Composer;
  return (
    <LocaleProvider>
      <Field
        {...composerProps(overrides)}
        draft={draft}
        onDraftChange={setDraft}
        agentMode={agentMode}
        onAgentModeChange={setAgentMode}
      />
    </LocaleProvider>
  );
}

function ComposerWithContext(props: ComposerProps) {
  const context = useComposerContext(props.conversationId ?? 1, props.workspace.root, props.draft, false);
  return <Composer {...props} promptContext={context} />;
}

describe("composer — context selectors", () => {
  it.each(["file", "folder", "diff", "symbol"])("inserts inline @%s token with Enter on /@%s", async (kind) => {
    const onSubmit = vi.fn();
    const { container } = render(
      <StatefulComposer withPromptContext overrides={{ onSubmit, canSend: true }} />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: `/@${kind}` } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue(`@${kind} `);
    const token = container.querySelector(`[data-token-canonical="@${kind}"]`);
    expect(token).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("uses the keyboard highlight for a partial slash context command and inserts the inline token", async () => {
    const { container } = render(<StatefulComposer withPromptContext />);
    const field = screen.getByRole("textbox", { name: "Message" });
    const draft = "/@f keep this";
    fireEvent.change(field, { target: { value: draft, selectionStart: 3, selectionEnd: 3 } });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("@folder  keep this");
    expect(container.querySelector('[data-token-canonical="@folder"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  const readSkill: PromptSkill = {
    name: "read", description: "Summarize text", scope: "personal", path: "read/SKILL.md",
    reference: { source_id: "read-skill", revision: "revision" }, sha256: "hash", commit: null,
    enabled: true, trusted: true, auto_select: false,
  };

  it("localizes declined skill trust in Russian instead of showing raw English", async () => {
    const untrustedSkill: PromptSkill = { ...readSkill, trusted: false };
    vi.mocked(listPromptSkills).mockResolvedValue([untrustedSkill]);
    vi.mocked(viewPromptSkill).mockResolvedValue({ summary: untrustedSkill, text: "Read Skill contents" });
    vi.mocked(updatePromptSkill).mockRejectedValue({
      kind: "confirmationRequired",
      message: "Skill trust was not confirmed.",
    });
    window.localStorage.setItem(LOCALE_KEY, "ru");
    try {
      render(<StatefulComposer withPromptContext />);
      const field = screen.getByRole("textbox", { name: tr("ru", "conv.messageAria") });
      fireEvent.change(field, { target: { value: "/read" } });
      await screen.findByText("/read");
      fireEvent.keyDown(field, { key: "Enter" });
      const dialog = await screen.findByRole("dialog", { name: "/read" });
      await within(dialog).findByText("Read Skill contents");
      fireEvent.click(within(dialog).getByRole("button", { name: tr("ru", "prompt.trust") }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(tr("ru", "prompt.trustDeclined"));
      expect(within(dialog).queryByText("Skill trust was not confirmed.")).toBeNull();
    } finally {
      window.localStorage.removeItem(LOCALE_KEY);
    }
  });

  it("renders @diff preview inside the sheet preview class without prompt-library clamping", async () => {
    const diffText = [
      "HEAD abcdef1 → working tree",
      "diff --git a/sample/example.rs b/sample/example.rs",
      "index 1111111..2222222 100644",
      "--- a/sample/example.rs",
      "+++ b/sample/example.rs",
      "@@ -1 +1 @@",
      "-fn fixture_value() -> u32 { 1 }",
      "+fn fixture_value() -> u32 { 2 }",
    ].join("\n");
    vi.mocked(previewPromptContext).mockResolvedValue({
      reference: { selector: { kind: "diff", path: null }, revision: "diff-rev" },
      label: "HEAD → working tree",
      text: diffText,
      omitted: false,
    });
    render(<StatefulComposer withPromptContext overrides={{ onReview: vi.fn(async () => true) }} />);
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/review" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", { name: tr("en", "prompt.reviewTitle") });
    const pre = await within(dialog).findByText(/-fn fixture_value\(\)/);
    expect(pre.tagName).toBe("PRE");
    expect(pre).toHaveClass("nex-prompt-sheet-preview");
    expect(pre).not.toHaveClass("nex-prompt-preview");
    expect(pre.textContent).toContain("+fn fixture_value() -> u32 { 2 }");
  });

  it("ignores a delayed skill disable from a previous workspace", async () => {
    const untrustedSkill: PromptSkill = { ...readSkill, trusted: false };
    let finishDisable!: (summary: PromptSkill) => void;
    vi.mocked(listPromptSkills).mockResolvedValue([untrustedSkill]);
    vi.mocked(viewPromptSkill).mockResolvedValue({ summary: untrustedSkill, text: "Read Skill contents" });
    vi.mocked(updatePromptSkill).mockReturnValue(new Promise((resolve) => { finishDisable = resolve; }));

    function WorkspaceSwitchHarness() {
      const [root, setRoot] = useState("/ws-a");
      const [draft, setDraft] = useState("");
      const [saved, setSaved] = useState<ComposerPromptDraft | undefined>(undefined);
      const store = {
        value: saved,
        update: (edit: (current?: ComposerPromptDraft) => ComposerPromptDraft | undefined) => {
          setSaved((current) => {
            const next = edit(current);
            return next && next !== current ? next : current;
          });
        },
      };
      const context = useComposerContext(1, root, draft, false, store);
      return (
        <LocaleProvider>
          <button type="button" onClick={() => setRoot("/ws-b")}>Switch workspace</button>
          <button
            type="button"
            onClick={() =>
              context.includeContext({
                reference: { selector: { kind: "file", path: "keep.txt" }, revision: "keep-rev" },
                label: "keep.txt",
                text: "Kept content",
                omitted: false,
              })
            }
          >
            Stage context
          </button>
          <output data-testid="ctx-count">{context.contexts.length}</output>
          <Composer
            {...composerProps({ workspace: workspaceStub({ root }) })}
            draft={draft}
            onDraftChange={setDraft}
            promptContext={context}
          />
        </LocaleProvider>
      );
    }

    render(<WorkspaceSwitchHarness />);
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/read" } });
    await screen.findByText("/read");
    fireEvent.keyDown(field, { key: "Enter" });
    const dialog = await screen.findByRole("dialog", { name: "/read" });
    await within(dialog).findByText("Read Skill contents");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disable skill" }));

    fireEvent.click(screen.getByRole("button", { name: "Switch workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Stage context" }));
    expect(screen.getByTestId("ctx-count")).toHaveTextContent("1");

    await act(async () => { finishDisable({ ...untrustedSkill, enabled: false }); });
    expect(screen.getByTestId("ctx-count")).toHaveTextContent("1");
  });

  it("waits for skill discovery before submitting a slash token", async () => {
    let discover!: (skills: PromptSkill[]) => void;
    vi.mocked(listPromptSkills).mockReturnValue(new Promise((resolve) => { discover = resolve; }));
    const onSubmit = vi.fn();
    const { container } = render(
      <StatefulComposer withPromptContext overrides={{ canSend: true, onSubmit }} />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/read" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => { discover([readSkill]); });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("/read ");
    expect(container.querySelector('[data-token-canonical="/read"]')).not.toBeNull();
  });

  it.each(["Enter", "Send"])("prioritizes exact slash names when invoked with %s", async (method) => {
    vi.mocked(listPromptSkills).mockResolvedValue([readSkill]);
    const onReview = vi.fn(async () => true);
    const { container } = render(
      <StatefulComposer withPromptContext overrides={{ canSend: true, onReview }} />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/read" } });
    const commands = screen.getByRole("listbox", { name: "Available slash commands" });
    await within(commands).findByText("/read");
    expect(within(commands).getByText("/review")).toBeInTheDocument();
    if (method === "Enter") fireEvent.keyDown(field, { key: "Enter" });
    else fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(field).toHaveValue("/read ");
    expect(container.querySelector('[data-token-canonical="/read"]')).not.toBeNull();
    expect(onReview).not.toHaveBeenCalled();
  });

  it("keeps the keyboard-highlighted slash option in the list viewport", async () => {
    vi.mocked(listPromptSkills).mockResolvedValue([readSkill]);
    render(<StatefulComposer withPromptContext />);
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    fireEvent.change(field, { target: { value: "/" } });
    const list = screen.getByRole("listbox", { name: "Available slash commands" });
    const option = (await within(list).findByText("/read")).closest("button")!;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 120));
    vi.spyOn(option, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 240, 240, 30));
    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(list.scrollTop).toBe(150);
    expect(option).toHaveAttribute("aria-selected", "true");
    expect(field).toHaveAttribute("aria-activedescendant", option.id);
    expect(field).toHaveFocus();
  });

  it("clears inline tokens and staged context along with the text when /clear runs", async () => {
    vi.mocked(listPromptSkills).mockResolvedValue([readSkill]);
    const onSubmit = vi.fn();
    const { container } = render(
      <StatefulComposer withPromptContext overrides={{ onSubmit, canSend: true }} />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/read" } });
    await screen.findByText("/read");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(container.querySelector('[data-token-canonical="/read"]')).not.toBeNull();
    fireEvent.change(field, { target: { value: "/clear" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("");
    expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(0);
    fireEvent.change(field, { target: { value: "Fresh message" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("keeps the draft on Escape and replaces only the partial @ token at the caret with an inline TokenNode", async () => {
    const onSubmit = vi.fn();
    const { container } = render(
      <StatefulComposer withPromptContext overrides={{ onSubmit, canSend: true }} />
    );
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
    const original = "Keep @fi and this";
    field.focus();
    fireEvent.change(field, { target: { value: original, selectionStart: 8, selectionEnd: 8 } });
    expect(screen.getByRole("listbox", { name: "Available context references" })).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Available context references" })).toBeNull();
    expect(field).toHaveValue(original);
    fireEvent.change(field, { target: { value: "Keep @fil and this", selectionStart: 9, selectionEnd: 9 } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("Keep @file  and this");
    expect(container.querySelector('[data-token-canonical="@file"]')).not.toBeNull();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});

describe("composer — send flow", () => {
  it("sends on Enter and never on Shift+Enter", () => {
    const { props } = renderComposer({ draft: "hello", canSend: true });
    const field = screen.getByLabelText("Message");

    fireEvent.keyDown(field, { key: "Enter" });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("dispatches on Enter whatever the readiness, leaving the guard to the caller", () => {
    // Unchanged contract from before this PR: the field always
    // dispatches, and the OWNER of the send decides whether it may
    // happen (`handleSubmit` returns early unless `canSend`). Two
    // guards would be two places to drift apart.
    const { props } = renderComposer({ draft: "", canSend: false });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
  });

  it("reports every draft change upward", () => {
    const { props } = renderComposer();
    fireEvent.change(screen.getByLabelText("Message"), {
      target: { value: "next" },
    });
    expect(props.onDraftChange).toHaveBeenCalledWith("next");
  });

  it("disables send unless the caller says it can send", () => {
    const { rerender, props } = renderComposer({
      draft: "hello",
      canSend: false,
    });
    const send = screen.getByRole("button", { name: /Send/ });
    expect(send).toBeDisabled();
    expect(screen.getByLabelText("Message")).toBeEnabled();

    rerender(
      <LocaleProvider>
        <Composer {...props} canSend />
      </LocaleProvider>
    );
    expect(screen.getByRole("button", { name: /Send/ })).toBeEnabled();
  });

  it("disables the field while a send or an agent run is in flight", () => {
    const { rerender, props } = renderComposer({
      sending: true,
      agentBusy: false,
    });
    const sendingField = screen.getByLabelText("Message");
    expect(sendingField).toHaveAttribute("aria-disabled", "true");
    expect(sendingField).toHaveAttribute("contenteditable", "false");

    rerender(
      <LocaleProvider>
        <Composer {...props} sending={false} agentBusy />
      </LocaleProvider>
    );
    const busyField = screen.getByLabelText("Message");
    expect(busyField).toHaveAttribute("aria-disabled", "true");
    expect(busyField).toHaveAttribute("contenteditable", "false");
  });

  it("marks the send button busy without changing its send name", () => {
    const { rerender, props } = renderComposer({
      sending: true,
      canSend: false,
      agentMode: false,
    });
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("aria-busy", "true");

    rerender(
      <LocaleProvider>
        <Composer
          {...props}
          sending={false}
          agentBusy
          canSend={false}
          agentMode
        />
      </LocaleProvider>
    );
    const running = screen.getByRole("button", { name: "Send message" });
    expect(running).toBeDisabled();
    expect(running).toHaveAttribute("aria-busy", "true");
  });

  it("disables attach while sending or while attachments are loading", () => {
    const { rerender, props } = renderComposer({
      sending: true,
      agentMode: false,
    });
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();

    rerender(
      <LocaleProvider>
        <Composer {...props} sending={false} attachmentsBusy />
      </LocaleProvider>
    );
    const plusBtn = screen.getByRole("button", { name: "Add" });
    expect(plusBtn).toBeEnabled();
    fireEvent.click(plusBtn);
    expect(
      screen.getByRole("menuitem", { name: "Attach files" })
    ).toBeDisabled();

    rerender(
      <LocaleProvider>
        <Composer
          {...props}
          sending={false}
          attachmentsBusy={false}
          agentBusy
        />
      </LocaleProvider>
    );
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
  });

  it("dispatches attach and removal with no arguments the caller does not own", () => {
    const onPickFiles = vi.fn();
    const onRemoveAttachment = vi.fn();
    renderComposer({
      onPickFiles,
      onRemoveAttachment,
      attachments: [attachmentStub()],
      attachmentsBusy: false,
      sending: false,
      agentMode: false,
    });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach files" }));
    expect(onPickFiles).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Remove notes.md" }));
    expect(onRemoveAttachment).toHaveBeenCalledWith(1);
  });

  it("disables attachment removal while a send or attachment work is in flight", () => {
    const { rerender, props } = renderComposer({
      attachments: [attachmentStub()],
      sending: true,
      agentMode: false,
    });
    expect(
      screen.getByRole("button", { name: "Remove notes.md" })
    ).toBeDisabled();

    rerender(
      <LocaleProvider>
        <Composer {...props} sending={false} attachmentsBusy />
      </LocaleProvider>
    );
    expect(
      screen.getByRole("button", { name: "Remove notes.md" })
    ).toBeDisabled();
  });

  it("lists attached files by name and size", () => {
    renderComposer({
      agentMode: false,
      attachments: [
        attachmentStub({ id: 3, file_name: "spec.pdf", file_size_bytes: 4096 }),
      ],
    });
    const list = screen.getByLabelText("Attached files");
    expect(within(list).getByText("spec.pdf")).toBeInTheDocument();
    expect(within(list).getByText("4.1 KB")).toBeInTheDocument();
  });
});

describe("composer — the one action (D2 / R5-07)", () => {
  it("is disabled only when the draft is empty and no run is live", () => {
    const { rerender, props } = renderComposer({ draft: "", canSend: false });
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

    rerender(
      <LocaleProvider>
        <Composer {...props} draft="hello" canSend />
      </LocaleProvider>
    );
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();

    // A live run makes the same button a stop, and a stop is never disabled
    // by an empty draft: that is the whole point of the third state.
    rerender(
      <LocaleProvider>
        <Composer {...props} draft="" canSend={false} liveRunId={7} />
      </LocaleProvider>
    );
    const stop = screen.getByRole("button", { name: "Stop agent run" });
    expect(stop).toBeEnabled();
    expect(stop).toHaveAttribute("data-state", "stop");
    expect(stop.tagName).toBe("BUTTON");
  });

  it("does not submit the draft on release if the held Stop becomes Send", () => {
    const { rerender, props } = renderComposer({ liveRunId: 7, draft: "keep", canSend: true });
    fireEvent.pointerDown(screen.getByRole("button", { name: "Stop agent run" }));
    rerender(<LocaleProvider><Composer {...props} liveRunId={null} /></LocaleProvider>);
    const send = screen.getByRole("button", { name: "Send message" });
    fireEvent.pointerUp(send);
    fireEvent.click(send, { detail: 1 });
    expect(props.onSubmit).not.toHaveBeenCalled();
    fireEvent.pointerDown(send);
    fireEvent.click(send, { detail: 1 });
    expect(props.onSubmit).toHaveBeenCalledOnce();
  });

  it.each(["Enter", "Space", "assistive click"])(
    "keeps a stale pointer press guarded across an independent %s activation",
    (activation) => {
      const { props, rerender } = renderComposer({
        liveRunId: 7,
        draft: "keep",
        canSend: true,
        onClarifyNow: vi.fn(),
      });
      const primary = screen.getByRole("button", { name: "Send clarification" });
      fireEvent.pointerDown(primary, { pointerId: 4, button: 0 });
      rerender(<LocaleProvider><Composer {...props} liveRunId={null} /></LocaleProvider>);
      if (activation === "Enter") fireEvent.keyDown(primary, { key: "Enter" });
      if (activation === "Space") {
        fireEvent.keyDown(primary, { key: " " });
        expect(fireEvent.keyUp(primary, { key: " " })).toBe(true);
      }
      fireEvent.click(primary, { detail: 0 });
      expect(props.onSubmit).toHaveBeenCalledOnce();

      rerender(<LocaleProvider><Composer {...props} draft="" liveRunId={8} /></LocaleProvider>);
      expect(screen.getByRole("button", { name: "Stop agent run" })).toBe(primary);
      fireEvent.pointerUp(primary, { pointerId: 4, button: 0 });
      fireEvent.lostPointerCapture(primary, { pointerId: 4 });
      fireEvent(primary, new PointerEvent("click", { bubbles: true, detail: 1, pointerId: 4 }));
      expect(props.onStop).not.toHaveBeenCalled();

      fireEvent.pointerDown(primary, { pointerId: 4, button: 0 });
      fireEvent.pointerUp(primary, { pointerId: 4, button: 0 });
      fireEvent(primary, new PointerEvent("click", { bubbles: true, detail: 1, pointerId: 4 }));
      expect(props.onStop).toHaveBeenCalledOnce();
    }
  );

  it("rejects held Send after Enter, a complete intervening run, and a new unsent draft", () => {
    const { props, rerender } = renderComposer({
      draft: "First draft",
      canSend: true,
      onClarifyNow: vi.fn(),
    });
    const show = (changes: Partial<ComposerProps>) =>
      rerender(<LocaleProvider><Composer {...props} {...changes} /></LocaleProvider>);
    const primary = screen.getByRole("button", { name: "Send message" });
    const pointer = { pointerId: 4, button: 0 };
    const release = () => {
      fireEvent.pointerUp(primary, pointer);
      fireEvent(primary, new PointerEvent("click", { bubbles: true, detail: 1, ...pointer }));
    };
    fireEvent.pointerDown(primary, pointer);
    fireEvent.keyDown(primary, { key: "Enter" });
    fireEvent.click(primary, { detail: 0 });
    expect(props.onSubmit).toHaveBeenCalledOnce();

    show({ draft: "", canSend: false, liveRunId: 7 });
    expect(screen.getByRole("button", { name: "Stop agent run" })).toBe(primary);
    show({ draft: "Next unfinished draft", canSend: false, liveRunId: 7 });
    expect(screen.getByRole("button", { name: "Send clarification" })).toBe(primary);
    show({ draft: "Next unfinished draft" });
    expect(screen.getByRole("button", { name: "Send message" })).toBe(primary);
    release();
    expect(props.onSubmit).toHaveBeenCalledOnce();
    expect(props.onStop).not.toHaveBeenCalled();
    expect(props.onClarifyNow).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message")).toHaveValue("Next unfinished draft");

    fireEvent.pointerDown(primary, pointer);
    release();
    expect(props.onSubmit).toHaveBeenCalledTimes(2);
  });

  it("invalidates a held pointer on a disabled pulse but not an unrelated commit", () => {
    const { props, rerender } = renderComposer({ draft: "ready", canSend: true });
    const primary = screen.getByRole("button", { name: "Send message" });
    fireEvent.pointerDown(primary);
    rerender(<LocaleProvider><Composer {...props} canSend={false} /></LocaleProvider>);
    expect(primary).toBeDisabled();
    rerender(<LocaleProvider><Composer {...props} /></LocaleProvider>);
    fireEvent.pointerUp(primary);
    fireEvent.click(primary, { detail: 1 }); // Legacy MouseEvent.
    expect(props.onSubmit).not.toHaveBeenCalled();

    fireEvent.pointerDown(primary);
    rerender(<LocaleProvider><Composer {...props} contextRevision="unrelated" /></LocaleProvider>);
    fireEvent.pointerUp(primary);
    fireEvent.click(primary, { detail: 1 });
    expect(props.onSubmit).toHaveBeenCalledOnce();
  });

  it("consumes only the matching pointer record on cancel or click", () => {
    const { props, rerender } = renderComposer({ liveRunId: 7 });
    const primary = screen.getByRole("button", { name: "Stop agent run" });
    fireEvent.pointerDown(primary, { pointerId: 4, button: 0 });
    fireEvent.pointerDown(primary, { pointerId: 9, button: 0 });
    fireEvent.pointerCancel(primary, { pointerId: 9 });
    rerender(<LocaleProvider><Composer {...props} liveRunId={8} /></LocaleProvider>);
    fireEvent.pointerDown(primary, { pointerId: 11, button: 0 });
    fireEvent(primary, new PointerEvent("click", { bubbles: true, detail: 1, pointerId: 11 }));
    expect(props.onStop).toHaveBeenCalledOnce();
    fireEvent(primary, new PointerEvent("click", { bubbles: true, detail: 1, pointerId: 4 }));
    expect(props.onStop).toHaveBeenCalledOnce();
  });

  it("cancels held Space when live Steer becomes Send, without eating fresh or AT activation", () => {
    const { props, rerender } = renderComposer({
      draft: "keep",
      canSend: true,
      liveRunId: 7,
      onClarifyNow: vi.fn(),
    });
    const steer = screen.getByRole("button", { name: "Send clarification" });
    steer.focus();
    expect(fireEvent.keyDown(steer, { key: " " })).toBe(true);
    rerender(
      <LocaleProvider>
        <Composer {...props} liveRunId={null} />
      </LocaleProvider>
    );
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBe(steer);
    const repeatAllowed = fireEvent.keyDown(send, { key: " ", repeat: true });
    // The real browser only emits the detail=0 click if keyup isn't cancelled.
    if (fireEvent.keyUp(send, { key: " " })) fireEvent.click(send);
    expect(props.onSubmit).not.toHaveBeenCalled();
    expect(repeatAllowed).toBe(false);
    expect(props.onClarifyNow).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Message")).toHaveValue("keep");

    expect(fireEvent.keyDown(send, { key: " " })).toBe(true);
    expect(fireEvent.keyUp(send, { key: " " })).toBe(true);
    fireEvent.click(send);
    expect(fireEvent.keyDown(send, { key: "Enter" })).toBe(true);
    fireEvent.click(send);
    expect(fireEvent.keyDown(send, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.keyUp(send, { key: "Enter" });
    fireEvent.click(send); // AT/synthesized activation without a key gesture.
    expect(props.onSubmit).toHaveBeenCalledTimes(3);
  });

  it("cancels Space after a run identity change or focus loss, even with the same action", () => {
    const { props, rerender } = renderComposer({ liveRunId: 7 });
    const stop = screen.getByRole("button", { name: "Stop agent run" });
    stop.focus();
    fireEvent.keyDown(stop, { key: " " });
    rerender(
      <LocaleProvider>
        <Composer {...props} liveRunId={8} />
      </LocaleProvider>
    );
    expect(screen.getByRole("button", { name: "Stop agent run" })).toBe(stop);
    expect(fireEvent.keyUp(stop, { key: " " })).toBe(false);
    fireEvent.keyDown(stop, { key: " " });
    screen.getByRole("button", { name: "Add" }).focus();
    stop.focus();
    expect(fireEvent.keyUp(stop, { key: " " })).toBe(false);
    expect(props.onStop).not.toHaveBeenCalled();
    fireEvent.keyDown(stop, { key: " " });
    expect(fireEvent.keyUp(stop, { key: " " })).toBe(true);
    fireEvent.click(stop);
    expect(props.onStop).toHaveBeenCalledOnce();
  });

  it("swaps the arrow for the square, and dispatches stop instead of send", () => {
    const onStop = vi.fn();
    const { rerender, props } = renderComposer({
      draft: "hello",
      canSend: true,
      liveRunId: 7,
      onStop,
    });
    const stop = screen.getByRole("button", { name: "Stop agent run" });
    expect(stop).toHaveAttribute("data-state", "stop");
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(props.onSubmit).not.toHaveBeenCalled();

    rerender(
      <LocaleProvider>
        <Composer {...props} liveRunId={null} onStop={onStop} />
      </LocaleProvider>
    );
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toHaveAttribute("data-state", "armed");
    fireEvent.click(send);
    expect(props.onSubmit).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("paints a plate in all three states, and only the plate and glyph change", () => {
    // R6-01: the arrow used to hang on the composer's own background — the
    // Round 5 finding. One geometry, three paints: idle is the muted plate,
    // armed and stop are the light one, and stop's glyph is filled.
    const { rerender, props } = renderComposer({ draft: "", canSend: false });
    const idle = screen.getByRole("button", { name: "Send message" });
    expect(idle).toHaveAttribute("data-state", "idle");
    expect(idle).toBeDisabled();
    expect(idle.className).toContain("bg-secondary");

    rerender(
      <LocaleProvider>
        <Composer {...props} draft="hello" canSend />
      </LocaleProvider>
    );
    const armed = screen.getByRole("button", { name: "Send message" });
    expect(armed).toHaveAttribute("data-state", "armed");
    expect(armed.className).toContain("bg-primary");
    expect(armed.className).not.toContain("bg-secondary");

    rerender(
      <LocaleProvider>
        <Composer {...props} draft="hello" canSend liveRunId={7} />
      </LocaleProvider>
    );
    const stop = screen.getByRole("button", { name: "Stop agent run" });
    expect(stop).toHaveAttribute("data-state", "stop");
    expect(stop.className).toContain("bg-primary");
    // The stop square is the one filled glyph in the composer; the arrow
    // beside it is a stroke glyph. Filled = no `fill="none"`.
    const glyph = stop.querySelector("svg");
    expect(glyph).not.toBeNull();
    expect(glyph).not.toHaveAttribute("fill", "none");
    expect(glyph).toHaveAttribute("fill", "currentColor");
  });

  it("never sends on Enter while a run is live", () => {
    const { props } = renderComposer({
      draft: "next message",
      canSend: false,
      liveRunId: 7,
    });
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(props.onSubmit).not.toHaveBeenCalled();
  });
});

describe("composer — context ring placement (D4 / Stage 13 UI-PR 6)", () => {
  it("puts the ring (wrapped in Tooltip) before the model trigger in one trailing group", () => {
    const { container } = renderComposer();
    const trailing = container.querySelector(".nex-composer-bar-trailing");
    expect(trailing).not.toBeNull();

    const autonomy = screen.getByRole("button", { name: "Access profile" });
    const ring = screen.getByRole("button", { name: "Context window: n/a" });
    const model = screen.getByRole("button", { name: "Agent mode and model" });
    const send = screen.getByRole("button", { name: "Send message" });

    // Trigger-anchored popovers sit inside non-scaling static PopoverAnchor wrappers (#31);
    // ContextRing is a direct Overview Panel trigger wrapped in a Tooltip.
    const autonomySlot = autonomy.closest('[data-slot="popover-anchor"]');
    const ringSlot = ring.closest(".nex-tooltip-wrap");
    const modelSlot = model.closest('[data-slot="popover-anchor"]');
    expect(autonomySlot).not.toBeNull();
    expect(ringSlot).not.toBeNull();
    expect(modelSlot).not.toBeNull();

    expect([...trailing!.children]).toEqual([
      autonomySlot,
      ringSlot,
      modelSlot,
      send,
    ]);

    // Reference order in the row: ring → model → Send.
    expect(
      ring.compareDocumentPosition(model) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      model.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("keeps the same order in Chat mode, where autonomy is absent", () => {
    const { container } = renderComposer({ agentMode: false });
    const trailing = container.querySelector(".nex-composer-bar-trailing");
    expect(trailing).not.toBeNull();

    const ring = screen.getByRole("button", { name: "Context window: n/a" });
    const model = screen.getByRole("button", { name: "Agent mode and model" });
    const send = screen.getByRole("button", { name: "Send message" });
    expect([...trailing!.children]).toEqual([
      ring.closest(".nex-tooltip-wrap"),
      model.closest('[data-slot="popover-anchor"]'),
      send,
    ]);
  });
});

describe("composer — modes (Stage 13 #10 / #26)", () => {
  it("opens in Agent mode without Chat|Agent toolbar pills and renders mode icon on Access trigger", () => {
    renderComposer();
    expect(
      screen.queryByRole("radiogroup", { name: "Agent mode" })
    ).toBeNull();
    const accessBtn = screen.getByRole("button", { name: "Access profile" });
    expect(accessBtn).toHaveTextContent("Auto-approve safe");
    // Mode icon replaces the retired bullet dot (#10, #26).
    expect(accessBtn.querySelector(".nex-composer-autonomy-dot")).toBeNull();
    expect(accessBtn.querySelector("svg")).not.toBeNull();
    expect(
      screen.queryByRole("radiogroup", { name: "Access profile" })
    ).not.toBeInTheDocument();
  });

  it("keeps the typed draft through a /chat → /agent round trip via slash menu, and sends nothing", () => {
    const onSubmit = vi.fn();
    render(
      <StatefulComposer
        overrides={{ draft: "half a thought", canSend: true, onSubmit }}
      />
    );
    const field = screen.getByLabelText("Message");
    expect(field).toHaveValue("half a thought");
    expect(field).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
    fireEvent.click(screen.getByRole("option", { name: /\/chat/ }));
    expect(field).toHaveValue("half a thought");
    expect(screen.queryByRole("button", { name: "Access profile" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
    fireEvent.click(screen.getByRole("option", { name: /\/agent/ }));
    expect(field).toHaveValue("half a thought");
    expect(
      screen.getByRole("button", { name: "Access profile" })
    ).toBeInTheDocument();

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows mode icons for all three access profiles in monochrome without orange warning tint", () => {
    for (const profile of ["supervised", "standard", "full_access"] as const) {
      const { unmount } = renderComposer({
        agentMode: true,
        autonomy: autonomyStub({
          access: {
            profile,
            loading: false,
            saving: false,
            error: null,
            reload: vi.fn(async () => {}),
            setProfile: vi.fn(async () => null),
          },
        }),
      });
      const trigger = screen.getByRole("button", { name: "Access profile" });
      expect(trigger.querySelector(".nex-composer-autonomy-dot")).toBeNull();
      expect(trigger.querySelectorAll("svg").length).toBeGreaterThanOrEqual(2);
      expect(trigger).not.toHaveClass("is-full-access");
      unmount();
    }
  });

  it("switches agent mode via /chat and /agent slash commands", () => {
    const onAgentModeChange = vi.fn();
    renderComposer({ onAgentModeChange, agentMode: false });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
    fireEvent.click(screen.getByRole("option", { name: /\/agent/ }));
    expect(onAgentModeChange).toHaveBeenCalledWith(true);
  });

  it("shows the access profile trigger in agent mode only, opens choices without legacy autonomy", () => {
    const { rerender, props } = renderComposer({ agentMode: false });
    expect(
      screen.queryByRole("button", { name: "Access profile" })
    ).not.toBeInTheDocument();

    rerender(
      <LocaleProvider>
        <Composer {...props} agentMode />
      </LocaleProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "Access profile" }));
    const profileGroup = screen.getByRole("radiogroup", {
      name: "Access profile",
    });
    expect(
      within(profileGroup).getByRole("radio", { name: "Auto-approve safe" })
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(profileGroup).getByRole("radio", { name: "Ask permissions" })
    ).toBeInTheDocument();
    expect(
      within(profileGroup).getByRole("radio", { name: "Full access" })
    ).toBeInTheDocument();
    // Duplicated legacy autonomy section is removed from the Composer popover.
    expect(
      screen.queryByRole("radiogroup", { name: "Autonomy mode" })
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Legacy autonomy")).not.toBeInTheDocument();
  });

  it("dispatches access profile changes from the store's own value", () => {
    const setProfile = vi.fn(async () => null);
    const autonomy = autonomyStub({
      access: {
        profile: "standard",
        loading: false,
        saving: false,
        error: null,
        reload: vi.fn(async () => {}),
        setProfile,
      },
    });
    renderComposer({ agentMode: true, autonomy });
    fireEvent.click(screen.getByRole("button", { name: "Access profile" }));
    fireEvent.click(screen.getByRole("radio", { name: "Ask permissions" }));
    expect(setProfile).toHaveBeenCalledWith("supervised");
  });

  it("keeps the access profile explainer's text in step with the store's profile", () => {
    mockReducedMotion(true);
    const autonomy = autonomyStub({
      access: {
        profile: "full_access",
        fullAccessAcknowledged: true,
        loading: false,
        saving: false,
        error: null,
        reload: vi.fn(async () => {}),
        setProfile: vi.fn(async () => null),
      },
    });
    const { rerender, props } = renderComposer({ agentMode: true, autonomy });
    fireEvent.click(screen.getByRole("button", { name: "Access profile" }));
    expect(
      screen.getByText(tr("en", "access.hint.full_access"))
    ).toBeInTheDocument();

    autonomy.access.profile = "supervised";
    rerender(
      <LocaleProvider>
        <Composer {...props} autonomy={autonomy} />
      </LocaleProvider>
    );
    expect(
      screen.getByText(tr("en", "access.hint.supervised"))
    ).toBeInTheDocument();
  });
});

describe("composer — attachment policy (R4-02 / G-20)", () => {
  it("renders the attach control in both Chat and Agent modes", () => {
    const { rerender, props } = renderComposer();
    const plusBtn = screen.getByRole("button", { name: "Add" });
    expect(plusBtn).toBeInTheDocument();
    fireEvent.click(plusBtn);
    expect(
      screen.getByRole("menuitem", { name: "Attach files" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Commands/ })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Mentions/ })
    ).toBeInTheDocument();

    rerender(
      <LocaleProvider>
        <Composer {...props} agentMode={false} />
      </LocaleProvider>
    );
    expect(
      screen.getByRole("menuitem", { name: "Attach files" })
    ).toBeInTheDocument();
  });

  it("shows managed draft attachments and the attach action in Agent mode", () => {
    renderComposer({ attachments: [attachmentStub()] });
    expect(screen.getByLabelText("Attached files")).toBeInTheDocument();
    expect(screen.getByText("notes.md")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("menuitem", { name: "Attach files" })).toBeEnabled();
  });

  it("keeps attachment-bearing live drafts visible and blocks text-only live actions", () => {
    const onClarifyNow = vi.fn();
    const onQueuePrompt = vi.fn();
    const onStop = vi.fn();
    renderComposer({
      attachments: [attachmentStub({ availability: "missing" })],
      draft: "next task",
      liveRunId: 4,
      onClarifyNow,
      onQueuePrompt,
      onStop,
    });
    expect(screen.getByText("Missing")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clarify now" })).toBeNull();
    // Primary button stays Stop while attachments block live steering.
    const stopBtn = screen.getByRole("button", { name: "Stop agent run" });
    expect(stopBtn).toHaveAttribute("data-state", "stop");
    expect(screen.getByRole("button", { name: "Queue" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Attachments stay in this draft");
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(onClarifyNow).not.toHaveBeenCalled();
    expect(onQueuePrompt).not.toHaveBeenCalled();
    expect(screen.getByText("notes.md")).toBeInTheDocument();
  });

});

describe("composer — model picker (R6-02)", () => {
  const trigger = () =>
    screen.getByRole("button", { name: "Agent mode and model" });
  const openPicker = () => fireEvent.click(trigger());
  const list = () => screen.getByRole("listbox", { name: "Model" });
  const search = () => screen.getByRole("searchbox", { name: "Search models" });

  it("shows the store's model and opens a real listbox with the provider's models", () => {
    renderComposer({ selectedModel: "gemini-3.6-flash" });
    expect(trigger()).toHaveTextContent("gemini-3.6-flash");

    openPicker();
    const options = within(list()).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "gemini-3.6-flash",
      "gemini-3.1-pro-preview",
    ]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(options[1]).toHaveAttribute("aria-selected", "false");
    // The selected row carries the one check; the other row does not.
    expect(
      options[0]?.querySelector(".nex-composer-model-option-check")
    ).not.toBeNull();
    expect(
      options[1]?.querySelector(".nex-composer-model-option-check")
    ).toBeNull();
  });

  it("lets the trigger shrink on a narrow card, so the label truncates before Send leaves", () => {
    // F5 defect (visual QA, frame 09-narrow-900): at 900px in split view the
    // wrapped trailing line overflowed its card — the trigger held its full
    // mono measure, the id ran past the card edge, and the chevron and Send
    // were pushed out of view. The shrink can only live on the className:
    // the vendored base string ships `shrink-0` (ui/button.tsx) and
    // composer.css is `layer(base)`, which cannot outrank a utility.
    renderComposer({ selectedModel: "nvidia/nemotron-3-ultra-550b-a55b" });
    const picker = trigger();
    // tailwind-merge must have EVICTED the base's bare `shrink-0` for this
    // later `shrink` — both present is the pre-fix state, and `shrink-0`
    // wins in the layer order, returning the overflow.
    expect(picker).toHaveClass("shrink");
    expect(picker).not.toHaveClass("shrink-0");
    // The svg-scoped variant stays: the chevron itself must not compress.
    expect(picker.className).toContain("[&_svg]:shrink-0");
    // …and the label inside carries the truncation contract that makes the
    // shrink honest (ellipsis, never paint-over — pinned on the sheet in
    // "composer sheet — theme linkage" below).
    expect(picker.querySelector(".nex-composer-model-name")).not.toBeNull();
  });

  it("filters the list as the query is typed, case-insensitively", () => {
    renderComposer();
    openPicker();
    expect(search()).toHaveFocus();

    fireEvent.change(search(), { target: { value: "PRO" } });
    const options = within(list()).getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]).toHaveTextContent("gemini-3.1-pro-preview");
  });

  it("distinguishes an empty catalog from an empty search", () => {
    renderComposer({ models: [] });
    openPicker();
    expect(screen.getByText("No models configured")).toBeInTheDocument();
    // Nothing to search when there is nothing to list.
    expect(
      screen.queryByRole("searchbox", { name: "Search models" })
    ).toBeNull();
  });

  it("says the search matched nothing without claiming the catalog is empty", () => {
    renderComposer();
    openPicker();
    fireEvent.change(search(), { target: { value: "no such model" } });
    expect(screen.getByText("No models match your search")).toBeInTheDocument();
    expect(screen.queryByText("No models configured")).toBeNull();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("moves the active row with the arrow keys and Home/End", () => {
    renderComposer({ models: ["a-model", "b-model", "c-model"] });
    openPicker();
    const options = within(list()).getAllByRole("option");
    expect(search()).toHaveAttribute("aria-activedescendant", options[0]!.id);

    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(search()).toHaveAttribute("aria-activedescendant", options[1]!.id);
    expect(options[1]).toHaveAttribute("data-active", "true");

    fireEvent.keyDown(search(), { key: "End" });
    expect(search()).toHaveAttribute("aria-activedescendant", options[2]!.id);

    fireEvent.keyDown(search(), { key: "ArrowDown" });
    // Wraps, so the list never traps the cursor at an edge.
    expect(search()).toHaveAttribute("aria-activedescendant", options[0]!.id);

    fireEvent.keyDown(search(), { key: "Home" });
    expect(search()).toHaveAttribute("aria-activedescendant", options[0]!.id);
    fireEvent.keyDown(search(), { key: "ArrowUp" });
    expect(search()).toHaveAttribute("aria-activedescendant", options[2]!.id);
  });

  it("picks the active row on Enter and closes", async () => {
    const onSelectModel = vi.fn();
    renderComposer({ onSelectModel });
    openPicker();
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    fireEvent.keyDown(search(), { key: "Enter" });

    expect(onSelectModel).toHaveBeenCalledWith("gemini-3.1-pro-preview");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("closes on Escape without picking", async () => {
    const onSelectModel = vi.fn();
    renderComposer({ onSelectModel });
    openPicker();
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(onSelectModel).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
  });

  it("dispatches the clicked model and keeps no copy of the selection", () => {
    const onSelectModel = vi.fn();
    renderComposer({ onSelectModel });
    openPicker();
    fireEvent.click(
      screen.getByRole("option", { name: "gemini-3.1-pro-preview" })
    );

    expect(onSelectModel).toHaveBeenCalledWith("gemini-3.1-pro-preview");
    expect(trigger()).toHaveTextContent("gemini-3.6-flash");
  });

  it("says so plainly when no model is selected", () => {
    renderComposer({ selectedModel: null, models: [] });
    expect(trigger()).toHaveTextContent("No model selected");
  });

  it("renders a long id in full and keeps it as the trigger's title", () => {
    // Phase C round 4: the 220px cap cut this id to `nvidia/nemotron-3-super-…`
    // at both proof sizes, and the cut part is the VARIANT — the only part
    // that identifies the model. The label node's text is the whole id now;
    // the sheet's measure (asserted below) is what keeps it on one line.
    const id = "nvidia/nemotron-3-super-120b-a12b";
    renderComposer({ selectedModel: id });
    const label = trigger().querySelector(".nex-composer-model-name");

    expect(label).not.toBeNull();
    expect(label!.textContent).toBe(id);
    // The full id is also the hover read AND the accessible description, so
    // even a shrunken box never leaves AT with the elided string.
    expect(trigger()).toHaveAttribute("title", id);
  });

  it("falls back to the explanatory title only when there is no id to carry", () => {
    renderComposer({ selectedModel: null, models: [] });
    expect(trigger()).toHaveAttribute("title", "Model used for new messages");
  });

  it("surfaces a model-selection failure inside the picker", () => {
    renderComposer({ modelError: "provider unreachable" });
    openPicker();
    expect(screen.getByRole("alert")).toHaveTextContent("provider unreachable");
  });

  it("offers provider settings from the picker", () => {
    const onOpenSettings = vi.fn();
    renderComposer({ onOpenSettings });
    openPicker();
    fireEvent.click(screen.getByRole("button", { name: "Provider settings" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });

  it("truncates long model ids cleanly on a single line with title attribute", () => {
    const sheet = readRepoFile("src/styles/composer.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const menu =
      /\.nex-composer-model-menu\s*\{([\s\S]*?)\n\}/.exec(sheet)?.[1] ?? "";
    expect(menu).toContain("overflow-x: hidden");

    const listBlock =
      /\.nex-composer-model-list\s*\{([\s\S]*?)\n\}/.exec(sheet)?.[1] ?? "";
    expect(listBlock).toContain("overflow-x: hidden");
    expect(listBlock).toContain("flex-direction: column");

    const option =
      /\.nex-composer-model-option-name\s*\{([\s\S]*?)\n\}/.exec(sheet)?.[1] ??
      "";
    expect(option).toContain("overflow: hidden");
    expect(option).toContain("text-overflow: ellipsis");
    expect(option).toContain("white-space: nowrap");

    // No `.nex-seg` re-point survives: the list is a plain listbox now, so
    // the primitive's inline-grid root cannot come back through this hook.
    expect(sheet).not.toMatch(/\.nex-composer-model-list\.nex-seg/);

    const longId = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free";
    renderComposer({ selectedModel: longId, models: [longId] });
    openPicker();
    const label = within(list())
      .getByRole("option")
      .querySelector(".nex-composer-model-option-name");
    expect(label).toHaveAttribute("title", longId);
  });
});

describe("composer — hint row", () => {
  it("says nothing under a composer that can send", () => {
    // The hint row is reserved for the case where it is ACTIONABLE. "Enter
    // to send" restated what the field does and sat under every screen; a
    // ready composer now ends at its own border.
    renderComposer({ ready: true });
    expect(document.querySelector(".nex-composer-hint")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open Settings" })
    ).not.toBeInTheDocument();
  });

  it("offers Settings when no provider or model is configured", () => {
    const onOpenSettings = vi.fn();
    renderComposer({
      ready: false,
      selectedModel: null,
      models: [],
      onOpenSettings,
    });
    expect(
      screen.getByText(
        "Choose a provider and model in Settings to send messages."
      )
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalled();
  });
});

describe("composer — no teaching line (D-03)", () => {
  // D-03 rejects the composer that opens with a row of teaching chips under
  // the field: "без наложений placeholder/подсказок/чипов". The row was the
  // pattern the brief calls teach chips, and it spent a line of the app's
  // most-used surface on two keyboard shortcuts the help dialog already
  // documents. What replaces it is nothing — the placeholder is the
  // affordance, and it is enough.

  it("renders no chip row in either mode, empty or filled", () => {
    for (const agentMode of [true, false]) {
      for (const draft of ["", "already typing"]) {
        const { unmount } = renderComposer({ agentMode, draft });
        expect(document.querySelector(".nex-composer-teach")).toBeNull();
        unmount();
      }
    }
  });

  it("keeps the native placeholder visible as the field's affordance, not as its name", () => {
    renderComposer();
    const field = screen.getByLabelText("Message");
    // The placeholder says what to do (Phase C round 4: a bare noun read as
    // a form label, not as an invitation to type)…
    expect(field).toHaveAttribute(
      "placeholder",
      "Ask anything, or describe a task"
    );
    // …and the accessible name stays the short noun, deliberately different:
    // a name names the control, it is not the instruction repeated.
    expect(field).toHaveAttribute("aria-label", "Message");
    expect(field.getAttribute("placeholder")).not.toBe(
      field.getAttribute("aria-label")
    );
  });

  it("keeps the shortcut registry as the one source for the help dialog", () => {
    // The chips are gone, but the registry they read from still owns the
    // keys — the shortcuts dialog renders from it, so a rebound key has one
    // place to change.
    expect(shortcutById("palette.toggle")).toBeDefined();
    expect(shortcutById("help.show-shortcuts")).toBeDefined();
    expect(shortcutKeys("no.such.shortcut")).toEqual([]);
    expect(SHORTCUTS.some((entry) => entry.id === "no.such.shortcut")).toBe(
      false
    );
  });
});

describe("composer — the field the user types in (Phase C round 2)", () => {
  // WHY THIS EXISTS. The composer shipped with its field present in the
  // DOM but visually absent on screen: the teaching legend was an opaque
  // `--card` overlay on the placeholder's line, the textarea has no chrome
  // of its own, and an empty composer therefore read as a stack of chrome
  // with no input. The behavioural tests here passed anyway, because jsdom
  // has no paint. So these pin the DOM contract (an editable, focusable
  // field with a placeholder, in BOTH modes) and the sheet contract that
  // keeps the placeholder uncovered.

  it("renders an editable, focusable field with its placeholder in Agent and in Chat", () => {
    for (const agentMode of [true, false]) {
      const { unmount, props } = renderComposer({ agentMode });
      const field = screen.getByLabelText("Message");

      // The element itself: Lexical contenteditable textbox, editable, focusable, named.
      expect(field).toHaveAttribute("role", "textbox");
      expect(field).toHaveAttribute("data-composer-input", "true");
      expect(field).toHaveAttribute("contenteditable", "true");
      expect(field).not.toHaveAttribute("aria-disabled", "true");
      expect(field).toHaveAttribute(
        "placeholder",
        "Ask anything, or describe a task"
      );
      (field as HTMLTextAreaElement).focus();
      expect(field).toHaveFocus();

      // …and it takes text.
      fireEvent.change(field, { target: { value: "first message" } });
      expect(props.onDraftChange).toHaveBeenCalledWith("first message");

      unmount();
    }
  });

  it("keeps the field typeable in the narrowest proof window (1024×720)", () => {
    // jsdom renders no layout, so the width half is a statement about the
    // sheet: composer.css declares NO media query, so no breakpoint can
    // drop the field at a narrower window. The runtime half proves the
    // state path — the field exists and dispatches at that window size.
    const sheet = readRepoFile("src/styles/composer.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    expect(sheet).not.toContain("@media");

    const width = window.innerWidth;
    const height = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 720,
    });
    try {
      const { props } = renderComposer({ agentMode: true });
      const field = screen.getByLabelText("Message");
      expect(field).toBeEnabled();
      expect(field).toHaveAttribute(
        "placeholder",
        "Ask anything, or describe a task"
      );
      fireEvent.change(field, { target: { value: "at 1024" } });
      expect(props.onDraftChange).toHaveBeenCalledWith("at 1024");
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: width,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: height,
      });
    }
  });

  it("keeps the field's own box empty apart from the field", () => {
    // Nothing may sit on the placeholder's line. With the chip row gone the
    // box holds the textarea and nothing else, which is the strongest
    // version of the same contract.
    renderComposer();
    const field = screen.getByLabelText("Message");
    const box = field.parentElement!;
    expect(box).toHaveClass("nex-composer-field");
    expect(box.firstElementChild).toBe(field);
    expect(box.children).toHaveLength(1);
  });
});

describe("composer — the field's affordance (Phase C round 4)", () => {
  // WHY THIS EXISTS. The field has no chrome of its own: the shell is the
  // control, so the placeholder is the ONLY thing that says where typing
  // begins. It said "Message" — a bare noun, which reads as a form label
  // above the caret, not as an invitation. It is a sentence now, and the
  // accessible name is deliberately NOT that sentence.

  it("instructs in the placeholder while the accessible name stays a noun", () => {
    renderComposer();
    const field = screen.getByLabelText("Message");
    const placeholder = field.getAttribute("placeholder") ?? "";

    // A sentence that says what to do.
    expect(placeholder).toBe("Ask anything, or describe a task");
    expect(placeholder.trim().split(/\s+/).length).toBeGreaterThanOrEqual(4);

    // The name is the control's name, not the instruction: repeating the
    // sentence as the name makes AT announce it twice, and a sentence read
    // as a label is noise. This is the assertion that keeps the two apart.
    expect(field).toHaveAttribute("aria-label", "Message");
    expect(placeholder).not.toBe(field.getAttribute("aria-label"));

    // Short enough for the field's single line at the narrowest proof
    // window: the card is 760px at 1024 and the shell's inset leaves 726px,
    // so a 48-character ceiling cannot wrap (~350px at 0.9375rem).
    expect(placeholder.length).toBeLessThanOrEqual(48);
  });

  it("ships the same contract in both locales", () => {
    for (const locale of ["en", "ru"] as const) {
      const placeholder = tr(locale, "conv.messagePlaceholder");
      const name = tr(locale, "conv.messageAria");
      expect(placeholder.trim().split(/\s+/).length).toBeGreaterThanOrEqual(4);
      expect(placeholder.length).toBeLessThanOrEqual(48);
      expect(placeholder).not.toBe(name);
      // The bare nouns that shipped before are gone from both tables.
      expect(placeholder).not.toBe("Message");
      expect(placeholder).not.toBe("Сообщение");
    }
    // The RU sentence is the translated instruction, not a transliteration.
    expect(tr("ru", "conv.messagePlaceholder")).toBe(
      "Спросите что угодно или опишите задачу"
    );
  });
});

describe("composer — Send's three states (R6-01)", () => {
  // The states are compared as TOKENS, not by eye. `ui/button` ships the
  // theme's disabled recipe as a full 1px hairline (`disabled:border-border`),
  // and a hairline is secondary-button grammar: on an empty draft Send read
  // as an enabled secondary action. The composer replaces that one utility
  // on the className (it cannot be done from composer.css — that sheet is
  // `layer(base)`, and a Tailwind utility outranks it at any specificity).
  //
  // R6-01: idle is no longer unfilled — the arrow used to hang on the
  // composer's own background. It sits on the muted plate now; the light
  // plate is armed and stop, and stop swaps the arrow for a filled square.
  const BORDER_TOKENS = ["border-transparent", "border-border"] as const;
  const SURFACE_TOKENS = [
    "bg-transparent",
    "bg-primary",
    "bg-secondary",
  ] as const;
  const LABEL_TOKENS = [
    "text-muted-foreground",
    "text-primary-foreground",
  ] as const;

  /** The token that actually paints one property in one state, resolved the
   *  way the browser resolves it: `disabled:` utilities apply only while the
   *  button is disabled, other variants (`hover:`, `focus-visible:`) are
   *  different states and are ignored, and within a state the last class of
   *  the group wins — tailwind-merge has already resolved the rest. */
  function paintToken(
    className: string,
    disabled: boolean,
    tokens: readonly string[]
  ): string {
    let found = "";
    for (const cls of className.split(/\s+/)) {
      const disabledOnly = cls.startsWith("disabled:");
      if (cls.includes(":") && !disabledOnly) continue;
      const bare = disabledOnly ? cls.slice("disabled:".length) : cls;
      if (!tokens.includes(bare)) continue;
      if (disabledOnly && !disabled) continue;
      found = bare;
    }
    return found;
  }

  function paint(className: string, disabled: boolean) {
    return {
      border: paintToken(className, disabled, BORDER_TOKENS),
      surface: paintToken(className, disabled, SURFACE_TOKENS),
      label: paintToken(className, disabled, LABEL_TOKENS),
    };
  }

  it("paints the muted plate on an empty draft, and the light fill when armed", () => {
    const { rerender, props } = renderComposer({ draft: "", canSend: false });
    const unarmed = screen.getByRole("button", { name: /Send/ });
    expect(unarmed).toBeDisabled();

    // THE MERGE: the variant's hairline is replaced, not stacked.
    const classes = unarmed.className.split(/\s+/);
    expect(classes).toContain("disabled:border-transparent");
    expect(classes).not.toContain("disabled:border-border");

    const unarmedPaint = paint(unarmed.className, true);
    expect(unarmedPaint).toEqual({
      // No boundary, the muted plate, the theme's quiet text tier.
      border: "border-transparent",
      surface: "bg-secondary",
      label: "text-muted-foreground",
    });

    rerender(
      <LocaleProvider>
        <Composer {...props} draft="ready" canSend />
      </LocaleProvider>
    );
    const armed = screen.getByRole("button", { name: /Send/ });
    expect(armed).toBeEnabled();

    const armedPaint = paint(armed.className, false);
    expect(armedPaint).toEqual({
      // The light fill and its own dark label (16.08:1 on --primary).
      border: "border-transparent",
      surface: "bg-primary",
      label: "text-primary-foreground",
    });

    // Different tokens on both axes that carry the read…
    expect(armedPaint.surface).not.toBe(unarmedPaint.surface);
    expect(armedPaint.label).not.toBe(unarmedPaint.label);
    // …and no control boundary in either state.
    expect(armedPaint.border).toBe("border-transparent");
    expect(unarmedPaint.border).toBe("border-transparent");
  });
});

describe("composer — reduced-motion gate (plain-text explainer)", () => {
  it("renders the finished sentence instantly", () => {
    mockReducedMotion(true);
    render(
      <LocaleProvider>
        <ComposerAutonomyHint
          mode="semi_autonomous"
          text="Semi-auto: routine steps run alone."
        />
      </LocaleProvider>
    );

    // The whole sentence, present in the first frame — the explainer
    // is PLAIN TEXT ALWAYS (NEXORA-DESIGN-SYSTEM.md §5(b)). It used to
    // be a per-character typing ornament with a tween spy proving no
    // timeline started; P7 removed the vendored typing component and
    // its timeline library from the tree entirely (review 06 D-15), so
    // the property this test guards is structural: there is no JS
    // timeline machinery left to gate, and the finished sentence is the
    // only render there is.
    expect(
      screen.getByText("Semi-auto: routine steps run alone.")
    ).toBeInTheDocument();
  });

  it("renders no explainer for a mode it does not know", () => {
    mockReducedMotion(true);
    const { container } = render(
      <LocaleProvider>
        <ComposerAutonomyHint mode={"nonsense" as never} text="unused" />
      </LocaleProvider>
    );
    expect(container.innerHTML).toBe("");
  });

  it("REVERSE CHECK — the global CSS gate still collapses every merged animation", () => {
    // This PR adds motion, so the gate it relies on has to still
    // be the one gate: one block, in one file, holding the end
    // frame and freezing loops. Asserted against the file that
    // ships, exactly like src/lib/motion.test.tsx does.
    const css = readRepoFile("src/styles/motion.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const block =
      /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css);
    expect(block).not.toBeNull();
    const declarations = block![1];
    expect(declarations).toMatch(/animation-duration:\s*0\.01ms\s*!important/);
    expect(declarations).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
    expect(declarations).toMatch(/animation-iteration-count:\s*1\s*!important/);
    expect(declarations).toMatch(
      /animation-fill-mode:\s*forwards\s*!important/
    );
    expect(declarations).toMatch(/\*,\s*\*::before,\s*\*::after/);
  });
});

describe("composer sheet — theme linkage (src/styles/composer.css)", () => {
  const css = readRepoFile("src/styles/composer.css");
  // Comments are prose, not declarations: a `--nex-sys-*` named in a
  // note must not satisfy (or break) a declaration assertion.
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");

  /** The declaration block of one rule, or "" when it is not there. */
  const ruleBody = (selector: string): string =>
    new RegExp(
      `${selector.replace(/\./g, "\\.")}\\s*\\{([\\s\\S]*?)\\n\\}`
    ).exec(code)?.[1] ?? "";

  it("paints from shadcn semantic tokens only", () => {
    // The ban is on the M3E COLOUR system reaching this sheet —
    // `--nex-sys-color-*`. The canonical `--nex-sys-motion-*` names are
    // not paint (they resolve through motion.css, which owns motion the
    // way index.css owns colour) and the sheet consumes them since the
    // D-10 call-site rename (review 06) — carved out explicitly so the
    // carve-out is visible rather than a prefix accident.
    const m3eRefs = [
      ...code.matchAll(/var\(\s*(--nex-sys-(?!motion-|elevation-)[\w-]+)/g),
    ].map((m) => m[1]);
    expect([...new Set(m3eRefs)]).toEqual([]);
  });

  it("declares no raw colour of its own", () => {
    // Hex, rgb()/rgba(), hsl(), named colours and colour functions
    // are all ways a surface stops following the theme.
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).not.toMatch(/\brgba?\(/);
    expect(code).not.toMatch(/\bhsla?\(/);
    expect(code).not.toMatch(/\b(oklch|oklab|lab|lch|color)\(/);
    expect(code).not.toMatch(/:\s*(white|black|red|blue|green)\s*[;}]/);
  });

  it("resolves every var() it uses against the black theme", () => {
    const theme = readRepoFile("src/index.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const dark =
      /:root,\s*:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(
        theme
      )?.[1] ?? "";
    const defined = new Set(
      [...dark.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1])
    );
    // `--radius-*` steps, Radix anchor width, and motion vars come from the
    // Tailwind theme mapping / Radix Popper / src/styles/motion.css.
    const known = new Set([
      ...defined,
      "--radius-sm",
      "--radius-md",
      "--radius-lg",
      "--radius-xl",
      "--radius-2xl",
      "--radius-3xl",
      "--radius-4xl",
      "--radix-popover-trigger-width",
      "--nex-sys-motion-duration-fast",
      "--nex-sys-motion-duration-hover",
      "--nex-sys-motion-easing-standard",
    ]);
    const missing = [...code.matchAll(/var\(\s*(--[a-z0-9-]+)/g)]
      .map((m) => m[1])
      .filter((name) => !known.has(name));
    expect([...new Set(missing)].sort()).toEqual([]);
  });

  it("adds no animation of its own — the global gate is the only motion source", () => {
    // Every transition must go through a canonical --nex-sys-motion-*
    // duration (D-10 rename), and
    // this sheet must declare no keyframes: a composer-local timeline
    // would be a second motion source the reduced-motion block in
    // motion.css still has to catch.
    expect(code).not.toMatch(/@keyframes/);
    expect(code).not.toMatch(/animation(-name)?\s*:/);
    const transitions = [...code.matchAll(/transition:[^;]+;/g)].map(
      (m) => m[0]
    );
    expect(transitions.length).toBeGreaterThan(0);
    for (const declaration of transitions) {
      expect(declaration).toContain("var(--nex-sys-motion-");
    }
  });

  it("keeps the autonomy group on the segmented primitive, never the model list", () => {
    expect(code).toMatch(/\.nex-composer-autonomy\.nex-seg/);
    expect(code).not.toMatch(/\.nex-composer-pills\.nex-seg/);
    expect(code).not.toMatch(/\.nex-composer-model-list\.nex-seg/);
  });

  it("lets each popover sheet own its width and spans / & @ menus to 100% of shell", () => {
    const primitive = readRepoFile("src/components/ui/popover.tsx").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    expect(primitive).not.toMatch(/\bw-72\b/);
    for (const [selector, width] of [
      [".nex-composer-model-menu", "320px"],
      [".nex-composer-workspace-menu", "320px"],
      [".nex-composer-trigger-menu", "var(--radix-popover-trigger-width, 100%)"],
    ] as const) {
      const start = code.indexOf(`${selector} {`);
      expect(start, `${selector} has no rule`).toBeGreaterThan(-1);
      const block = code.slice(start, code.indexOf("}", start));
      expect(block, selector).toContain(`width: ${width}`);
    }
  });

  it("leaves the selected segment's fill to the one shared pill", () => {
    const block = ruleBody(".nex-composer-autonomy.nex-seg button.is-active");
    expect(block).toContain("color: var(--foreground)");
    expect(block).not.toContain("background");
  });

  it("gives the pill and its seat ONE radius, re-pointed on the group", () => {
    const radiusRules = [
      ...code.matchAll(/([^{}]*)\{\s*--seg-radius:\s*([^;]+);/g),
    ];
    expect(radiusRules).toHaveLength(1);
    const [, selector = "", value = ""] = radiusRules[0]!;
    expect(selector).toContain(".nex-composer-autonomy.nex-seg");
    expect(value.trim()).toBe("calc(var(--radius-lg) - 2px)");

    expect(ruleBody(".nex-composer-autonomy.nex-seg button")).not.toMatch(
      /border-radius/
    );
    expect(code).not.toMatch(/\.nex-seg-indicator/);

    const primitive = readRepoFile("src/styles/components.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const pill =
      /\.nex-seg-indicator\s*\{([\s\S]*?)\n\}/.exec(primitive)?.[1] ?? "";
    const seat =
      /\.nex-seg:not\(\.nex-seg-connected\) button\s*\{([\s\S]*?)\n\}/.exec(
        primitive
      )?.[1] ?? "";
    expect(pill).toContain("border-radius: var(--seg-radius)");
    expect(seat).toContain("border-radius: var(--seg-radius)");
  });

  it("keeps the compact field unobstructed and stacked in normal flow (#10)", () => {
    const fieldBlock = ruleBody(".nex-composer-field");
    expect(fieldBlock).toContain("display: flex");
    expect(fieldBlock).toContain("flex-direction: column");
    expect(fieldBlock).not.toContain("position: absolute");
    expect(fieldBlock).toMatch(/min-height:\s*32px/);

    const teachBlock = ruleBody(".nex-composer-teach");
    expect(teachBlock.length).toBeGreaterThan(0);
    expect(teachBlock).not.toContain("position: absolute");
    expect(teachBlock).not.toMatch(/background/);
    expect(teachBlock).not.toMatch(/\b(top|left|right)\s*:/);
    expect(teachBlock).not.toContain("max-height");

    const inputBlock = ruleBody(".nex-composer-shell .nex-composer-input");
    expect(inputBlock).toContain("min-height: 32px");
  });

  it("paints the model id, which no rule used to colour at all", () => {
    const trigger = ruleBody(".nex-composer-model-trigger");
    expect(trigger).toContain("color: var(--muted-foreground)");

    expect(ruleBody(".nex-composer-model-footer button")).toContain(
      "color: var(--muted-foreground)"
    );
  });

  it("leaves the disabled Send to the theme's button, adding no colour of its own", () => {
    // Send's armed/unarmed difference is the vendored button's: `default` is
    // the light fill, and its disabled utilities swap it for `--muted-
    // foreground` text with no fill. Round 4 drops ONE of those utilities —
    // the hairline — on the className in Composer.tsx, because composer.css
    // is `layer(base)` and cannot outrank a Tailwind utility without
    // `!important` (reserved for the motion gate). This rule therefore stays
    // geometry-only; the state tokens themselves are pinned by
    // "composer — Send's two states".
    const send = ruleBody(".nex-composer-send");
    expect(send).toContain("flex-shrink: 0");
    expect(send).not.toMatch(/color|background|opacity|border/);
  });

  it("keeps the composer's reading measure equal to the thread's", () => {
    const thread = /--layout-measure-max:\s*([^;]+);/.exec(
      readRepoFile("src/index.css")
    )?.[1];
    expect(thread).toBe("760px");
    expect(code).toMatch(/max-width:\s*760px/);
  });

  /** The inline-START padding a rule block ends up with, read the way the
   *  cascade reads it: declarations in source order, shorthand and longhand
   *  alike, later ones winning. `null` = the rule adds no inline padding. */
  const inlineStartPadding = (block: string): string | null => {
    let value: string | null = null;
    for (const declaration of block.split(";")) {
      const separator = declaration.indexOf(":");
      if (separator < 0) continue;
      const property = declaration.slice(0, separator).trim();
      const raw = declaration.slice(separator + 1).trim();
      if (raw === "") continue;
      if (property === "padding-inline-start") {
        value = raw;
      } else if (property === "padding-inline") {
        value = raw.split(/\s+/)[0]!;
      } else if (property === "padding") {
        const parts = raw.split(/\s+/);
        // 1 value: all sides · 2: block inline · 3: top inline bottom ·
        // 4: top right bottom left. `padding-block*` cannot touch this axis.
        value =
          parts.length === 1
            ? parts[0]!
            : parts.length === 4
              ? parts[3]!
              : parts[1]!;
      }
    }
    return value;
  };

  /** "No inline inset of its own" — a rule that says nothing, or says 0. */
  const addedInline = (block: string): string => {
    const value = inlineStartPadding(block);
    return value === null || value === "0" ? "none" : value;
  };

  it("puts ONE inner inset on the container and none on the rows", () => {
    const shell = ruleBody(".nex-composer-shell");
    expect(shell).toMatch(/padding:\s*var\(--space-xs\)\s+var\(--space-sm\)/);

    // THE TRAP (Phase C round 5). `.nex-composer-input` is a SHARED class,
    // and its rule in conversation.css declares an inline padding. Omitting
    // the inline half here does NOT drop it — the shared 16px survives and
    // double-counts the shell's own 16px, which is exactly what pushed the
    // placeholder 17.6px right of the row beneath it. So the reset has to be
    // a declaration, and this asserts the shared rule really does carry one
    // (otherwise the reset below would be vacuous and the test meaningless).
    const sharedSheet = readRepoFile("src/styles/conversation.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const sharedField =
      /\.nex-composer-input\s*\{([\s\S]*?)\n\}/.exec(sharedSheet)?.[1] ?? "";
    expect(sharedField.length).toBeGreaterThan(0);
    expect(inlineStartPadding(sharedField)).toBe("var(--space-md)");

    // …and the composer's own rule resolves the field's inline start to 0,
    // so the text begins on the shell's inset like every other row.
    const fieldBlock = ruleBody(".nex-composer-shell .nex-composer-input");
    expect(inlineStartPadding(fieldBlock)).toBe("0");

    // RELATIONSHIP, not a measurement: every other row adds nothing to the
    // shell's inset, so the field's content edge IS the teaching row's
    // content edge (and the autonomy row's, and the bar's) — one value,
    // spelled once, on the container.
    const rows = [
      ".nex-agent-autonomy",
      ".nex-composer-teach",
      ".nex-composer-bar",
      ".nex-composer-attachments",
    ];
    for (const selector of rows) {
      const block = ruleBody(selector);
      expect(block.length).toBeGreaterThan(0);
      // No shorthand padding and no physical inline padding anywhere.
      expect(block).not.toMatch(/(^|[\s;{])padding\s*:/);
      expect(block).not.toMatch(/padding-(left|right)/);
      expect(addedInline(block)).toBe("none");
    }
    expect(addedInline(fieldBlock)).toBe(
      addedInline(ruleBody(".nex-composer-teach"))
    );
    for (const selector of rows) {
      expect(addedInline(fieldBlock)).toBe(addedInline(ruleBody(selector)));
    }
  });

  it("gives the model label the measure of the longest catalog id", () => {
    // The label must render a real id in FULL: the cap is a `ch` count of the
    // element's own mono face, so it is a character count and follows the
    // font instead of guessing at pixels. It was `max-width: 220px` on the
    // trigger, which cut `nvidia/nemotron-3-super-120b-a12b` mid-token.
    const name = ruleBody(".nex-composer-model-name");
    const cap = Number(/max-width:\s*(\d+)ch/.exec(name)?.[1]);
    expect(cap).toBeGreaterThan(0);

    // …and the cap has to cover the longest id the catalogs can hand the
    // composer. Read out of the Rust lists rather than restated here, so a
    // longer id added there fails THIS test instead of truncating on screen.
    // AC-302 moved the OpenAI and Gemini lists into `catalog.rs` (the
    // executor modules keep only re-exports); Anthropic still holds its
    // list inline, so the pin reads those two files.
    const catalogs = ["catalog", "anthropic"]
      .map((file) =>
        readRepoFile(`src-tauri/src/infrastructure/providers/${file}.rs`)
      )
      .join("\n");
    const ids = [
      ...catalogs.matchAll(/const \w*MODELS\w*: &\[&str\] = &\[([\s\S]*?)\];/g),
    ].flatMap((block) =>
      [...block[1]!.matchAll(/"([^"]+)"/g)].map((match) => match[1]!)
    );
    expect(ids.length).toBeGreaterThan(10);
    const longest = ids.reduce((a, b) => (b.length > a.length ? b : a));
    expect(longest.length).toBeLessThanOrEqual(cap);

    // The id from the round-4 frame is in the catalog and is the case that
    // regressed (33 characters; the old 220px cap cut it at ~29).
    expect(ids).toContain("nvidia/nemotron-3-super-120b-a12b");

    // The fixed cap is gone, and the trigger can still shrink gracefully
    // (`min-width: 0`) on a card narrower than the bar's budget.
    const trigger = ruleBody(".nex-composer-model-trigger");
    expect(trigger).not.toMatch(/max-width/);
    expect(trigger).toContain("min-width: 0");
  });

  it("keeps the narrow-card overflow chain intact (label truncates, controls stay)", () => {
    // F5 defect (frame 09-narrow-900): on a wrapped line the trailing
    // group's BOX shrinks to the card (`min-width: 0` on the group), the
    // trigger's `shrink` utility (ModelPicker.tsx — a sheet rule cannot
    // outrank the base string's `shrink-0`) then shrinks the button, and
    // the label's ellipsis cuts the id, so the chevron and Send never
    // leave the card. Every link of that chain is load-bearing.
    expect(ruleBody(".nex-composer-bar-trailing")).toContain("min-width: 0");

    const name = ruleBody(".nex-composer-model-name");
    expect(name).toContain("overflow: hidden");
    expect(name).toContain("text-overflow: ellipsis");
    expect(name).toContain("white-space: nowrap");
  });

  it("gives the workspace row the same narrow-card contract as the model row", () => {
    // The workspace chip + branch share the composer card (the row sits
    // above the shell), so at the same narrow widths its folder + branch
    // must truncate instead of overflowing: the button caps at the card
    // (min-width 0 lets it get there), and head/branch are the parts CSS
    // cuts — middle ellipsis with a fixed tail, per WorkspaceContextRow.
    const row = ruleBody(".nex-composer-context");
    expect(row).toContain("max-width: 100%");
    expect(row).toContain("min-width: 0");
    expect(ruleBody(".nex-composer-context-head")).toContain(
      "text-overflow: ellipsis"
    );
    expect(ruleBody(".nex-composer-context-branch")).toContain(
      "text-overflow: ellipsis"
    );
    expect(ruleBody(".nex-composer-context-trigger.is-active")).toContain(
      "background: var(--muted)"
    );
    const componentsCss = readRepoFile("src/styles/components.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    expect(componentsCss).toContain(
      ".nex-tooltip-wrap:focus-within > .nex-tooltip-inline-bubble"
    );
    expect(componentsCss).toContain(
      ".nex-tooltip-wrap:hover > .nex-tooltip-inline-bubble"
    );
  });

  it("registers no second stylesheet entry or unlayered import", () => {
    const entry = readRepoFile("src/index.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    expect(entry).toMatch(
      /@import\s+"\.\/styles\/composer\.css"\s+layer\(base\);/
    );
  });
});

describe("shared-class scope — the failure strip stays shared", () => {
  // The one real scope violation this PR shipped, pinned so it
  // cannot come back: `.nex-composer-error` reads like the
  // composer's, is used by 25 sites in 10 components, and round 1
  // moved it into composer.css and repainted it on `--destructive`
  // — recolouring nine panels outside this issue's scope. The
  // shared class is back on the M3E tokens in conversation.css; the
  // composer has its own strip.
  const conversation = readRepoFile("src/styles/conversation.css").replace(
    /\/\*[\s\S]*?\*\//g,
    ""
  );
  const composerSheet = readRepoFile("src/styles/composer.css").replace(
    /\/\*[\s\S]*?\*\//g,
    ""
  );

  it("keeps the shared strip in the shell sheet, on the M3E error tokens", () => {
    const block = /\.nex-composer-error\s*\{([\s\S]*?)\n\}/.exec(conversation);
    expect(block).not.toBeNull();
    expect(block![1]).toContain("var(--color-error)");
    expect(block![1]).toContain("var(--color-error-container)");
    expect(block![1]).toContain("var(--color-error-outline)");
  });

  it("declares no rule for the shared strip in the composer sheet", () => {
    // A descendant selector would not save it: the strip renders as
    // a SIBLING of `.nex-composer`, not inside it.
    expect(composerSheet).not.toMatch(/\.nex-composer-error\b/);
  });

  it("gives the composer its own strip, and that is the only destructive strip here", () => {
    const strips = [
      ...composerSheet.matchAll(
        /\.(nex-composer-strip-error)\s*\{([\s\S]*?)\n\}/g
      ),
    ];
    expect(strips).toHaveLength(1);
    expect(strips[0][2]).toContain("var(--destructive)");
  });

  it("keeps the shared TEXT FIELD in the shell sheet too", () => {
    // `.nex-composer-input` is not the composer's either: Version
    // Control's commit box carries it, and App.tsx's "Focus message
    // input" queries it by name. Round 1 restyled that panel by
    // accident; the shared rule is back, and the composer reaches it
    // through a descendant selector instead.
    const block = /\.nex-composer-input\s*\{([\s\S]*?)\n\}/.exec(conversation);
    expect(block).not.toBeNull();
    expect(block![1]).toContain("var(--color-on-surface)");
    expect(block![1]).toContain("min-height: 48px");
    // …and the composer sheet has no UNSCOPED rule for it.
    expect(composerSheet).not.toMatch(
      /(?<!shell )\.nex-composer-input\s*[,{:]/
    );
    for (const hook of [
      ".nex-composer-shell .nex-composer-input",
      ".nex-composer-shell .nex-composer-input::placeholder",
      ".nex-composer-shell .nex-composer-input:disabled",
      ".nex-composer-shell .nex-composer-input:focus-visible",
    ]) {
      expect(composerSheet).toContain(hook);
    }
  });

  it("re-points the shared M3E primitives only through descendants", () => {
    expect(composerSheet).toMatch(/\.nex-composer-autonomy\.nex-seg/);
    expect(composerSheet).toMatch(/\.nex-composer-attachments \.nex-chip/);
    expect(composerSheet).toMatch(
      /\.nex-composer \.nex-seg button:focus-visible/
    );
  });
});

// D1: the empty screen IS the composer, so the caret belongs in the field
// when a conversation opens. The guard is the whole contract — an empty
// screen must never pull focus out of a dialog or away from wherever the
// reader already is — and the latch keeps it from re-claiming focus on every
// later render of the same pane.
describe("composer — empty-screen focus (D1)", () => {
  it("focuses the field when nothing else holds focus", () => {
    renderComposer({ autoFocusField: true });
    expect(screen.getByLabelText("Message")).toHaveFocus();
  });

  it("never steals focus from another field", () => {
    const other = document.createElement("input");
    other.setAttribute("aria-label", "Elsewhere");
    document.body.append(other);
    try {
      other.focus();
      renderComposer({ autoFocusField: true });
      expect(other).toHaveFocus();
      expect(screen.getByLabelText("Message")).not.toHaveFocus();
    } finally {
      other.remove();
    }
  });

  it("leaves focus to a modal dialog on top", () => {
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      renderComposer({ autoFocusField: true });
      expect(screen.getByLabelText("Message")).not.toHaveFocus();
    } finally {
      modal.remove();
    }
  });

  it("claims focus once per pane, not on every later open flag", () => {
    const { rerender, props } = renderComposer({ autoFocusField: false });
    const field = screen.getByLabelText("Message");
    expect(field).not.toHaveFocus();

    rerender(
      <LocaleProvider>
        <Composer {...props} autoFocusField />
      </LocaleProvider>
    );
    expect(field).toHaveFocus();

    // The reader moved on; flipping the flag again must not yank them back.
    field.blur();
    rerender(
      <LocaleProvider>
        <Composer {...props} autoFocusField={false} />
      </LocaleProvider>
    );
    rerender(
      <LocaleProvider>
        <Composer {...props} autoFocusField />
      </LocaleProvider>
    );
    expect(field).not.toHaveFocus();
  });
});

describe("composer — Stage 5 PR 5B & Stage 13 UI-PR 6: Plan in + menu, active chip, / + @ triggers", () => {
  it("moves Plan toggle into the + menu (Agent only), supports Shift+Tab, and shows a dismissible active Plan chip only when ON", () => {
    const onPlanModeChange = vi.fn();
    const { rerender, props } = renderComposer({
      agentMode: true,
      planMode: false,
      onPlanModeChange,
    });

    // No permanent Plan button in the composer bottom bar, and nothing rendered when OFF.
    expect(screen.queryByRole("button", { name: "Plan mode" })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    // Toggle Plan mode via the + menu.
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const planItem = screen.getByRole("menuitemcheckbox", {
      name: /Plan mode/,
    });
    expect(planItem).toHaveAttribute("aria-checked", "false");
    expect(planItem).toHaveTextContent("Shift+Tab · /plan");
    fireEvent.click(planItem);
    expect(onPlanModeChange).toHaveBeenCalledWith(true);

    // Shift+Tab toggles Plan mode from the textarea too.
    fireEvent.keyDown(screen.getByLabelText("Message"), {
      key: "Tab",
      shiftKey: true,
    });
    expect(onPlanModeChange).toHaveBeenCalledTimes(2);

    // When Plan mode is ON: active dismissible chip appears in the top chip row,
    // and the + menu item reflects the checked state.
    rerender(
      <LocaleProvider>
        <Composer
          {...props}
          agentMode={true}
          planMode={true}
          onPlanModeChange={onPlanModeChange}
        />
      </LocaleProvider>
    );
    const chip = screen.getByRole("status");
    expect(chip).toHaveClass("nex-composer-plan-chip");
    expect(chip).toHaveTextContent("Plan");
    // Plan hint Tooltip and dismiss IconButton Tooltip are siblings (never nested),
    // and both open above so they cannot stack or cover the textarea.
    const tooltipWraps = chip.querySelectorAll(":scope > .nex-tooltip-wrap");
    expect(tooltipWraps).toHaveLength(2);
    for (const wrap of tooltipWraps) {
      expect(wrap.querySelector(".nex-tooltip-wrap")).toBeNull();
      expect(
        wrap.querySelector(':scope > [data-slot="tooltip-bubble"]')
      ).toHaveAttribute("data-side", "top");
    }
    const dismissBtn = screen.getByRole("button", { name: "Turn off Plan mode" });
    fireEvent.click(dismissBtn);
    expect(onPlanModeChange).toHaveBeenLastCalledWith(false);

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      screen.getByRole("menuitemcheckbox", { name: /Plan mode/ })
    ).toHaveAttribute("aria-checked", "true");

    // Switching to Chat removes Plan from the + menu and hides the active chip.
    rerender(
      <LocaleProvider>
        <Composer
          {...props}
          agentMode={false}
          planMode={true}
          onPlanModeChange={onPlanModeChange}
        />
      </LocaleProvider>
    );
    expect(
      screen.queryByRole("menuitemcheckbox", { name: /Plan mode/ })
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Turn off Plan mode" })).toBeNull();
  });

  it("omits separate / and @ toolbar buttons and opens slash commands from the + menu", () => {
    const onAgentModeChange = vi.fn();
    const onDraftChange = vi.fn();
    const onOpenSettings = vi.fn();
    renderComposer({
      agentMode: true,
      draft: "/ch",
      onAgentModeChange,
      onDraftChange,
      onOpenSettings,
    });

    expect(
      screen.queryByRole("button", { name: "Slash commands" })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Mention context" })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
    const listbox = screen.getByRole("listbox", {
      name: "Available slash commands",
    });
    const chatOpt = within(listbox).getByRole("option", { name: /\/chat/ });
    fireEvent.click(chatOpt);

    expect(onAgentModeChange).toHaveBeenCalledWith(false);
    expect(onDraftChange).toHaveBeenCalledWith("");
  });

  it("opens context mention menu from the + menu and inserts workspace or folder actions", () => {
    const onDraftChange = vi.fn();
    const pickFolder = vi.fn(async () => null);
    renderComposer({
      agentMode: true,
      draft: "Check ",
      onDraftChange,
      workspace: workspaceStub({
        root: "/repos/nexora",
        recent: ["/repos/nexora", "/repos/docs"],
        pickFolder,
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
    const listbox = screen.getByRole("listbox", {
      name: "Available context references",
    });
    fireEvent.click(within(listbox).getByRole("option", { name: /@nexora/ }));
    expect(onDraftChange).toHaveBeenCalledWith("Check @nexora ");

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
    fireEvent.click(
      within(
        screen.getByRole("listbox", { name: "Available context references" })
      ).getByRole("option", { name: /Choose workspace folder/ })
    );
    expect(pickFolder).toHaveBeenCalledTimes(1);
  });

  it("opens / and @ popovers when typing in the textarea without stealing focus", () => {
    const onDraftChange = vi.fn();
    renderComposer({
      agentMode: true,
      draft: "",
      onDraftChange,
    });

    const field = screen.getByLabelText("Message");
    (field as HTMLTextAreaElement).focus();
    expect(field).toHaveFocus();

    fireEvent.change(field, { target: { value: "/" } });
    expect(
      screen.getByRole("listbox", { name: "Available slash commands" })
    ).toBeInTheDocument();
    expect(field).toHaveFocus();

    fireEvent.change(field, { target: { value: "Check @" } });
    expect(
      screen.getByRole("listbox", { name: "Available context references" })
    ).toBeInTheDocument();
    expect(field).toHaveFocus();
  });

  it("anchors / and @ popovers to the top edge of the composer shell and renders crisp send/stop icon proportions", () => {
    const { container } = renderComposer({ agentMode: true, draft: "hi", canSend: true });
    const shell = container.querySelector(".nex-composer-shell");
    expect(shell).not.toBeNull();
    const topAnchors = shell!.querySelectorAll(".nex-composer-top-anchor");
    expect(topAnchors).toHaveLength(2);

    const sendBtn = screen.getByRole("button", { name: "Send message" });
    const sendSvg = sendBtn.querySelector('[data-icon="send"] svg');
    const stopSvg = sendBtn.querySelector('[data-icon="stop"] svg');
    expect(sendSvg).toHaveClass("size-5");
    expect(stopSvg).toHaveClass("size-3");
  });

  it("renders compact skill chips and moves the no-shell notice into a Tooltip info button", async () => {
    const skill: PromptSkill = {
      name: "animate",
      description: "Animation skill",
      scope: "personal",
      path: "animate/SKILL.md",
      reference: { source_id: "animate-skill", revision: "rev-1" },
      sha256: "hash",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: false,
    };
    vi.mocked(listPromptSkills).mockResolvedValue([skill]);
    vi.mocked(viewPromptSkill).mockResolvedValue({
      summary: skill,
      text: "Animate instructions",
    });

    const { container } = render(<StatefulComposer withPromptContext />);
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(field, { target: { value: "/animate" } });
    await screen.findByText("/animate");
    fireEvent.keyDown(field, { key: "Enter" });

    // Trusted skill inserts an inline TokenNode at caret with no chip row above the editor.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.querySelector(".nex-composer-compact-chip")).toBeNull();
    const token = container.querySelector<HTMLElement>(
      '[data-composer-token="skill"][data-token-canonical="/animate"]'
    );
    expect(token).not.toBeNull();
    expect(field).toHaveValue("/animate ");

    // Hovering the skill token shows the instant preview card with title + description.
    fireEvent.mouseEnter(token!.parentElement!);
    const preview = document.body.querySelector(".nex-token-preview");
    expect(preview).not.toBeNull();
    expect(preview).toHaveTextContent("/animate");
    expect(preview).toHaveTextContent("Animation skill");
  });

  it("stop_remains_reachable_with_live_draft while the primary action clarifies or queues", () => {
    const onStop = vi.fn();
    const onClarifyNow = vi.fn();
    const onQueuePrompt = vi.fn();
    const { rerender, props } = renderComposer({
      agentMode: true,
      ready: true,
      liveRunId: 42,
      draft: "",
      onStop,
      onClarifyNow,
      onQueuePrompt,
    });

    // Empty live draft: ■ Stop is shown, zero Clarify now / Queue buttons.
    expect(screen.queryByRole("button", { name: "Clarify now" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Queue" })).toBeNull();
    const stopBtn = screen.getByRole("button", { name: "Stop agent run" });
    expect(stopBtn).toHaveAttribute("data-state", "stop");
    expect(stopBtn.querySelector('[data-icon="stop"]')).toHaveAttribute(
      "data-visible",
      "true"
    );
    expect(stopBtn.querySelector('[data-icon="send"]')).toHaveAttribute(
      "data-visible",
      "false"
    );
    fireEvent.click(stopBtn);
    expect(onStop).toHaveBeenCalledTimes(1);

    // Non-empty live draft: morphs to ↑ Steer (Send clarification), Enter steers, Alt+Enter queues.
    rerender(
      <LocaleProvider>
        <Composer {...props} draft="Focus on unit tests" />
      </LocaleProvider>
    );
    expect(screen.queryByRole("button", { name: "Clarify now" })).toBeNull();
    const steerBtn = screen.getByRole("button", { name: "Send clarification" });
    expect(steerBtn).toHaveAttribute("data-state", "steer");
    expect(steerBtn.querySelector('[data-icon="send"]')).toHaveAttribute(
      "data-visible",
      "true"
    );
    expect(steerBtn.querySelector('[data-icon="stop"]')).toHaveAttribute(
      "data-visible",
      "false"
    );

    expect(screen.getByRole("button", { name: "Stop agent run" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Stop agent run" }));
    expect(onStop).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Message")).toHaveValue("Focus on unit tests");
    expect(onClarifyNow).not.toHaveBeenCalled();
    expect(onQueuePrompt).not.toHaveBeenCalled();

    fireEvent.click(steerBtn);
    expect(onClarifyNow).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
    expect(onClarifyNow).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(screen.getByLabelText("Message"), {
      key: "Enter",
      altKey: true,
    });
    expect(onQueuePrompt).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Queue" }));
    expect(onQueuePrompt).toHaveBeenCalledTimes(2);
  });

  it("displays ChatGPT plan usage notice and Manage usage link at the composer only when ChatGPT subscription is active", () => {
    vi.mocked(openExternalUrl).mockClear();
    const { unmount } = renderComposer({
      selectedConnectionId: "openai",
      selectedModel: "gpt-5.2",
    });
    expect(screen.queryByText("Using your ChatGPT plan")).toBeNull();
    expect(screen.queryByRole("link", { name: "Manage usage" })).toBeNull();
    unmount();

    renderComposer({
      selectedConnectionId: "chatgpt_subscription",
      selectedModel: "gpt-5.4-plan",
      connectionGroups: [
        {
          connectionId: "chatgpt_subscription",
          connectionName: "ChatGPT subscription",
          models: ["gpt-5.4-plan"],
          modelLabels: { "gpt-5.4-plan": "GPT-5.4" },
        },
      ],
    });
    expect(screen.getByText("Using your ChatGPT plan")).toBeInTheDocument();
    const manageLink = screen.getByRole("link", { name: "Manage usage" });
    expect(manageLink).toHaveAttribute("href", "https://chatgpt.com/#settings");
    fireEvent.click(manageLink);
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://chatgpt.com/#settings"
    );
  });

  it("keeps Slash and Mention popovers open with instant 0ms appearance and textarea focus from + menu (#6, #18, #30)", async () => {
    renderComposer();
    const field = screen.getByLabelText("Message");

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));

    const slashList = screen.getByRole("listbox", {
      name: "Available slash commands",
    });
    expect(slashList).toBeInTheDocument();
    expect(
      slashList.closest('[data-slot="popover-content"]')
    ).toHaveAttribute("data-instant", "true");
    expect(field).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));

    const mentionList = screen.getByRole("listbox", {
      name: "Available context references",
    });
    expect(mentionList).toBeInTheDocument();
    expect(
      mentionList.closest('[data-slot="popover-content"]')
    ).toHaveAttribute("data-instant", "true");
    expect(field).toHaveFocus();
  });

  it("supports drag-and-drop files/images and Ctrl+V screenshot paste in Agent mode", () => {
    const onDropPaths = vi.fn();
    const onPasteFiles = vi.fn();
    const { container } = renderComposer({
      agentMode: true,
      onDropPaths,
      onPasteFiles,
    });
    const shell = container.querySelector(".nex-composer-shell")!;
    const field = screen.getByLabelText("Message");

    // Drag enter highlights shell; drop dispatches native path or blob file.
    const fileWithPath = Object.assign(
      new File(["png"], "shot.png", { type: "image/png" }),
      { path: "D:/tmp/shot.png" }
    );
    fireEvent.dragEnter(shell, {
      dataTransfer: { types: ["Files"], files: [fileWithPath] },
    });
    expect(shell).toHaveAttribute("data-drag-over", "true");

    fireEvent.drop(shell, {
      dataTransfer: { types: ["Files"], files: [fileWithPath] },
    });
    expect(shell).not.toHaveAttribute("data-drag-over");
    expect(onDropPaths).toHaveBeenCalledWith(["D:/tmp/shot.png"]);

    // Ctrl+V screenshot paste dispatches onPasteFiles.
    const pastedShot = new File(["img"], "clipboard.png", {
      type: "image/png",
    });
    fireEvent.paste(field, {
      clipboardData: {
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => pastedShot,
          },
        ],
        files: [pastedShot],
        getData: () => "",
      },
    });
    expect(onPasteFiles).toHaveBeenCalledWith([pastedShot]);
  });

  it("seeds / or @ from + handoff so typing filters instead of closing the menu", () => {
    const { rerender } = render(<StatefulComposer />);
    const field = screen.getByLabelText("Message") as HTMLTextAreaElement;

    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
    expect(field).toHaveValue("/");

    fireEvent.change(field, { target: { value: "/pl", selectionStart: 3 } });
    const slashList = screen.getByRole("listbox", {
      name: "Available slash commands",
    });
    expect(within(slashList).getByRole("option", { name: /\/plan/ })).toBeInTheDocument();
    expect(within(slashList).queryByRole("option", { name: /\/chat/ })).toBeNull();

    // Clear and test + -> Mentions handoff with workspace root.
    fireEvent.change(field, { target: { value: "Check", selectionStart: 5 } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
    expect(field).toHaveValue("Check @");

    fireEvent.change(field, { target: { value: "Check @choose", selectionStart: 13 } });
    expect(
      screen.getByRole("listbox", { name: "Available context references" })
    ).toBeInTheDocument();
    rerender(<StatefulComposer />);
  });

  it("defaults activeSlashIndex to first enabled option and cleans /attach copy", () => {
    render(<StatefulComposer />);
    const field = screen.getByLabelText("Message");
    fireEvent.change(field, { target: { value: "/", selectionStart: 1 } });

    const list = screen.getByRole("listbox", { name: "Available slash commands" });
    const agentOpt = within(list).getByRole("option", { name: /\/agent/ });
    const chatOpt = within(list).getByRole("option", { name: /\/chat/ });
    const attachOpt = within(list).getByRole("option", { name: /\/attach/ });
    expect(agentOpt).toBeDisabled();
    expect(agentOpt).toHaveAttribute("aria-selected", "false");
    expect(chatOpt).toHaveAttribute("aria-selected", "true");
    expect(attachOpt).toHaveTextContent("Attach files");
    expect(attachOpt).not.toHaveTextContent("in Chat mode");
  });

  it("applies maxHeight on + and Access menus and suppresses radio focus on pointer open", () => {
    const header = document.createElement("div");
    header.className = "nex-tabstrip";
    vi.spyOn(header, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 960, 40)
    );
    document.body.appendChild(header);

    const { container } = renderComposer({ agentMode: true });
    const shell = container.querySelector(".nex-composer-shell") as HTMLElement;
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 308, 760, 86)
    );
    vi.stubGlobal("innerHeight", 720);

    try {
      const addTrigger = screen.getByRole("button", { name: "Add" });
      fireEvent.click(addTrigger);
      const plusMenu = document.querySelector(".nex-composer-plus-menu") as HTMLElement;
      expect(plusMenu).not.toBeNull();
      expect(plusMenu.style.maxHeight).toBe("310px");

      const accessTrigger = screen.getByRole("button", { name: "Access profile" });
      fireEvent.pointerDown(accessTrigger);
      fireEvent.click(accessTrigger);
      const accessGroup = screen.getByRole("radiogroup", {
        name: "Access profile",
      });
      const accessMenu = accessGroup.closest(
        '[data-slot="popover-content"]'
      ) as HTMLElement;
      expect(accessMenu.style.maxHeight).toBe("310px");
      const checkedRadio = within(accessGroup).getByRole("radio", {
        name: "Auto-approve safe",
      });
      expect(checkedRadio).not.toHaveFocus();
    } finally {
      header.remove();
    }
  });

  it("ignores Tauri native drops outside shell, when hidden, or behind an open modal", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    const onDropPaths = vi.fn();
    const { container } = renderComposer({
      agentMode: true,
      onDropPaths,
    });
    await waitFor(() => expect(tauriDragHandlers.size).toBe(1));

    const shell = container.querySelector(".nex-composer-shell") as HTMLElement;
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue(
      new DOMRect(100, 300, 600, 90)
    );
    const emit = (payload: unknown) => {
      for (const handler of tauriDragHandlers) {
        handler({ payload });
      }
    };

    // Outside shell bounds -> ignored.
    emit({
      type: "drop",
      paths: ["D:/tmp/outside.png"],
      position: { x: 20, y: 20 },
    });
    expect(onDropPaths).not.toHaveBeenCalled();

    // Behind open modal -> ignored even when inside shell rect.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    try {
      emit({
        type: "drop",
        paths: ["D:/tmp/under-modal.png"],
        position: { x: 200, y: 340 },
      });
      expect(onDropPaths).not.toHaveBeenCalled();
    } finally {
      modal.remove();
    }

    // Hidden shell (overlay active) -> ignored.
    shell.setAttribute("aria-hidden", "true");
    emit({
      type: "drop",
      paths: ["D:/tmp/hidden.png"],
      position: { x: 200, y: 340 },
    });
    expect(onDropPaths).not.toHaveBeenCalled();
    shell.removeAttribute("aria-hidden");

    // Inside visible shell with no modal -> accepted.
    emit({
      type: "drop",
      paths: ["D:/tmp/inside.png"],
      position: { x: 200, y: 340 },
    });
    expect(onDropPaths).toHaveBeenCalledWith(["D:/tmp/inside.png"]);
  });

  it("opens the skills sheet only on the active pane when nexora:open-skills fires", () => {
    const primaryRefresh = vi.fn().mockResolvedValue(undefined);
    const primarySetSheet = vi.fn();
    const secondaryRefresh = vi.fn().mockResolvedValue(undefined);
    const secondarySetSheet = vi.fn();

    const makePromptContext = (
      refresh: ReturnType<typeof vi.fn>,
      setSheet: ReturnType<typeof vi.fn>
    ) =>
      ({
        active: false,
        sheet: null,
        skills: [],
        skillsLoading: false,
        refresh,
        setSheet,
      }) as unknown as ComposerProps["promptContext"];

    const primaryProps = composerProps({
      conversationId: 1,
      isActive: true,
      promptContext: makePromptContext(primaryRefresh, primarySetSheet),
    });
    const secondaryProps = composerProps({
      conversationId: 2,
      isActive: false,
      promptContext: makePromptContext(secondaryRefresh, secondarySetSheet),
    });

    render(
      <LocaleProvider>
        <Composer {...primaryProps} />
        <Composer {...secondaryProps} />
      </LocaleProvider>
    );

    act(() => {
      window.dispatchEvent(new Event("nexora:open-skills"));
    });

    expect(primaryRefresh).toHaveBeenCalledTimes(1);
    expect(primarySetSheet).not.toHaveBeenCalled();
    expect(
      screen.getByRole("listbox", { name: "Available slash commands" })
    ).toBeInTheDocument();
    expect(secondaryRefresh).not.toHaveBeenCalled();
    expect(secondarySetSheet).not.toHaveBeenCalled();
  });
});

describe("composer — Stage 14 PR 5 (#37a compact + menu, #45 quiet Plan/tokens, #44 caret hardening)", () => {
  it("clamps caret positions across boundary and non-finite inputs (#44)", () => {
    expect(clampCaretPosition(0, 0)).toBe(0);
    expect(clampCaretPosition(5, 0)).toBe(0);
    expect(clampCaretPosition(-3, 10)).toBe(0);
    expect(clampCaretPosition(15, 10)).toBe(10);
    expect(clampCaretPosition(4, 10)).toBe(4);
    expect(clampCaretPosition(4.9, 10)).toBe(4);
    expect(clampCaretPosition(Number.NaN, 10)).toBe(0);
    expect(clampCaretPosition(Number.POSITIVE_INFINITY, 10)).toBe(0);
    expect(clampCaretPosition(3, -5)).toBe(0);
  });

  it("plus_menu_has_one_shortcut_glyph_and_named_rows", () => {
    renderComposer({ agentMode: true });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const menu = screen.getByRole("menu", { name: "Attach files, commands, or context" });
    for (const [label, glyph] of [["Commands", "/"], ["Mentions", "@"]] as const) {
      const row = within(menu).getByRole("menuitem", { name: label });
      expect(row.textContent?.split(glyph)).toHaveLength(2);
    }
  });

  it("focuses the + menu container with aria-activedescendant roving keyboard and Escape focus restore (#37a)", () => {
    const onPlanModeChange = vi.fn();
    renderComposer({
      agentMode: true,
      planMode: false,
      attachmentsBusy: true,
      onPlanModeChange,
    });

    const addTrigger = screen.getByRole("button", { name: "Add" });
    fireEvent.click(addTrigger);

    const menu = screen.getByRole("menu", {
      name: "Attach files, commands, or context",
    });
    expect(menu).toHaveAttribute("tabindex", "-1");
    expect(menu).toHaveFocus();
    expect(within(menu).getByRole("separator")).toBeInTheDocument();

    const attachItem = within(menu).getByRole("menuitem", {
      name: "Attach files",
    });
    const commandsItem = within(menu).getByRole("menuitem", {
      name: /Commands/,
    });
    const mentionsItem = within(menu).getByRole("menuitem", {
      name: /Mentions/,
    });
    const planItem = within(menu).getByRole("menuitemcheckbox", {
      name: /Plan mode/,
    });

    // Attach is disabled -> initial active item skips it to Commands, never focusing the button itself.
    expect(attachItem).toBeDisabled();
    expect(attachItem).not.toHaveFocus();
    expect(commandsItem).not.toHaveFocus();
    expect(menu).toHaveAttribute("aria-activedescendant", commandsItem.id);
    expect(commandsItem).toHaveClass("is-highlighted");

    // ArrowDown -> Mentions -> Plan mode -> wraps to Commands (skipping disabled Attach).
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menu).toHaveAttribute("aria-activedescendant", mentionsItem.id);
    expect(mentionsItem).toHaveClass("is-highlighted");

    fireEvent.keyDown(menu, { key: "End" });
    expect(menu).toHaveAttribute("aria-activedescendant", planItem.id);
    expect(planItem).toHaveClass("is-highlighted");

    fireEvent.keyDown(menu, { key: "Home" });
    expect(menu).toHaveAttribute("aria-activedescendant", commandsItem.id);

    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(menu).toHaveAttribute("aria-activedescendant", planItem.id);

    // Space activates Plan mode.
    fireEvent.keyDown(menu, { key: " " });
    expect(onPlanModeChange).toHaveBeenCalledWith(true);

    // Reopen and press Escape -> closes menu and restores focus to + trigger.
    fireEvent.click(addTrigger);
    const reopened = screen.getByRole("menu", {
      name: "Attach files, commands, or context",
    });
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(
      screen.queryByRole("menu", {
        name: "Attach files, commands, or context",
      })
    ).toBeNull();
    expect(addTrigger).toHaveFocus();
  });

  it("preserves + -> Commands keyboard Enter handoff to textarea (#37a)", () => {
    render(<StatefulComposer />);
    const field = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const menu = screen.getByRole("menu", {
      name: "Attach files, commands, or context",
    });
    // Attach is index 0; ArrowDown moves to Commands.
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(field).toHaveValue("/");
    expect(field).toHaveFocus();
    expect(
      screen.getByRole("listbox", { name: "Available slash commands" })
    ).toBeInTheDocument();
  });

  it("renders quiet borderless Plan mode indicator and quiet compact token CSS rules (#45, #37a)", () => {
    renderComposer({ agentMode: true, planMode: true });
    const planStatus = screen.getByRole("status");
    expect(planStatus).toHaveClass("nex-composer-plan-chip");
    expect(planStatus).toHaveTextContent("Plan mode");

    const css = readRepoFile("src/styles/composer.css").replace(
      /\/\*[\s\S]*?\*\//g,
      ""
    );
    const plusBlock = /\.nex-composer-plus-menu\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(plusBlock).toContain("width: 260px");
    expect(plusBlock).toContain("max-width: calc(100vw - 20px)");

    expect(css).toMatch(
      /\.nex-composer-plus-menu \.nex-composer-trigger-option:focus-visible,[\s\S]*?outline:\s*none;[\s\S]*?background:\s*var\(--bg-surface-2\)/
    );

    const planBlock = /\.nex-composer-plan-chip\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(planBlock).toContain("height: 24px");
    expect(planBlock).toContain("border: 0");
    expect(planBlock).toContain("background: transparent");

    const compactBlock =
      /\.nex-composer-attachments \.nex-chip\.nex-composer-compact-chip\s*\{([\s\S]*?)\n\}/.exec(
        css
      )?.[1] ?? "";
    expect(compactBlock).toContain("height: 24px");
    expect(compactBlock).toContain("border: 0");
    expect(compactBlock).toContain("border-radius: 0");
    expect(compactBlock).toContain("background: transparent");
    expect(css).toContain('content: "·"');
  });

  it("forces selection (0, 0) on focus/click of an empty field and guards IME composition (#44)", () => {
    renderComposer({ draft: "" });
    const field = screen.getByLabelText("Message") as HTMLTextAreaElement;
    const setRange = vi.spyOn(field, "setSelectionRange");

    fireEvent.focus(field);
    expect(setRange).toHaveBeenLastCalledWith(0, 0);

    setRange.mockClear();
    fireEvent.click(field);
    expect(setRange).toHaveBeenLastCalledWith(0, 0);

    // Mid-composition: focus/click must not clobber IME selection.
    setRange.mockClear();
    fireEvent.compositionStart(field);
    fireEvent.focus(field);
    fireEvent.click(field);
    expect(setRange).not.toHaveBeenCalled();

    fireEvent.compositionEnd(field);
    fireEvent.click(field);
    expect(setRange).toHaveBeenLastCalledWith(0, 0);
  });
});

describe("composer — Stage 14 PR 11 (#37b Lexical inline icon tokens)", () => {
  it("renders inline /skill and @file tokens inside the prompt and preserves canonical text round-trip", async () => {
    const swarmSkill: PromptSkill = {
      name: "swarm",
      description: "Multi-agent swarm",
      scope: "personal",
      path: "swarm/SKILL.md",
      reference: { source_id: "swarm-skill", revision: "rev-1" },
      sha256: "hash",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: false,
    };
    const draft = "Build calculator /swarm using @src/App.tsx and @file";
    const { container } = render(
      <StatefulComposer
        overrides={{
          draft,
          canSend: true,
          promptContext: {
            skills: [swarmSkill],
            skillError: false,
            skillsLoading: false,
            refresh: vi.fn(async () => {}),
            selected: [],
            suggested: [],
            contexts: [],
            active: false,
            pending: false,
            references: undefined,
            sheet: null,
            setSheet: vi.fn(),
            updateSkill: vi.fn(),
            includeSkill: vi.fn(),
            removeSkill: vi.fn(),
            includeContext: vi.fn(),
            clear: vi.fn(),
            removeContext: vi.fn(),
            syncEditorTokens: vi.fn(),
            consumeSelection: vi.fn(),
          },
        }}
      />
    );

    const field = screen.getByRole("textbox", { name: "Message" });
    expect(field).toHaveAttribute("data-composer-input", "true");
    expect(field).toHaveValue(draft);

    const tokens = container.querySelectorAll(".nex-composer-token");
    expect(tokens).toHaveLength(3);
    expect(tokens[0]).toHaveAttribute("data-composer-token", "skill");
    expect(tokens[0]?.querySelector("svg")).not.toBeNull();
    expect(tokens[0]).toHaveTextContent("/swarm");
    expect(tokens[1]).toHaveAttribute("data-composer-token", "mention");
    expect(tokens[1]?.querySelector("svg")).not.toBeNull();
    expect(tokens[1]).toHaveTextContent("@src/App.tsx");
    expect(tokens[2]).toHaveAttribute("data-composer-token", "context");
    expect(tokens[2]?.querySelector("svg")).not.toBeNull();
    expect(tokens[2]).toHaveTextContent("@file");
  });

  it("inserts an inline atomic mention token from the @ menu and removes it cleanly with Backspace", async () => {
    const { container } = render(
      <StatefulComposer
        overrides={{
          draft: "Inspect ",
          workspace: workspaceStub({ root: "/repos/nexora" }),
        }}
      />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
    const listbox = screen.getByRole("listbox", {
      name: "Available context references",
    });
    fireEvent.click(within(listbox).getByRole("option", { name: /@nexora/ }));

    expect(field).toHaveValue("Inspect @nexora ");
    const token = container.querySelector('[data-token-canonical="@nexora"]');
    expect(token).not.toBeNull();
    expect(token?.querySelector("svg")).not.toBeNull();

    // Remove the trailing space, then Backspace deletes the entire `@nexora` token atomically.
    const bridge = field as HTMLElement & {
      setSelectionRange: (start: number, end: number) => void;
    };
    act(() => {
      bridge.setSelectionRange(15, 15);
    });
    fireEvent.keyDown(field, { key: "Backspace" });
    await waitFor(() => {
      expect(container.querySelector('[data-token-canonical="@nexora"]')).toBeNull();
      expect(field).toHaveValue("Inspect  ");
    });
  });

  it("places the caret after + -> Commands and + -> Mentions whether rAF fires before or after draft updates", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });
    const cancelRafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    const flushRaf = () => {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) {
        act(() => {
          cb(performance.now());
        });
      }
    };

    try {
      // 1. rAF fires BEFORE parent commits `draft` for `+ -> Commands` ("" -> "/").
      let pendingDraft = "";
      const deferredSlashProps = composerProps({
        draft: "",
        onDraftChange: (next) => {
          pendingDraft = next;
        },
      });
      const slashView = render(
        <LocaleProvider>
          <Composer {...deferredSlashProps} />
        </LocaleProvider>
      );
      const slashField = screen.getByRole("textbox", {
        name: "Message",
      }) as HTMLTextAreaElement;
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
      expect(pendingDraft).toBe("/");
      flushRaf();
      slashView.rerender(
        <LocaleProvider>
          <Composer {...deferredSlashProps} draft={pendingDraft} />
        </LocaleProvider>
      );
      expect(slashField).toHaveValue("/");
      expect(slashField.selectionStart).toBe(1);
      slashView.unmount();

      // 2. rAF fires BEFORE parent commits `draft` for `+ -> Mentions` ("hello" -> "hello @").
      pendingDraft = "hello";
      const deferredMentionProps = composerProps({
        draft: "hello",
        onDraftChange: (next) => {
          pendingDraft = next;
        },
      });
      const mentionView = render(
        <LocaleProvider>
          <Composer {...deferredMentionProps} />
        </LocaleProvider>
      );
      const mentionField = screen.getByRole("textbox", {
        name: "Message",
      }) as HTMLTextAreaElement;
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
      expect(pendingDraft).toBe("hello @");
      flushRaf();
      mentionView.rerender(
        <LocaleProvider>
          <Composer {...deferredMentionProps} draft={pendingDraft} />
        </LocaleProvider>
      );
      expect(mentionField).toHaveValue("hello @");
      expect(mentionField.selectionStart).toBe(7);
      mentionView.unmount();

      // 3. rAF fires AFTER parent commits `draft` for both `+ -> Commands` and `+ -> Mentions`.
      const statefulSlash = render(<StatefulComposer overrides={{ draft: "" }} />);
      const statefulSlashField = screen.getByRole("textbox", {
        name: "Message",
      }) as HTMLTextAreaElement;
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Commands/ }));
      flushRaf();
      expect(statefulSlashField).toHaveValue("/");
      expect(statefulSlashField.selectionStart).toBe(1);
      statefulSlash.unmount();

      const statefulMention = render(
        <StatefulComposer overrides={{ draft: "hello" }} />
      );
      const statefulMentionField = screen.getByRole("textbox", {
        name: "Message",
      }) as HTMLTextAreaElement;
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /Mentions/ }));
      flushRaf();
      expect(statefulMentionField).toHaveValue("hello @");
      expect(statefulMentionField.selectionStart).toBe(7);
      statefulMention.unmount();
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
    }
  });

  it("clamps caret against live Lexical text length on compositionEnd before parent draft re-renders", () => {
    let pendingDraft = "";
    const props = composerProps({
      draft: "",
      workspace: workspaceStub({ root: "/repos/nexora" }),
      attachments: [attachmentStub({ file_name: "notes.md" })],
      onDraftChange: (next) => {
        pendingDraft = next;
      },
    });
    const view = render(
      <LocaleProvider>
        <Composer {...props} />
      </LocaleProvider>
    );
    const field = screen.getByRole("textbox", { name: "Message" });

    fireEvent.compositionStart(field);
    fireEvent.change(field, { target: { value: "hi @nex", selectionStart: 7 } });
    expect(pendingDraft).toBe("hi @nex");

    // compositionEnd fires while parent `draft` prop is still "" (stale length 0).
    fireEvent.compositionEnd(field);

    // Once parent commits `draft`, caret must still be at 7 so `@nex` filters to `@nexora`.
    view.rerender(
      <LocaleProvider>
        <Composer {...props} draft={pendingDraft} />
      </LocaleProvider>
    );
    const listbox = screen.getByRole("listbox", {
      name: "Available context references",
    });
    expect(within(listbox).getByRole("option", { name: /@nexora/ })).toBeInTheDocument();
    expect(within(listbox).queryByRole("option", { name: /@notes\.md/ })).toBeNull();
  });

  it("removes a pre-mounted skill token from explicit on first Backspace and aligns skill preview to start", async () => {
    const swarmSkill: PromptSkill = {
      name: "swarm",
      description: "Multi-agent swarm coordinator",
      scope: "personal",
      path: "swarm/SKILL.md",
      reference: { source_id: "swarm-skill", revision: "rev-1" },
      sha256: "hash",
      commit: null,
      enabled: true,
      trusted: true,
      auto_select: false,
    };
    vi.mocked(listPromptSkills).mockResolvedValue([swarmSkill]);

    let latestStore: ComposerPromptDraft = {
      workspaceRoot: "/repo",
      explicit: [swarmSkill],
      contexts: [],
      excluded: [],
    };
    const storeUpdateSpy = vi.fn(
      (edit: (current?: ComposerPromptDraft) => ComposerPromptDraft | undefined) => {
        const next = edit(latestStore);
        if (next) latestStore = next;
      }
    );

    function PreMountedSkillHarness() {
      const [draft, setDraft] = useState("/swarm help");
      const [storeValue, setStoreValue] = useState<ComposerPromptDraft>(latestStore);
      const promptContext = useComposerContext(1, "/repo", draft, false, {
        value: storeValue,
        update: (edit) => {
          storeUpdateSpy(edit);
          setStoreValue((current) => edit(current) ?? current);
        },
      });
      // Mount Composer once skills are loaded so `initialConfig.editorState`
      // hydrates `/swarm` directly as a mounted TokenNode.
      if (promptContext.skillsLoading) return null;
      return (
        <LocaleProvider>
          <Composer
            {...composerProps({
              conversationId: 1,
              draft,
              canSend: true,
              onDraftChange: setDraft,
              workspace: workspaceStub({ root: "/repo" }),
              promptContext,
            })}
          />
        </LocaleProvider>
      );
    }

    const { container } = render(<PreMountedSkillHarness />);
    const field = await screen.findByRole("textbox", { name: "Message" });

    // Token is present from initial mount without triggering updateDraft.
    const token = container.querySelector('[data-token-canonical="/swarm"]') as HTMLElement | null;
    expect(token).not.toBeNull();
    expect(storeUpdateSpy).not.toHaveBeenCalled();

    // Skill hover card uses align="start" so it does not clip off the left viewport edge.
    fireEvent.mouseEnter(token!);
    const openBubble = document.body.querySelector(
      '[data-slot="tooltip-bubble"][data-state="open"]'
    );
    expect(openBubble).not.toBeNull();
    expect(openBubble).toHaveAttribute("data-align", "start");

    // First Backspace immediately after the pre-mounted `/swarm` token removes it and drops it from explicit.
    const bridge = field as HTMLElement & {
      setSelectionRange: (start: number, end: number) => void;
    };
    act(() => {
      bridge.setSelectionRange(6, 6);
    });
    fireEvent.keyDown(field, { key: "Backspace" });

    await waitFor(() => {
      expect(container.querySelector('[data-token-canonical="/swarm"]')).toBeNull();
      expect(latestStore.explicit).toHaveLength(0);
    });
  });
});
