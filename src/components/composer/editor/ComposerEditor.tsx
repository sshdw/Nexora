import {
  forwardRef,
  useMemo,
  useRef,
  type ClipboardEventHandler,
  type CompositionEventHandler,
  type FocusEventHandler,
  type KeyboardEventHandler,
  type MouseEventHandler,
} from "react";
import { LexicalComposer, type InitialConfigType } from "@lexical/react/LexicalComposer";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { TokenNode } from "./TokenNode";
import {
  ControlledSyncPlugin,
  EditorDomBridgePlugin,
  PastePlugin,
  TokenEditingPlugin,
} from "./plugins";
import { $populateRootFromDraft } from "./selectionUtils";
import type { ComposerEditorHandle, TokenCatalog, TokenPayload } from "./types";

export interface ComposerEditorProps {
  draft: string;
  placeholder: string;
  ariaLabel: string;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  disabled: boolean;
  isActive?: boolean;
  conversationId: number | null;
  canAttach: boolean;
  catalog: TokenCatalog;
  onDraftInput: (value: string, caretOffset: number) => void;
  onSelectionChange?: (
    caretOffset: number,
    collapsed: boolean,
    text: string
  ) => void;
  onTokensChange?: (tokens: TokenPayload[]) => void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  onFocus?: FocusEventHandler<HTMLDivElement>;
  onClick?: MouseEventHandler<HTMLDivElement>;
  onCompositionStart?: CompositionEventHandler<HTMLDivElement>;
  onCompositionEnd?: CompositionEventHandler<HTMLDivElement>;
  onPaste?: ClipboardEventHandler<HTMLDivElement>;
  onDropPaths?: (paths: string[]) => void;
  onPasteFiles?: (files: File[]) => void;
}

const EDITOR_THEME = {
  paragraph: "nex-composer-paragraph",
};

/**
 * jsdom omits Range geometry methods used by Lexical's `$updateDOMSelection`
 * (`getCaretRect`). No-op in real browsers and WebView2 where both are native.
 */
function ensureRangeRectPolyfill(): void {
  if (typeof Range === "undefined") return;
  if (typeof Range.prototype.getBoundingClientRect !== "function") {
    Range.prototype.getBoundingClientRect = () =>
      typeof DOMRect !== "undefined"
        ? new DOMRect(0, 0, 0, 0)
        : ({
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            toJSON: () => ({}),
          } as DOMRect);
  }
  if (typeof Range.prototype.getClientRects !== "function") {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {
          // empty rect list
        },
      }) as unknown as DOMRectList;
  }
}

ensureRangeRectPolyfill();

const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(
  function ComposerEditor(
    {
      draft,
      placeholder,
      ariaLabel,
      ariaControls,
      ariaActiveDescendant,
      disabled,
      isActive = true,
      conversationId,
      canAttach,
      catalog,
      onDraftInput,
      onSelectionChange,
      onTokensChange,
      onKeyDown,
      onFocus,
      onClick,
      onCompositionStart,
      onCompositionEnd,
      onPaste,
      onDropPaths,
      onPasteFiles,
    },
    ref
  ) {
    const rootElementRef = useRef<HTMLDivElement>(null);
    const catalogRef = useRef<TokenCatalog>(catalog);
    catalogRef.current = catalog;
    const composingRef = useRef(false);
    const suppressAutoTokenRef = useRef(false);
    const canonicalTextRef = useRef(draft);
    const caretOffsetRef = useRef(draft.length);
    const lastEmittedDraftRef = useRef(draft);

    // One independent Lexical editor config per mounted Composer instance (Split View safe).
    const initialConfig = useMemo<InitialConfigType>(
      () => ({
        namespace: "nexora-composer",
        editable: !disabled,
        theme: EDITOR_THEME,
        nodes: [TokenNode],
        editorState: () => {
          $populateRootFromDraft(draft, {
            catalog: catalogRef.current,
            preserveActiveQuery: false,
          });
        },
        onError: (error: Error) => {
          throw error;
        },
      }),
      // Intentionally created once per mounted composer instance; live updates go through ControlledSyncPlugin.
      []
    );

    const clampEmptyFieldCaret = (target: HTMLDivElement) => {
      if (composingRef.current || canonicalTextRef.current.length > 0) return;
      const bridge = target as HTMLDivElement & {
        setSelectionRange?: (start: number, end: number) => void;
      };
      bridge.setSelectionRange?.(0, 0);
    };

    return (
      <LexicalComposer initialConfig={initialConfig}>
        <PlainTextPlugin
          contentEditable={
            <ContentEditable
              ref={rootElementRef}
              className="nex-composer-input"
              role="textbox"
              aria-multiline="true"
              aria-label={ariaLabel}
              aria-controls={ariaControls}
              aria-activedescendant={ariaActiveDescendant}
              aria-disabled={disabled ? "true" : undefined}
              tabIndex={disabled ? -1 : 0}
              data-composer-input="true"
              data-composer-active={isActive ? "true" : "false"}
              data-empty={draft.length === 0 ? "true" : "false"}
              data-placeholder={placeholder}
              spellCheck
              onCompositionStart={(event) => {
                composingRef.current = true;
                event.currentTarget.dataset.empty = "false";
                onCompositionStart?.(event);
              }}
              onCompositionEnd={(event) => {
                composingRef.current = false;
                event.currentTarget.dataset.empty =
                  canonicalTextRef.current.length === 0 ? "true" : "false";
                onCompositionEnd?.(event);
              }}
              onFocus={(event) => {
                clampEmptyFieldCaret(event.currentTarget);
                onFocus?.(event);
              }}
              onClick={(event) => {
                clampEmptyFieldCaret(event.currentTarget);
                onClick?.(event);
              }}
              onKeyDown={(event) => {
                if (composingRef.current) return;
                onKeyDown?.(event);
              }}
              onPaste={onPaste}
            />
          }
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <TokenEditingPlugin
          catalogRef={catalogRef}
          composingRef={composingRef}
          suppressAutoTokenRef={suppressAutoTokenRef}
        />
        <PastePlugin
          canAttach={canAttach}
          onDropPaths={onDropPaths}
          onPasteFiles={onPasteFiles}
        />
        <EditorDomBridgePlugin
          rootElementRef={rootElementRef}
          catalogRef={catalogRef}
          composingRef={composingRef}
          suppressAutoTokenRef={suppressAutoTokenRef}
          canonicalTextRef={canonicalTextRef}
          caretOffsetRef={caretOffsetRef}
          lastEmittedDraftRef={lastEmittedDraftRef}
          onDraftInput={onDraftInput}
        />
        <ControlledSyncPlugin
          draft={draft}
          disabled={disabled}
          conversationId={conversationId}
          placeholder={placeholder}
          catalogRef={catalogRef}
          composingRef={composingRef}
          suppressAutoTokenRef={suppressAutoTokenRef}
          canonicalTextRef={canonicalTextRef}
          caretOffsetRef={caretOffsetRef}
          lastEmittedDraftRef={lastEmittedDraftRef}
          rootElementRef={rootElementRef}
          editorHandleRef={ref}
          onDraftInput={onDraftInput}
          onSelectionChange={onSelectionChange}
          onTokensChange={onTokensChange}
        />
      </LexicalComposer>
    );
  }
);

export default ComposerEditor;
