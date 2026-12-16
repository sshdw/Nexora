import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  PASTE_TAG,
  REDO_COMMAND,
  SELECTION_CHANGE_COMMAND,
  TextNode,
  UNDO_COMMAND,
  type LexicalEditor,
} from "lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $createTokenNode, $isTokenNode } from "./TokenNode";
import {
  $findAdjacentTokenNode,
  $getCanonicalCaretOffset,
  $populateRootFromDraft,
  $setRangeSelectionAtCanonicalOffsets,
  $setSelectionAtCanonicalOffset,
} from "./selectionUtils";
import { parseInlineTokens } from "./tokenParser";
import type { ComposerEditorHandle, TokenCatalog, TokenPayload } from "./types";

const EXTERNAL_SYNC_TAG = "nexora-external-sync";

export interface TokenEditingPluginProps {
  catalogRef: MutableRefObject<TokenCatalog>;
  composingRef: MutableRefObject<boolean>;
  suppressAutoTokenRef: MutableRefObject<boolean>;
}

/**
 * Enforces atomic token editing (Backspace/Delete removes whole token,
 * Left/Right arrow keys step over tokens as one unit), guards plain Enter
 * so Composer owns submit/menu activation, and converts completed inline
 * `/skill` and `@mention` tokens followed by whitespace into `TokenNode`s.
 */
