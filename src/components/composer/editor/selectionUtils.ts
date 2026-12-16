import {
  $createLineBreakNode,
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  type LexicalNode,
  type ParagraphNode,
} from "lexical";
import { $createTokenNode, $isTokenNode } from "./TokenNode";
import { parseInlineTokens, type ParseInlineTokensOptions } from "./tokenParser";

function clampOffset(offset: number, length: number): number {
  if (!Number.isFinite(offset) || length <= 0) return 0;
  return Math.max(0, Math.min(Math.trunc(offset), length));
}

function childCanonicalLength(node: LexicalNode): number {
  if ($isLineBreakNode(node)) return 1;
  return node.getTextContentSize();
}

/**
 * Computes the canonical character offset of the current Lexical selection
 * anchor within `editor.getTextContent()`.
 */
export function $getCanonicalCaretOffset(): number {
  const root = $getRoot();
  const selection = $getSelection();
  if (!selection) {
    return root.getTextContentSize();
  }

  const paragraphs = root.getChildren();
  if ($isNodeSelection(selection)) {
    const selectedNodes = selection.getNodes();
    const target = selectedNodes[selectedNodes.length - 1];
    if (!target) return 0;
    let offset = 0;
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
      // Lexical's ElementNode.getTextContent() joins paragraphs with DOUBLE_LINE_BREAK ('\n\n').
      if (pIdx > 0) offset += 2;
      const para = paragraphs[pIdx]!;
      if ($isElementNode(para)) {
        for (const child of para.getChildren()) {
          offset += childCanonicalLength(child);
          if (child.getKey() === target.getKey()) {
            return offset;
          }
        }
      } else {
        offset += childCanonicalLength(para);
        if (para.getKey() === target.getKey()) return offset;
      }
    }
    return offset;
  }

  if (!$isRangeSelection(selection)) {
    return root.getTextContentSize();
  }

  const anchor = selection.anchor;
  const anchorKey = anchor.key;

  if (anchor.type === "element" && anchorKey === root.getKey()) {
    let offset = 0;
    const limit = Math.min(anchor.offset, paragraphs.length);
    for (let i = 0; i < limit; i += 1) {
      // Lexical's ElementNode.getTextContent() joins paragraphs with DOUBLE_LINE_BREAK ('\n\n').
      if (i > 0) offset += 2;
      offset += paragraphs[i]!.getTextContentSize();
    }
    return offset;
  }

  let offset = 0;
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    // Lexical's ElementNode.getTextContent() joins paragraphs with DOUBLE_LINE_BREAK ('\n\n').
    if (pIdx > 0) offset += 2;
    const para = paragraphs[pIdx]!;

    if (anchor.type === "element" && anchorKey === para.getKey()) {
      if ($isElementNode(para)) {
        const children = para.getChildren();
        const limit = Math.min(anchor.offset, children.length);
        for (let cIdx = 0; cIdx < limit; cIdx += 1) {
          offset += childCanonicalLength(children[cIdx]!);
        }
      }
      return offset;
    }

    if ($isElementNode(para)) {
      for (const child of para.getChildren()) {
        if (child.getKey() === anchorKey) {
          if ($isTextNode(child)) {
            return offset + clampOffset(anchor.offset, child.getTextContentSize());
          }
          return offset + (anchor.offset > 0 ? childCanonicalLength(child) : 0);
        }
        offset += childCanonicalLength(child);
      }
    } else {
      if (para.getKey() === anchorKey) {
        return offset + clampOffset(anchor.offset, para.getTextContentSize());
      }
      offset += childCanonicalLength(para);
    }
  }

  return root.getTextContentSize();
}

/**
 * Moves Lexical's collapsed caret to the specified canonical character offset.
 * For empty editors, always selects the start of the root paragraph (`#44`).
 */
export function $setSelectionAtCanonicalOffset(targetOffset: number): number {
  const root = $getRoot();
  let para = root.getFirstChild();
  if (!para || !$isParagraphNode(para)) {
    root.clear();
    para = $createParagraphNode();
    root.append(para);
  }

  const totalLength = root.getTextContentSize();
  const clamped = clampOffset(targetOffset, totalLength);

  if (totalLength === 0) {
    para.selectStart();
    return 0;
  }

  const paragraphs = root.getChildren();
  let remaining = clamped;

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const current = paragraphs[pIdx]!;
    if (!$isElementNode(current)) continue;
    const children = current.getChildren();

    if (children.length === 0) {
      if (remaining === 0) {
        current.selectStart();
        return clamped;
      }
      // Lexical's ElementNode.getTextContent() joins paragraphs with DOUBLE_LINE_BREAK ('\n\n').
      if (pIdx < paragraphs.length - 1) {
        remaining -= 2;
        if (remaining <= 0) {
          const nextPara = paragraphs[pIdx + 1];
          if ($isElementNode(nextPara)) {
            nextPara.selectStart();
            return clamped;
          }
        }
      }
      continue;
    }

    for (let cIdx = 0; cIdx < children.length; cIdx += 1) {
      const child = children[cIdx]!;
      const len = childCanonicalLength(child);

      if ($isTextNode(child)) {
        if (remaining <= len) {
          child.select(remaining, remaining);
          return clamped;
        }
      } else if ($isTokenNode(child) || $isLineBreakNode(child)) {
        if (remaining === 0) {
          current.select(cIdx, cIdx);
          return clamped;
        }
        if (remaining <= len) {
          const next = children[cIdx + 1];
          if ($isTextNode(next)) {
            next.select(0, 0);
          } else {
            current.select(cIdx + 1, cIdx + 1);
          }
          return clamped;
        }
      }
      remaining -= len;
    }

    if (remaining === 0) {
      current.selectEnd();
      return clamped;
    }
    // Account for Lexical's DOUBLE_LINE_BREAK ('\n\n') paragraph separator.
    if (pIdx < paragraphs.length - 1) {
      remaining -= 2;
      if (remaining <= 0) {
        const nextPara = paragraphs[pIdx + 1];
        if ($isElementNode(nextPara)) {
          nextPara.selectStart();
          return clamped;
        }
      }
    }
  }

  const last = paragraphs[paragraphs.length - 1];
  if ($isElementNode(last)) {
    last.selectEnd();
  }
  return clamped;
}

