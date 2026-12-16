import { createRef, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerEditor,
  parseInlineTokens,
  segmentsToCanonicalText,
  type ComposerEditorHandle,
  type TokenCatalog,
} from "./index";

afterEach(cleanup);

function makeCatalog(overrides: Partial<TokenCatalog> = {}): TokenCatalog {
  return {
    skillNames: new Set(["swarm", "read", "animate"]),
    mentionIcons: new Map([
      ["@file", "file"],
      ["@folder", "folder"],
      ["@diff", "diff"],
      ["@symbol", "symbol"],
      ["@nexora", "workspace"],
      ["@notes.md", "attachment"],
    ]),
    ...overrides,
  };
}

function EditorHarness({
  initialDraft = "",
  disabled = false,
  canAttach = true,
  isActive = true,
  conversationId = 1,
  catalog = makeCatalog(),
  editorRef,
  onDraftChange,
  onKeyDown,
  onPasteFiles,
  onDropPaths,
}: {
  initialDraft?: string;
  disabled?: boolean;
  canAttach?: boolean;
  isActive?: boolean;
  conversationId?: number | null;
  catalog?: TokenCatalog;
  editorRef?: React.RefObject<ComposerEditorHandle | null>;
  onDraftChange?: (next: string) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
  onPasteFiles?: (files: File[]) => void;
  onDropPaths?: (paths: string[]) => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <div className="nex-composer-shell">
      <div className="nex-composer-field">
        <ComposerEditor
          ref={editorRef}
          draft={draft}
          placeholder="Ask anything, or describe a task"
          ariaLabel="Message"
          disabled={disabled}
          isActive={isActive}
          conversationId={conversationId}
          canAttach={canAttach}
          catalog={catalog}
          onDraftInput={(value) => {
            setDraft(value);
            onDraftChange?.(value);
          }}
          onKeyDown={onKeyDown}
          onPasteFiles={onPasteFiles}
          onDropPaths={onDropPaths}
        />
      </div>
    </div>
  );
}

describe("tokenParser — canonical inline token parsing", () => {
  it("tokenizes mid-prompt /skill and @file references while preserving exact canonical round-trip", () => {
    const catalog = makeCatalog();
    const input = "сделай калькулятор /swarm крутой with @src/App.tsx and @file";
    const segments = parseInlineTokens(input, { catalog });

    expect(segmentsToCanonicalText(segments)).toBe(input);
    const tokens = segments.filter((s) => s.type === "token");
    expect(tokens).toHaveLength(3);
    expect(tokens[0]?.payload).toMatchObject({
      kind: "skill",
      label: "/swarm",
      canonical: "/swarm",
      icon: "skill",
    });
    expect(tokens[1]?.payload).toMatchObject({
      kind: "mention",
      label: "@src/App.tsx",
      canonical: "@src/App.tsx",
      icon: "file",
    });
    expect(tokens[2]?.payload).toMatchObject({
      kind: "context",
      label: "@file",
      canonical: "@file",
      icon: "file",
    });
  });

  it("never tokenizes built-in slash commands, emails, URLs, or active trigger queries", () => {
    const catalog = makeCatalog();
    expect(
      parseInlineTokens("/compact", { catalog }).every((s) => s.type === "text")
    ).toBe(true);
    expect(
      parseInlineTokens("/@file", { catalog }).every((s) => s.type === "text")
    ).toBe(true);
    expect(
      parseInlineTokens("contact user@example.com or https://example.com/swarm", {
        catalog,
      }).every((s) => s.type === "text")
    ).toBe(true);
    expect(
      parseInlineTokens("Keep @fi and this", {
        catalog,
        activeCaret: 8,
        preserveActiveQuery: true,
      }).every((s) => s.type === "text")
    ).toBe(true);
  });
});

