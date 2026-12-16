import { createEditor, $getRoot, $isParagraphNode } from "lexical";
import { describe, expect, it } from "vitest";
import { TokenNode } from "./TokenNode";
import {
  $getCanonicalCaretOffset,
  $populateRootFromDraft,
  $setRangeSelectionAtCanonicalOffsets,
  $setSelectionAtCanonicalOffset,
} from "./selectionUtils";

function makeTestEditor() {
  return createEditor({
    namespace: "selection-utils-test",
    nodes: [TokenNode],
    onError: (error) => {
      throw error;
    },
  });
}

describe("selectionUtils — multi-paragraph DOUBLE_LINE_BREAK accounting", () => {
  it("creates real paragraphs on \\n\\n and aligns caret offset at start of paragraph 2 with getTextContent()", () => {
    const editor = makeTestEditor();
    const draft = "First paragraph\n\nSecond paragraph";

    editor.update(
      () => {
        $populateRootFromDraft(draft);
      },
      { discrete: true }
    );

    editor.getEditorState().read(() => {
      const root = $getRoot();
      const children = root.getChildren();
      expect(children).toHaveLength(2);
      expect($isParagraphNode(children[0])).toBe(true);
      expect($isParagraphNode(children[1])).toBe(true);
      expect(root.getTextContent()).toBe(draft);
    });

    const expectedPara2Start = draft.indexOf("Second");
    expect(expectedPara2Start).toBe(17);

    let reportedOffset = -1;
    editor.update(
      () => {
        const secondPara = $getRoot().getChildren()[1]!;
        if ($isParagraphNode(secondPara)) {
          secondPara.selectStart();
        }
        reportedOffset = $getCanonicalCaretOffset();
      },
      { discrete: true }
    );
    expect(reportedOffset).toBe(expectedPara2Start);

    // Round-trip: $setSelectionAtCanonicalOffset(17) lands at start of paragraph 2.
    let roundTripOffset = -1;
    editor.update(
      () => {
        $setSelectionAtCanonicalOffset(expectedPara2Start);
        roundTripOffset = $getCanonicalCaretOffset();
      },
      { discrete: true }
    );
    expect(roundTripOffset).toBe(expectedPara2Start);

    // Mid-paragraph-2 offset round-trips cleanly too.
    const midPara2 = expectedPara2Start + 4;
    let midOffset = -1;
    editor.update(
      () => {
        $setSelectionAtCanonicalOffset(midPara2);
        midOffset = $getCanonicalCaretOffset();
      },
      { discrete: true }
    );
    expect(midOffset).toBe(midPara2);
  });

  it("selects a canonical range within paragraph 2 via $setRangeSelectionAtCanonicalOffsets", () => {
    const editor = makeTestEditor();
    const draft = "Alpha\n\nBeta /sw";

    editor.update(
      () => {
        $populateRootFromDraft(draft);
        const start = draft.indexOf("/sw");
        const end = draft.length;
        $setRangeSelectionAtCanonicalOffsets(start, end);
      },
      { discrete: true }
    );

    editor.getEditorState().read(() => {
      const root = $getRoot();
      expect(root.getTextContent()).toBe(draft);
      expect($getCanonicalCaretOffset()).toBe(draft.indexOf("/sw"));
    });
  });
});
