import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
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
      if (pIdx > 0) offset += 1;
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
      if (i > 0) offset += 1;
      offset += paragraphs[i]!.getTextContentSize();
    }
    return offset;
  }

  let offset = 0;
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    if (pIdx > 0) offset += 1;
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
      if (pIdx < paragraphs.length - 1) {
        remaining -= 1;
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
    // Account for paragraph separator newline
    if (pIdx < paragraphs.length - 1) {
      remaining -= 1;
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
 * Rebuilds the root's single PlainText paragraph from a canonical string,
 * converting recognized inline `/skill` and `@mention` tokens into `TokenNode`s
 * and `\n` into `LineBreakNode`s.
 */
export function $populateRootFromDraft(
  draft: string,
  options: ParseInlineTokensOptions = {}
): ParagraphNode {
  const root = $getRoot();
  root.clear();
  const paragraph = $createParagraphNode();
  root.append(paragraph);

  if (draft.length === 0) {
    return paragraph;
  }

  const lines = draft.split("\n");
  let runningOffset = 0;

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

  return paragraph;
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