export function TokenEditingPlugin({
  catalogRef,
  composingRef,
  suppressAutoTokenRef,
}: TokenEditingPluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const removeBackspace = editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event) => {
        const selection = $getSelection();
        if ($isNodeSelection(selection)) {
          const nodes = selection.getNodes().filter($isTokenNode);
          if (nodes.length > 0) {
            event?.preventDefault();
            const first = nodes[0]!;
            const parent = first.getParent();
            const index = first.getIndexWithinParent();
            for (const node of nodes) {
              node.remove();
            }
            if ($isParagraphNode(parent)) {
              const prev = index > 0 ? parent.getChildAtIndex(index - 1) : null;
              if ($isTextNode(prev)) {
                prev.selectEnd();
              } else {
                parent.select(
                  Math.min(index, parent.getChildrenSize()),
                  Math.min(index, parent.getChildrenSize())
                );
              }
            }
            return true;
          }
        }

        const adjacent = $findAdjacentTokenNode("backward");
        if (adjacent) {
          event?.preventDefault();
          const { token, parent, index } = adjacent;
          token.remove();
          const prev = index > 0 ? parent.getChildAtIndex(index - 1) : null;
          if ($isTextNode(prev)) {
            prev.selectEnd();
          } else {
            parent.select(
              Math.min(index, parent.getChildrenSize()),
              Math.min(index, parent.getChildrenSize())
            );
          }
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    const removeDelete = editor.registerCommand(
      KEY_DELETE_COMMAND,
      (event) => {
        const selection = $getSelection();
        if ($isNodeSelection(selection)) {
          const nodes = selection.getNodes().filter($isTokenNode);
          if (nodes.length > 0) {
            event?.preventDefault();
            const first = nodes[0]!;
            const parent = first.getParent();
            const index = first.getIndexWithinParent();
            for (const node of nodes) {
              node.remove();
            }
            if ($isParagraphNode(parent)) {
              const next = parent.getChildAtIndex(index);
              if ($isTextNode(next)) {
                next.select(0, 0);
              } else {
                parent.select(
                  Math.min(index, parent.getChildrenSize()),
                  Math.min(index, parent.getChildrenSize())
                );
              }
            }
            return true;
          }
        }

        const adjacent = $findAdjacentTokenNode("forward");
        if (adjacent) {
          event?.preventDefault();
          const { token, parent, index } = adjacent;
          token.remove();
          const next = parent.getChildAtIndex(index);
          if ($isTextNode(next)) {
            next.select(0, 0);
          } else {
            parent.select(
              Math.min(index, parent.getChildrenSize()),
              Math.min(index, parent.getChildrenSize())
            );
          }
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    const removeArrowLeft = editor.registerCommand(
      KEY_ARROW_LEFT_COMMAND,
      (event) => {
        if (event?.shiftKey) return false;
        const selection = $getSelection();

        if ($isNodeSelection(selection)) {
          const first = selection.getNodes()[0];
          if ($isTokenNode(first)) {
            const parent = first.getParent();
            if ($isParagraphNode(parent)) {
              event?.preventDefault();
              const index = first.getIndexWithinParent();
              const prev = index > 0 ? parent.getChildAtIndex(index - 1) : null;
              if ($isTextNode(prev)) {
                prev.selectEnd();
              } else {
                parent.select(index, index);
              }
              return true;
            }
          }
          return false;
        }

        const adjacent = $findAdjacentTokenNode("backward");
        if (adjacent) {
          event?.preventDefault();
          const { parent, index } = adjacent;
          const prev = index > 0 ? parent.getChildAtIndex(index - 1) : null;
          if ($isTextNode(prev)) {
            prev.selectEnd();
          } else {
            parent.select(index, index);
          }
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    const removeArrowRight = editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        if (event?.shiftKey) return false;
        const selection = $getSelection();

        if ($isNodeSelection(selection)) {
          const nodes = selection.getNodes();
          const last = nodes[nodes.length - 1];
          if ($isTokenNode(last)) {
            const parent = last.getParent();
            if ($isParagraphNode(parent)) {
              event?.preventDefault();
              const nextIndex = last.getIndexWithinParent() + 1;
              const next = parent.getChildAtIndex(nextIndex);
              if ($isTextNode(next)) {
                next.select(0, 0);
              } else {
                parent.select(nextIndex, nextIndex);
              }
              return true;
            }
          }
          return false;
        }

        const adjacent = $findAdjacentTokenNode("forward");
        if (adjacent) {
          event?.preventDefault();
          const { parent, index } = adjacent;
          const nextIndex = index + 1;
          const next = parent.getChildAtIndex(nextIndex);
          if ($isTextNode(next)) {
            next.select(0, 0);
          } else {
            parent.select(nextIndex, nextIndex);
          }
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    const removeEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (composingRef.current || editor.isComposing()) {
          return true;
        }
        // Plain Enter is handled by Composer (submit / menu select / steer).
        // Shift+Enter falls through to PlainTextPlugin to insert a LineBreakNode.
        if (!event?.shiftKey) {
          event?.preventDefault();
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    const removeTransform = editor.registerNodeTransform(TextNode, (textNode) => {
      if (
        composingRef.current ||
        editor.isComposing() ||
        suppressAutoTokenRef.current
      ) {
        return;
      }
      const raw = textNode.getTextContent();
      if (!raw.includes("/") && !raw.includes("@")) return;
      // Only auto-tokenize during typing when whitespace exists after a token.
      if (!/\s/.test(raw)) return;

      const selection = $getSelection();
      let localCaret: number | null = null;
      if (
        $isRangeSelection(selection) &&
        selection.isCollapsed() &&
        selection.anchor.key === textNode.getKey()
      ) {
        localCaret = selection.anchor.offset;
      }

      const segments = parseInlineTokens(raw, {
        catalog: catalogRef.current,
        activeCaret: localCaret,
        preserveActiveQuery: true,
      });

      const hasToken = segments.some((segment) => segment.type === "token");
      if (!hasToken) return;

      // Ensure at least one token is genuinely completed (followed by trailing content).
      let offset = 0;
      let anyCompleted = false;
      for (const segment of segments) {
        const len =
          segment.type === "text"
            ? segment.text.length
            : segment.payload.canonical.length;
        if (segment.type === "token" && offset + len < raw.length) {
          anyCompleted = true;
          break;
        }
        offset += len;
      }
      if (!anyCompleted) return;

      const hadSelection = localCaret !== null;
      const savedCaret = localCaret ?? 0;

      const createdNodes: Array<{
        node: TextNode | ReturnType<typeof $createTokenNode>;
        start: number;
        end: number;
      }> = [];
      let cursor = 0;
      for (const segment of segments) {
        if (segment.type === "text") {
          const node = $createTextNode(segment.text);
          createdNodes.push({
            node,
            start: cursor,
            end: cursor + segment.text.length,
          });
          cursor += segment.text.length;
        } else {
          const node = $createTokenNode(segment.payload);
          createdNodes.push({
            node,
            start: cursor,
            end: cursor + segment.payload.canonical.length,
          });
          cursor += segment.payload.canonical.length;
        }
      }

      if (createdNodes.length === 0) return;

      const anchorNode = textNode;
      for (let i = 0; i < createdNodes.length; i += 1) {
        const nextNode = createdNodes[i]!.node;
        if (i === 0) {
          anchorNode.replace(nextNode);
        } else {
          createdNodes[i - 1]!.node.insertAfter(nextNode);
        }
      }

      if (hadSelection) {
        for (const entry of createdNodes) {
          if (
            $isTextNode(entry.node) &&
            savedCaret >= entry.start &&
            savedCaret <= entry.end
          ) {
            const local = savedCaret - entry.start;
            entry.node.select(local, local);
            return;
          }
        }
        const last = createdNodes[createdNodes.length - 1]!.node;
        if ($isTextNode(last)) {
          last.selectEnd();
        } else {
          const parent = last.getParent();
          if ($isParagraphNode(parent)) {
            const idx = last.getIndexWithinParent() + 1;
            parent.select(idx, idx);
          }
        }
      }
    });

    return () => {
      removeBackspace();
      removeDelete();
      removeArrowLeft();
      removeArrowRight();
      removeEnter();
      removeTransform();
    };
  }, [catalogRef, composingRef, editor, suppressAutoTokenRef]);

  return null;
}

export interface PastePluginProps {
  canAttach: boolean;
  onDropPaths?: (paths: string[]) => void;
  onPasteFiles?: (files: File[]) => void;
}

function insertPlainTextAtSelection(plainText: string): void {
  const sanitized = plainText.replace(/\r\n?/g, "\n");
  let selection = $getSelection();

  if ($isNodeSelection(selection)) {
    const nodes = selection.getNodes();
    const first = nodes[0];
    const parent = first?.getParent();
    const index = first ? first.getIndexWithinParent() : 0;
    for (const node of nodes) {
      node.remove();
    }
    if ($isParagraphNode(parent)) {
      parent.select(
        Math.min(index, parent.getChildrenSize()),
        Math.min(index, parent.getChildrenSize())
      );
    }
    selection = $getSelection();
  }

  if (!$isRangeSelection(selection)) {
    const root = $getRoot();
    let para = root.getFirstChild();
    if (!para || !$isParagraphNode(para)) {
      root.clear();
      para = $createParagraphNode();
      root.append(para);
    }
    para.selectEnd();
    selection = $getSelection();
  }

  if (!$isRangeSelection(selection)) return;

  const lines = sanitized.split("\n");
  if (lines.length === 1) {
    selection.insertText(lines[0] ?? "");
    return;
  }

  const nodes = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) nodes.push($createLineBreakNode());
    const line = lines[i] ?? "";
    if (line.length > 0) nodes.push($createTextNode(line));
  }
  selection.insertNodes(nodes);
}

/**
 * Routes clipboard files/images to `onDropPaths` / `onPasteFiles` and inserts
 * sanitized plain text (never rich HTML) for text pastes.
 */
export function PastePlugin({
  canAttach,
  onDropPaths,
  onPasteFiles,
}: PastePluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        const clipboardData =
          event && "clipboardData" in event
            ? (event as ClipboardEvent).clipboardData
            : null;
        if (!clipboardData) return false;

        const pastedFiles: File[] = [];
        const seen = new Set<File>();
        const items = Array.from(clipboardData.items ?? []);
        for (const item of items) {
          if (item.kind !== "file") continue;
          const file = item.getAsFile();
          if (file && !seen.has(file)) {
            seen.add(file);
            pastedFiles.push(file);
          }
        }
        if (pastedFiles.length === 0) {
          for (const file of Array.from(clipboardData.files ?? [])) {
            if (!seen.has(file)) {
              seen.add(file);
              pastedFiles.push(file);
            }
          }
        }

        const plainText = clipboardData.getData?.("text/plain") ?? "";

        if (pastedFiles.length > 0) {
          if (canAttach) {
            const paths: string[] = [];
            const blobs: File[] = [];
            for (const file of pastedFiles) {
              const nativePath = (file as File & { path?: unknown }).path;
              if (
                typeof nativePath === "string" &&
                nativePath.trim() !== ""
              ) {
                paths.push(nativePath.trim());
              } else {
                blobs.push(file);
              }
            }
            if (paths.length > 0 && onDropPaths) {
              onDropPaths(paths);
            }
            if (blobs.length > 0 && onPasteFiles) {
              onPasteFiles(blobs);
            } else if (paths.length > 0 && !onDropPaths && onPasteFiles) {
              onPasteFiles(pastedFiles);
            }
          }
          event.preventDefault();
          if (plainText.length > 0) {
            editor.update(
              () => {
                insertPlainTextAtSelection(plainText);
              },
              { discrete: true, tag: PASTE_TAG }
            );
          }
          return true;
        }

        event.preventDefault();
        if (plainText.length > 0) {
          editor.update(
            () => {
              insertPlainTextAtSelection(plainText);
            },
            { discrete: true, tag: PASTE_TAG }
          );
        }
        return true;
      },
      COMMAND_PRIORITY_HIGH
    );
  }, [canAttach, editor, onDropPaths, onPasteFiles]);

  return null;
}

export interface ControlledSyncPluginProps {
  draft: string;
  disabled: boolean;
  conversationId: number | null;
  placeholder: string;
  catalogRef: MutableRefObject<TokenCatalog>;
  composingRef: MutableRefObject<boolean>;
  suppressAutoTokenRef: MutableRefObject<boolean>;
  canonicalTextRef: MutableRefObject<string>;
  caretOffsetRef: MutableRefObject<number>;
  lastEmittedDraftRef: MutableRefObject<string>;
  rootElementRef: RefObject<HTMLDivElement | null>;
  editorHandleRef: RefObject<ComposerEditorHandle | null> | ((instance: ComposerEditorHandle | null) => void) | null;
  onDraftInput: (value: string, caretOffset: number) => void;
  onSelectionChange?: (
    caretOffset: number,
    collapsed: boolean,
    text: string
  ) => void;
  onTokensChange?: (tokens: TokenPayload[]) => void;
  onAutoGrow?: (element: HTMLElement) => void;
}

function adjustHeight(element: HTMLElement): void {
  element.style.height = "auto";
  if (element.scrollHeight > 0) {
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`;
  }
}

export function ControlledSyncPlugin({
  draft,
  disabled,
  conversationId,
  placeholder,
  catalogRef,
  composingRef,
  suppressAutoTokenRef,
  canonicalTextRef,
  caretOffsetRef,
  lastEmittedDraftRef,
  rootElementRef,
  editorHandleRef,
  onDraftInput,
  onSelectionChange,
  onTokensChange,
  onAutoGrow,
}: ControlledSyncPluginProps): null {
  const [editor] = useLexicalComposerContext();
  const prevConversationIdRef = useRef(conversationId);
  const lastTokenIdsSigRef = useRef<string | null>(null);
  const onTokensChangeRef = useRef(onTokensChange);
  onTokensChangeRef.current = onTokensChange;

  // Keep Lexical editability in sync with disabled prop.
  useEffect(() => {
    editor.setEditable(!disabled);
  }, [disabled, editor]);

  // Clear undo/redo history when switching conversations in a reused pane.
  useEffect(() => {
    if (prevConversationIdRef.current !== conversationId) {
      prevConversationIdRef.current = conversationId;
      lastTokenIdsSigRef.current = null;
      editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
    }
  }, [conversationId, editor]);

  // Seed initial token baseline on mount and whenever conversationId resets so
  // tokens present in `initialConfig.editorState` are tracked before the first
  // Backspace/Delete.
  useEffect(() => {
    const notifyTokens = onTokensChangeRef.current;
    if (!notifyTokens) return;
    const tokens = extractEditorTokens(editor);
    const sig = tokens.map((token) => token.id).join("\0");
    lastTokenIdsSigRef.current = sig;
    notifyTokens(tokens);
  }, [conversationId, editor]);

  // Synchronize external `draft` prop changes into Lexical without infinite loops.
  useLayoutEffect(() => {
    canonicalTextRef.current = draft;
    if (draft === lastEmittedDraftRef.current) {
      const el = rootElementRef.current;
      if (el) {
        el.dataset.empty = draft.length === 0 ? "true" : "false";
        (onAutoGrow ?? adjustHeight)(el);
      }
      return;
    }

    const hadFocus =
      rootElementRef.current !== null &&
      document.activeElement === rootElementRef.current;
    const prevCaret = caretOffsetRef.current;

    lastEmittedDraftRef.current = draft;
    suppressAutoTokenRef.current = true;
    try {
      editor.update(
        () => {
          $populateRootFromDraft(draft, {
            catalog: catalogRef.current,
            preserveActiveQuery: false,
          });
          if (draft.length === 0) {
            caretOffsetRef.current = $setSelectionAtCanonicalOffset(0);
          } else if (hadFocus) {
            caretOffsetRef.current = $setSelectionAtCanonicalOffset(
              Math.min(prevCaret, draft.length)
            );
          } else {
            caretOffsetRef.current = draft.length;
          }
        },
        { discrete: true, tag: EXTERNAL_SYNC_TAG }
      );
    } finally {
      suppressAutoTokenRef.current = false;
    }

    const el = rootElementRef.current;
    if (el) {
      el.dataset.empty = draft.length === 0 ? "true" : "false";
      (onAutoGrow ?? adjustHeight)(el);
    }
  }, [
    canonicalTextRef,
    caretOffsetRef,
    catalogRef,
    draft,
    editor,
    lastEmittedDraftRef,
    onAutoGrow,
    rootElementRef,
    suppressAutoTokenRef,
  ]);

  // Keep placeholder DOM attribute synced for accessibility + test contracts.
  useLayoutEffect(() => {
    const el = rootElementRef.current;
    if (!el) return;
    el.setAttribute("placeholder", placeholder);
    el.setAttribute("aria-placeholder", placeholder);
    el.dataset.placeholder = placeholder;
    el.dataset.empty =
      canonicalTextRef.current.length === 0 && !composingRef.current
        ? "true"
        : "false";
  }, [canonicalTextRef, composingRef, placeholder, rootElementRef]);

  // Listen to Lexical updates (user typing, paste, undo/redo, atomic token delete).
  useEffect(() => {
    const removeUpdate = editor.registerUpdateListener(
      ({ editorState, tags }) => {
        const notifyTokens = onTokensChangeRef.current;
        if (notifyTokens) {
          const tokens = extractEditorTokens(editor);
          const sig = tokens.map((token) => token.id).join("\0");
          if (sig !== lastTokenIdsSigRef.current) {
            lastTokenIdsSigRef.current = sig;
            notifyTokens(tokens);
          }
        }
        if (tags.has(EXTERNAL_SYNC_TAG)) return;
        let nextText = "";
        let nextCaret = 0;
        editorState.read(() => {
          nextText = $getRoot().getTextContent();
          nextCaret = $getCanonicalCaretOffset();
        });
        canonicalTextRef.current = nextText;
        caretOffsetRef.current = nextCaret;
        const el = rootElementRef.current;
        if (el) {
          el.dataset.empty =
            nextText.length === 0 && !composingRef.current ? "true" : "false";
          (onAutoGrow ?? adjustHeight)(el);
        }
        if (nextText !== lastEmittedDraftRef.current) {
          lastEmittedDraftRef.current = nextText;
          onDraftInput(nextText, nextCaret);
        }
      }
    );

    const removeSelection = editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => {
        const nextText = $getRoot().getTextContent();
        const nextCaret = $getCanonicalCaretOffset();
        const selection = $getSelection();
        const collapsed = $isRangeSelection(selection)
          ? selection.isCollapsed()
          : true;
        canonicalTextRef.current = nextText;
        caretOffsetRef.current = nextCaret;
        onSelectionChange?.(nextCaret, collapsed, nextText);
        return false;
      },
      COMMAND_PRIORITY_HIGH
    );

    return () => {
      removeUpdate();
      removeSelection();
    };
  }, [
    canonicalTextRef,
    caretOffsetRef,
    composingRef,
    editor,
    lastEmittedDraftRef,
    onAutoGrow,
    onDraftInput,
    onSelectionChange,
    rootElementRef,
  ]);

  // Expose imperative handle to Composer.tsx.
  useImperativeHandle(
    editorHandleRef,
    () => ({
      focus: () => {
        const el = rootElementRef.current;
        if (!el) return;
        el.focus();
      },
      getElement: () => rootElementRef.current,
      getTextLength: () =>
        editor.getEditorState().read(() => $getRoot().getTextContent().length),
      getCaretOffset: () => caretOffsetRef.current,
      setCaretOffset: (offset: number) => {
        if (composingRef.current) return;
        editor.update(
          () => {
            caretOffsetRef.current = $setSelectionAtCanonicalOffset(offset);
          },
          { discrete: true }
        );
      },
      insertToken: (
        payload: TokenPayload,
        replaceRange?: { start: number; end: number },
        trailingSpace = true
      ) => {
        insertTokenIntoEditor(
          editor,
          payload,
          canonicalTextRef,
          caretOffsetRef,
          lastEmittedDraftRef,
          suppressAutoTokenRef,
          rootElementRef,
          onDraftInput,
          replaceRange,
          trailingSpace
        );
      },
      undo: () => {
        editor.dispatchCommand(UNDO_COMMAND, undefined);
      },
      redo: () => {
        editor.dispatchCommand(REDO_COMMAND, undefined);
      },
    }),
    [
      canonicalTextRef,
      caretOffsetRef,
      catalogRef,
      composingRef,
      editor,
      lastEmittedDraftRef,
      onDraftInput,
      rootElementRef,
      suppressAutoTokenRef,
    ]
  );

  return null;
}

function insertTokenIntoEditor(
  editor: LexicalEditor,
  payload: TokenPayload,
  canonicalTextRef: MutableRefObject<string>,
  caretOffsetRef: MutableRefObject<number>,
  lastEmittedDraftRef: MutableRefObject<string>,
  suppressAutoTokenRef: MutableRefObject<boolean>,
  rootElementRef: RefObject<HTMLDivElement | null>,
  onDraftInput: (value: string, caretOffset: number) => void,
  replaceRange?: { start: number; end: number },
  trailingSpace = true
): void {
  let nextText = canonicalTextRef.current;
  let nextCaret = caretOffsetRef.current;

  suppressAutoTokenRef.current = true;
  try {
    editor.update(
      () => {
        if (replaceRange) {
          $setRangeSelectionAtCanonicalOffsets(
            replaceRange.start,
            replaceRange.end
          );
        } else {
          const existing = $getSelection();
          if (!$isRangeSelection(existing)) {
            $setSelectionAtCanonicalOffset(caretOffsetRef.current);
          }
        }

        let sel = $getSelection();
        if (!$isRangeSelection(sel)) {
          const root = $getRoot();
          let para = root.getFirstChild();
          if (!para || !$isParagraphNode(para)) {
            para = $createParagraphNode();
            root.append(para);
          }
          para.selectEnd();
          sel = $getSelection();
        }
        if (!$isRangeSelection(sel)) return;

        const nodesToInsert = trailingSpace
          ? [$createTokenNode(payload), $createTextNode(" ")]
          : [$createTokenNode(payload)];
        sel.insertNodes(nodesToInsert);

        nextText = $getRoot().getTextContent();
        nextCaret = $getCanonicalCaretOffset();
      },
      { discrete: true, tag: EXTERNAL_SYNC_TAG }
    );
  } finally {
    suppressAutoTokenRef.current = false;
  }

  canonicalTextRef.current = nextText;
  caretOffsetRef.current = nextCaret;
  lastEmittedDraftRef.current = nextText;
  const el = rootElementRef.current;
  if (el) {
    el.dataset.empty = nextText.length === 0 ? "true" : "false";
    adjustHeight(el);
  }
  onDraftInput(nextText, nextCaret);
}

/**
 * Attaches lightweight DOM compatibility properties (`value`, `selectionStart`,
 * `selectionEnd`, `setSelectionRange`) and a synthetic `change` event bridge
 * onto the Lexical `ContentEditable` root so both accessibility tools and
 * existing Testing Library `fireEvent.change` / `toHaveValue` tests operate on
 * the real Lexical editor state.
 */
export function EditorDomBridgePlugin({
  rootElementRef,
  catalogRef,
  composingRef,
  suppressAutoTokenRef,
  canonicalTextRef,
  caretOffsetRef,
  lastEmittedDraftRef,
  onDraftInput,
}: {
  rootElementRef: RefObject<HTMLDivElement | null>;
  catalogRef: MutableRefObject<TokenCatalog>;
  composingRef: MutableRefObject<boolean>;
  suppressAutoTokenRef: MutableRefObject<boolean>;
  canonicalTextRef: MutableRefObject<string>;
  caretOffsetRef: MutableRefObject<number>;
  lastEmittedDraftRef: MutableRefObject<string>;
  onDraftInput: (value: string, caretOffset: number) => void;
}): null {
  const [editor] = useLexicalComposerContext();

  useLayoutEffect(() => {
    const el = rootElementRef.current;
    if (!el) return;

    let pendingValue: string | null = null;
    let pendingSelectionStart: number | null = null;

    Object.defineProperty(el, "value", {
      configurable: true,
      get: () => canonicalTextRef.current,
      set: (next: unknown) => {
        pendingValue = next === undefined || next === null ? "" : String(next);
        pendingSelectionStart = null;
      },
    });

    Object.defineProperty(el, "selectionStart", {
      configurable: true,
      get: () => caretOffsetRef.current,
      set: (next: unknown) => {
        const parsed = typeof next === "number" ? next : Number(next);
        if (Number.isFinite(parsed)) {
          pendingSelectionStart = parsed;
          caretOffsetRef.current = Math.max(0, Math.trunc(parsed));
        }
      },
    });

    Object.defineProperty(el, "selectionEnd", {
      configurable: true,
      get: () => caretOffsetRef.current,
      set: () => {
        // Collapsed caret mirrored through selectionStart.
      },
    });

    const setSelectionRange = (start: number) => {
      if (composingRef.current) return;
      const clamped = Math.max(
        0,
        Math.min(
          Number.isFinite(start) ? Math.trunc(start) : 0,
          canonicalTextRef.current.length
        )
      );
      caretOffsetRef.current = clamped;
      editor.update(
        () => {
          $setSelectionAtCanonicalOffset(clamped);
        },
        { discrete: true }
      );
    };

    Object.defineProperty(el, "setSelectionRange", {
      configurable: true,
      writable: true,
      value: setSelectionRange,
    });

    const handleSyntheticChange = () => {
      const nextText =
        pendingValue !== null ? pendingValue : canonicalTextRef.current;
      const nextCaret =
        pendingSelectionStart !== null
          ? Math.max(
              0,
              Math.min(Math.trunc(pendingSelectionStart), nextText.length)
            )
          : nextText.length;
      pendingValue = null;
      pendingSelectionStart = null;

      canonicalTextRef.current = nextText;
      caretOffsetRef.current = nextCaret;
      lastEmittedDraftRef.current = nextText;
      el.dataset.empty =
        nextText.length === 0 && !composingRef.current ? "true" : "false";

      suppressAutoTokenRef.current = true;
      try {
        editor.update(
          () => {
            $populateRootFromDraft(nextText, {
              catalog: catalogRef.current,
              activeCaret: nextCaret,
              preserveActiveQuery: true,
            });
            $setSelectionAtCanonicalOffset(nextCaret);
          },
          { discrete: true, tag: EXTERNAL_SYNC_TAG }
        );
      } finally {
        suppressAutoTokenRef.current = false;
      }

      adjustHeight(el);
      onDraftInput(nextText, nextCaret);
    };

    el.addEventListener("change", handleSyntheticChange);

    return () => {
      el.removeEventListener("change", handleSyntheticChange);
    };
  }, [
    canonicalTextRef,
    caretOffsetRef,
    catalogRef,
    composingRef,
    editor,
    lastEmittedDraftRef,
    onDraftInput,
    rootElementRef,
    suppressAutoTokenRef,
  ]);

  return null;
}

export function extractEditorTokens(editor: LexicalEditor): TokenPayload[] {
  const tokens: TokenPayload[] = [];
  editor.getEditorState().read(() => {
    const root = $getRoot();
    for (const para of root.getChildren()) {
      if ($isElementNode(para)) {
        for (const child of para.getChildren()) {
          if ($isTokenNode(child)) {
            tokens.push(child.getPayload());
          }
        }
      }
    }
  });
  return tokens;
}