/**
 * Selects the canonical character range `[startOffset, endOffset]` as a
 * Lexical `RangeSelection`. Collapses to `startOffset` when `endOffset <= startOffset`.
 */
export function $setRangeSelectionAtCanonicalOffsets(
  startOffset: number,
  endOffset: number
): void {
  const start = Math.min(startOffset, endOffset);
  const end = Math.max(startOffset, endOffset);
  $setSelectionAtCanonicalOffset(start);
  if (end <= start) return;
  const startSel = $getSelection();
  if (!$isRangeSelection(startSel)) return;
  const anchorKey = startSel.anchor.key;
  const anchorOffset = startSel.anchor.offset;
  const anchorType = startSel.anchor.type;

  $setSelectionAtCanonicalOffset(end);
  const endSel = $getSelection();
  if (!$isRangeSelection(endSel)) return;

  const range = $createRangeSelection();
  range.anchor.set(anchorKey, anchorOffset, anchorType);
  range.focus.set(endSel.focus.key, endSel.focus.offset, endSel.focus.type);
  $setSelection(range);
}

/**
 * Rebuilds the root paragraphs from a canonical string, splitting on `\n\n`
 * (matching Lexical's `DOUBLE_LINE_BREAK` from `ElementNode.getTextContent()`),
 * converting single `\n` within a paragraph into `LineBreakNode`s and
 * recognized inline `/skill` and `@mention` tokens into `TokenNode`s.
 */
export function $populateRootFromDraft(
  draft: string,
  options: ParseInlineTokensOptions = {}
): ParagraphNode {
  const root = $getRoot();
  root.clear();

  if (draft.length === 0) {
    const paragraph = $createParagraphNode();
    root.append(paragraph);
    return paragraph;
  }

  const paragraphChunks = draft.split(/\n\n/);
  let firstParagraph: ParagraphNode | null = null;
  let runningOffset = 0;

  for (let pIdx = 0; pIdx < paragraphChunks.length; pIdx += 1) {
    if (pIdx > 0) {
      // Account for the `\n\n` separator between paragraphs.
      runningOffset += 2;
    }
    const paragraph = $createParagraphNode();
    root.append(paragraph);
    if (!firstParagraph) firstParagraph = paragraph;

    const chunk = paragraphChunks[pIdx] ?? "";
    const lines = chunk.split("\n");
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      if (lineIdx > 0) {
        paragraph.append($createLineBreakNode());
        runningOffset += 1;
      }
      const line = lines[lineIdx] ?? "";
      if (line.length > 0) {
        const localCaret =
          options.activeCaret !== undefined && options.activeCaret !== null
            ? options.activeCaret - runningOffset
            : null;
        const segments = parseInlineTokens(line, {
          catalog: options.catalog,
          activeCaret:
            localCaret !== null && localCaret >= 0 && localCaret <= line.length
              ? localCaret
              : null,
          preserveActiveQuery: options.preserveActiveQuery,
        });
        for (const segment of segments) {
          if (segment.type === "text") {
            paragraph.append($createTextNode(segment.text));
          } else {
            paragraph.append($createTokenNode(segment.payload));
          }
        }
        runningOffset += line.length;
      }
    }
  }

  return firstParagraph!;
}

/**
 * Finds an adjacent `TokenNode` directly before (`direction === "backward"`)
 * or directly after (`direction === "forward"`) a collapsed `RangeSelection`.
 */
export function $findAdjacentTokenNode(
  direction: "backward" | "forward"
): { token: LexicalNode; parent: ParagraphNode; index: number } | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }

  const anchor = selection.anchor;
  const anchorNode = anchor.getNode();

  if ($isTextNode(anchorNode)) {
    const parent = anchorNode.getParent();
    if (!$isParagraphNode(parent)) return null;
    if (direction === "backward" && anchor.offset === 0) {
      const prev = anchorNode.getPreviousSibling();
      if ($isTokenNode(prev)) {
        return { token: prev, parent, index: prev.getIndexWithinParent() };
      }
    }
    if (
      direction === "forward" &&
      anchor.offset === anchorNode.getTextContentSize()
    ) {
      const next = anchorNode.getNextSibling();
      if ($isTokenNode(next)) {
        return { token: next, parent, index: next.getIndexWithinParent() };
      }
    }
    return null;
  }

  if ($isParagraphNode(anchorNode)) {
    const children = anchorNode.getChildren();
    if (direction === "backward" && anchor.offset > 0) {
      const candidate = children[anchor.offset - 1];
      if ($isTokenNode(candidate)) {
        return { token: candidate, parent: anchorNode, index: anchor.offset - 1 };
      }
    }
    if (direction === "forward" && anchor.offset < children.length) {
      const candidate = children[anchor.offset];
      if ($isTokenNode(candidate)) {
        return { token: candidate, parent: anchorNode, index: anchor.offset };
      }
    }
  }

  return null;
}
