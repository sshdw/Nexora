export type TokenKind = "skill" | "mention" | "context";

export type TokenIconName =
  | "skill"
  | "file"
  | "folder"
  | "diff"
  | "symbol"
  | "attachment"
  | "workspace";

export interface TokenPayload {
  kind: TokenKind;
  id: string;
  /** Display label rendered beside the monochrome icon (e.g. "/swarm", "@file"). */
  label: string;
  /** Canonical plain-text serialization returned by editor.getTextContent(). */
  canonical: string;
  /** Monochrome icon identifier resolved through src/components/icons.tsx. */
  icon: TokenIconName;
  /** Optional description displayed in the hover preview card for skill tokens. */
  description?: string;
}

export interface TokenCatalog {
  /** Known lowercase skill names in this conversation/workspace (without leading `/`). */
  skillNames: ReadonlySet<string>;
  /** Known lowercase mention tokens (including leading `@`) mapped to their icon kind. */
  mentionIcons: ReadonlyMap<string, TokenIconName>;
}

export interface ComposerEditorHandle {
  focus: () => void;
  getElement: () => HTMLElement | null;
  getTextLength: () => number;
  getCaretOffset: () => number;
  setCaretOffset: (offset: number) => void;
  insertToken: (
    payload: TokenPayload,
    replaceRange?: { start: number; end: number },
    trailingSpace?: boolean
  ) => void;
  undo: () => void;
  redo: () => void;
}
