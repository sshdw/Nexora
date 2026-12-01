import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("./tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tauri")>()),
  attachFile: vi.fn(),
  listAttachments: vi.fn(),
  removeAttachment: vi.fn(),
  saveClipboardImage: vi.fn(),
}));

import {
  attachFile,
  listAttachments,
  saveClipboardImage,
} from "./tauri";
import { useAttachments } from "./useAttachments";

describe("useAttachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(listAttachments).mockResolvedValue([]);
  });

  it("saves pathless pasted images via saveClipboardImage before attaching", async () => {
    vi.mocked(saveClipboardImage).mockResolvedValue(
      "C:/app/pasted-images/paste-1.png"
    );
    vi.mocked(attachFile).mockResolvedValue({
      id: 10,
      conversation_id: 7,
      message_id: null,
      file_name: "paste-1.png",
      file_path: "C:/app/managed/paste-1.png",
      file_size_bytes: 4,
      mime_type: "image/png",
    });

    const { result } = renderHook(() => useAttachments(7));
    await act(async () => {});

    const shot = new File([new Uint8Array([137, 80, 78, 71])], "clipboard.png", {
      type: "image/png",
    });

    await act(async () => {
      await result.current.attachFiles([shot]);
    });

    expect(saveClipboardImage).toHaveBeenCalledWith(
      new Uint8Array([137, 80, 78, 71]),
      "image/png"
    );
    expect(attachFile).toHaveBeenCalledWith(
      7,
      "paste-1.png",
      "C:/app/pasted-images/paste-1.png",
      "image/png"
    );
  });

  it("stages attachments in-memory for draft threads (conversationId === null)", async () => {
    vi.mocked(saveClipboardImage).mockResolvedValue(
      "C:/app/pasted-images/paste-draft.png"
    );

    const { result } = renderHook(() => useAttachments(null));
    const shot = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });

    await act(async () => {
      await result.current.attachFiles([shot]);
    });

    expect(attachFile).not.toHaveBeenCalled();
    expect(result.current.attachments).toHaveLength(1);
    expect(result.current.attachments[0]?.file_name).toBe("paste-draft.png");

    const stagedId = result.current.attachments[0]!.id;
    await act(async () => {
      await result.current.remove(stagedId);
    });
    expect(result.current.attachments).toHaveLength(0);
  });

  it("records and clears external attachment errors via reportError", () => {
    const { result } = renderHook(() => useAttachments(null));

    act(() => {
      result.current.reportError({
        kind: "invalid_input",
        message: "Unsupported file type",
      });
    });
    expect(result.current.error).toEqual({
      kind: "invalid_input",
      message: "Unsupported file type",
    });

    act(() => {
      result.current.reportError(new Error("Disk full"));
    });
    expect(result.current.error).toEqual({
      kind: "unknown",
      message: "Disk full",
    });

    act(() => {
      result.current.reportError(null);
    });
    expect(result.current.error).toBeNull();
  });
});
