import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PromptLibraryView from "./PromptLibraryView";

const { mockInvoke } = vi.hoisted(() => {
  const mockInvoke = vi.fn(
    async (command: string, args?: Record<string, unknown>) => {
      void args;
      switch (command) {
        case "list_prompts":
          return [
            {
              id: 7,
              title: "Code review checklist",
              content: "Check edge cases and error handling.",
              created_at: 1_700_000_000,
              updated_at: 1_700_000_100,
            },
          ];
        case "confirm_delete_prompt":
          return "inapp-prompt-confirm-id";
        case "delete_prompt_permanently":
          return null;
        default:
          throw new Error(`unexpected command ${command}`);
      }
    }
  );
  return { mockInvoke };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: mockInvoke }));

beforeEach(() => {
  mockInvoke.mockClear();
});

describe("PromptLibraryView — in-app delete confirmation (Stage 15 #52)", () => {
  it("requires in-app ConfirmDialog before calling confirm_delete_prompt + delete_prompt_permanently", async () => {
    render(
      <PromptLibraryView
        onClose={vi.fn()}
        hasActiveConversation={true}
        onUse={vi.fn()}
      />
    );

    const deleteBtn = await screen.findByRole("button", {
      name: "Delete Code review checklist",
    });

    // Clicking delete opens the in-app ConfirmDialog and does not hit IPC yet.
    fireEvent.click(deleteBtn);
    const dialog = await screen.findByRole("dialog", { name: "Delete prompt" });
    expect(dialog).toHaveTextContent(
      "Delete “Code review checklist” permanently? This cannot be undone."
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "confirm_delete_prompt",
      expect.anything()
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_prompt_permanently",
      expect.anything()
    );

    // Cancelling closes the dialog without touching IPC.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete prompt" })).toBeNull()
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "confirm_delete_prompt",
      expect.anything()
    );
    expect(mockInvoke).not.toHaveBeenCalledWith(
      "delete_prompt_permanently",
      expect.anything()
    );

    // Confirming calls confirm_delete_prompt then delete_prompt_permanently (no request_confirmation).
    fireEvent.click(deleteBtn);
    const secondDialog = await screen.findByRole("dialog", {
      name: "Delete prompt",
    });
    fireEvent.click(within(secondDialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith("delete_prompt_permanently", {
        id: 7,
        confirmationId: "inapp-prompt-confirm-id",
      })
    );
    expect(mockInvoke).toHaveBeenCalledWith("confirm_delete_prompt", { id: 7 });
    expect(
      mockInvoke.mock.calls.some(([cmd]) => cmd === "request_confirmation")
    ).toBe(false);
  });
});