describe("ComposerEditor — Lexical inline icon tokens & editing contracts", () => {
  it("renders inline /skill and @file tokens with monochrome icon + label and canonical text round-trip", () => {
    const draft = "Refactor /swarm in @src/App.tsx using @file";
    const { container } = render(<EditorHarness initialDraft={draft} />);

    const field = screen.getByRole("textbox", { name: "Message" });
    expect(field).toHaveAttribute("data-composer-input", "true");
    expect(field).toHaveValue(draft);

    const tokens = container.querySelectorAll(".nex-composer-token");
    expect(tokens).toHaveLength(3);

    expect(tokens[0]).toHaveAttribute("data-composer-token", "skill");
    expect(tokens[0]).toHaveAttribute("data-token-canonical", "/swarm");
    expect(tokens[0]?.querySelector("svg")).not.toBeNull();
    expect(tokens[0]?.querySelector(".nex-composer-token-label")).toHaveTextContent(
      "/swarm"
    );

    expect(tokens[1]).toHaveAttribute("data-composer-token", "mention");
    expect(tokens[1]).toHaveAttribute("data-token-canonical", "@src/App.tsx");
    expect(tokens[1]?.querySelector("svg")).not.toBeNull();
    expect(tokens[1]?.querySelector(".nex-composer-token-label")).toHaveTextContent(
      "@src/App.tsx"
    );

    expect(tokens[2]).toHaveAttribute("data-composer-token", "context");
    expect(tokens[2]).toHaveAttribute("data-token-canonical", "@file");
    expect(tokens[2]?.querySelector("svg")).not.toBeNull();
  });

  it("removes a whole inline token atomically on Backspace and Delete, and steps over it with arrows", async () => {
    const editorRef = createRef<ComposerEditorHandle>();
    const onDraftChange = vi.fn();
    const { container } = render(
      <EditorHarness
        initialDraft="Run /swarm now"
        editorRef={editorRef}
        onDraftChange={onDraftChange}
      />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(1);

    // Place caret immediately after `/swarm` (offset 10: "Run " = 4, "/swarm" = 6).
    act(() => {
      editorRef.current?.setCaretOffset(10);
    });
    expect(editorRef.current?.getTextLength()).toBe(14);
    expect(editorRef.current?.getCaretOffset()).toBe(10);

    // ArrowLeft steps across the entire `/swarm` token as one atomic unit (10 -> 4).
    fireEvent.keyDown(field, { key: "ArrowLeft" });
    await waitFor(() => expect(editorRef.current?.getCaretOffset()).toBe(4));

    // ArrowRight steps back across `/swarm` as one atomic unit (4 -> 10).
    fireEvent.keyDown(field, { key: "ArrowRight" });
    await waitFor(() => expect(editorRef.current?.getCaretOffset()).toBe(10));

    // Backspace removes the whole `/swarm` token cleanly in one press.
    fireEvent.keyDown(field, { key: "Backspace" });
    await waitFor(() => {
      expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(0);
      expect(field).toHaveValue("Run  now");
    });
    expect(editorRef.current?.getTextLength()).toBe(8);
    expect(onDraftChange).toHaveBeenLastCalledWith("Run  now");

    // Re-insert a token via handle at offset 4 (before " now") and test forward Delete atomicity.
    act(() => {
      editorRef.current?.insertToken(
        {
          kind: "context",
          id: "context:file",
          label: "@file",
          canonical: "@file",
          icon: "file",
        },
        { start: 4, end: 4 },
        false
      );
    });
    expect(field).toHaveValue("Run @file now");
    expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(1);

    act(() => {
      editorRef.current?.setCaretOffset(4);
    });
    fireEvent.keyDown(field, { key: "Delete" });
    await waitFor(() => {
      expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(0);
      expect(field).toHaveValue("Run  now");
    });
  });

  it("routes image/file pastes to onPasteFiles and strips HTML on plain text paste", async () => {
    const onPasteFiles = vi.fn();
    const onDraftChange = vi.fn();
    const editorRef = createRef<ComposerEditorHandle>();
    render(
      <EditorHarness
        initialDraft="Note: "
        editorRef={editorRef}
        onPasteFiles={onPasteFiles}
        onDraftChange={onDraftChange}
      />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    act(() => {
      editorRef.current?.setCaretOffset(6);
    });

    // 1. Plain text paste with HTML payload -> inserts plain text only (no HTML elements).
    fireEvent.paste(field, {
      clipboardData: {
        items: [],
        files: [],
        getData: (type: string) =>
          type === "text/plain"
            ? "plain line"
            : "<b>bold html</b><script>alert(1)</script>",
      },
    });
    expect(onPasteFiles).not.toHaveBeenCalled();
    await waitFor(() => expect(field).toHaveValue("Note: plain line"));
    expect(field.querySelector("b")).toBeNull();
    expect(field.querySelector("script")).toBeNull();

    // 2. Image file paste -> forwarded to onPasteFiles, prevented from inserting text.
    const shot = new File(["png"], "clip.png", { type: "image/png" });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => shot }],
        files: [shot],
        getData: () => "",
      },
    });
    act(() => {
      field.dispatchEvent(pasteEvent);
    });
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onPasteFiles).toHaveBeenCalledWith([shot]);
    expect(field).toHaveValue("Note: plain line");
  });

  it("guards IME composition on keyDown and empty-field placeholder state", () => {
    const onKeyDown = vi.fn();
    render(<EditorHarness initialDraft="" onKeyDown={onKeyDown} />);
    const field = screen.getByRole("textbox", { name: "Message" });
    expect(field).toHaveAttribute("data-empty", "true");

    fireEvent.compositionStart(field);
    expect(field).toHaveAttribute("data-empty", "false");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onKeyDown).not.toHaveBeenCalled();

    fireEvent.compositionEnd(field);
    expect(field).toHaveAttribute("data-empty", "true");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("supports undo and redo through Lexical HistoryPlugin", async () => {
    const editorRef = createRef<ComposerEditorHandle>();
    const onDraftChange = vi.fn();
    render(
      <EditorHarness
        initialDraft="Start "
        editorRef={editorRef}
        onDraftChange={onDraftChange}
      />
    );
    const field = screen.getByRole("textbox", { name: "Message" });
    field.focus();
    act(() => {
      editorRef.current?.setCaretOffset(6);
    });

    // Paste creates a dedicated history entry via PASTE_TAG.
    fireEvent.paste(field, {
      clipboardData: {
        items: [],
        files: [],
        getData: (type: string) => (type === "text/plain" ? "more text" : ""),
      },
    });
    await waitFor(() => expect(field).toHaveValue("Start more text"));

    // Ctrl+Z undoes the paste back to "Start ".
    fireEvent.keyDown(field, { key: "z", ctrlKey: true });
    await waitFor(() => expect(field).toHaveValue("Start "));

    // Ctrl+Shift+Z redoes back to "Start more text".
    fireEvent.keyDown(field, { key: "z", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(field).toHaveValue("Start more text"));
  });

  it("syncs external draft updates cleanly and keeps split-pane editor instances isolated", () => {
    function ControlledSplit() {
      const [left, setLeft] = useState("Left /swarm");
      const [right, setRight] = useState("Right @file");
      return (
        <div>
          <button type="button" onClick={() => setLeft("")}>
            Clear left
          </button>
          <button type="button" onClick={() => setRight("Staged @notes.md")}>
            Stage right
          </button>
          <div data-testid="left">
            <ComposerEditor
              draft={left}
              placeholder="Ask anything, or describe a task"
              ariaLabel="Left message"
              disabled={false}
              isActive
              conversationId={1}
              canAttach
              catalog={makeCatalog()}
              onDraftInput={(value) => setLeft(value)}
            />
          </div>
          <div data-testid="right">
            <ComposerEditor
              draft={right}
              placeholder="Ask anything, or describe a task"
              ariaLabel="Right message"
              disabled={false}
              isActive={false}
              conversationId={2}
              canAttach
              catalog={makeCatalog()}
              onDraftInput={(value) => setRight(value)}
            />
          </div>
        </div>
      );
    }

    render(<ControlledSplit />);
    const leftField = screen.getByRole("textbox", { name: "Left message" });
    const rightField = screen.getByRole("textbox", { name: "Right message" });

    expect(leftField).toHaveAttribute("data-composer-active", "true");
    expect(rightField).toHaveAttribute("data-composer-active", "false");
    expect(leftField).toHaveValue("Left /swarm");
    expect(rightField).toHaveValue("Right @file");

    fireEvent.click(screen.getByRole("button", { name: "Clear left" }));
    expect(leftField).toHaveValue("");
    expect(leftField).toHaveAttribute("data-empty", "true");
    expect(rightField).toHaveValue("Right @file");

    fireEvent.click(screen.getByRole("button", { name: "Stage right" }));
    expect(rightField).toHaveValue("Staged @notes.md");
    expect(
      screen
        .getByTestId("right")
        .querySelector('[data-token-canonical="@notes.md"]')
    ).not.toBeNull();
  });

  it("focuses the editor and selects a token on mouseDown when unfocused, and is a no-op when disabled", async () => {
    const onDraftChange = vi.fn();
    const { container, rerender } = render(
      <div>
        <button type="button">Outside</button>
        <EditorHarness
          initialDraft="Run /swarm now"
          onDraftChange={onDraftChange}
        />
      </div>
    );

    const outside = screen.getByRole("button", { name: "Outside" });
    const field = screen.getByRole("textbox", { name: "Message" });
    const token = container.querySelector<HTMLElement>(".nex-composer-token");
    expect(token).not.toBeNull();

    // Start with focus outside the editor.
    outside.focus();
    expect(document.activeElement).toBe(outside);

    // Clicking the token focuses the Lexical root and selects the node.
    fireEvent.mouseDown(token!);
    expect(document.activeElement).toBe(field);
    await waitFor(() => {
      expect(token).toHaveClass("is-selected");
    });

    // Pressing Backspace immediately removes the selected token atomically.
    fireEvent.keyDown(field, { key: "Backspace" });
    await waitFor(() => {
      expect(container.querySelectorAll(".nex-composer-token")).toHaveLength(0);
      expect(field).toHaveValue("Run  now");
    });
    expect(onDraftChange).toHaveBeenLastCalledWith("Run  now");

    // Disabled / non-editable editor: mouseDown on a token is a strict no-op.
    rerender(
      <div>
        <button type="button">Outside</button>
        <EditorHarness
          key="disabled-instance"
          initialDraft="Check /swarm locked"
          disabled
        />
      </div>
    );
    const disabledField = screen.getByRole("textbox", { name: "Message" });
    const disabledToken = container.querySelector<HTMLElement>(
      ".nex-composer-token"
    );
    expect(disabledToken).not.toBeNull();

    outside.focus();
    expect(document.activeElement).toBe(outside);

    fireEvent.mouseDown(disabledToken!);
    expect(document.activeElement).toBe(outside);
    expect(document.activeElement).not.toBe(disabledField);
    expect(disabledToken).not.toHaveClass("is-selected");
  });
});
