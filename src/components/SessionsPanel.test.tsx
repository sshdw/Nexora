//! Sessions panel (D-06 / §6.5) — the shell's only route back to history.
//!
//! Tabs are not persisted and there is no sidebar, so this panel is what
//! makes a conversation that is not already open reachable. These pins cover
//! the honest filter (title only — never a pretend full-text search), the
//! two empty states, the store's own grouping, and `aria-current` on the row
//! that is already open.

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Conversation } from "../lib/tauri";
import { LocaleProvider } from "../lib/useLocale";
import { readRepoFile } from "../test/readRepoFile";
import SessionsPanel, {
  PROJECTS_COLLAPSED_STORAGE_KEY,
  type SessionsPanelProps,
} from "./SessionsPanel";

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(PROJECTS_COLLAPSED_STORAGE_KEY);
});

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 1,
    title: "Alpha thread",
    status: "active",
    created_at: 1000,
    updated_at: 1000,
    workspace_root: "C:\\src\\app",
    ...overrides,
  };
}

function renderPanel(overrides: Partial<SessionsPanelProps> = {}) {
  const props: SessionsPanelProps = {
    conversations: [
      conversation({ id: 1, title: "Alpha thread" }),
      conversation({ id: 2, title: "Beta thread" }),
      conversation({ id: 3, title: "Old alpha notes", status: "archived" }),
    ],
    loading: false,
    projectsStatus: "complete",
    activeId: null,
    onOpen: vi.fn(),
    onExport: vi.fn(),
    onRename: vi.fn(async () => true),
    onArchive: vi.fn(async () => true),
    onRestore: vi.fn(async () => true),
    onDelete: vi.fn(async () => true),
    ...overrides,
  };
  const view = render(
    <LocaleProvider>
      <SessionsPanel {...props} />
    </LocaleProvider>
  );
  return { ...props, ...view };
}

const filter = () => screen.getByRole("searchbox", { name: "Filter sessions" });

describe("sessions panel — list", () => {
  it("lists active conversations by default and collapses Archived (N) behind a disclosure toggle", () => {
    renderPanel();
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Beta thread/ })
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Old alpha notes/ })
    ).toBeNull();

    const archivedToggle = screen.getByRole("button", {
      name: "Archived (1)",
    });
    expect(archivedToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(archivedToggle);
    expect(archivedToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: /Old alpha notes/ })
    ).toBeInTheDocument();
  });

  it("groups active projects, unbound conversations, and archived without re-sorting when Archived is expanded", () => {
    const { container } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    const groups = [...container.querySelectorAll(".nex-dock-panel-group")].map(
      (node) => node.textContent
    );
    expect(groups).toEqual(["Projects"]);
    // The store is already `updated_at DESC`; the partition keeps that order.
    const rows = [...container.querySelectorAll(".nex-sessions-row-title")].map(
      (node) => node.textContent
    );
    expect(rows).toEqual(["Alpha thread", "Beta thread", "Old alpha notes"]);
  });

  it("marks the open conversation with aria-current", () => {
    renderPanel({ activeId: 2 });
    expect(screen.getByRole("button", { name: /Beta thread/ })).toHaveAttribute(
      "aria-current",
      "true"
    );
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).not.toHaveAttribute("aria-current");
  });

  it("opens the conversation the row names", () => {
    const { onOpen } = renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /Beta thread/ }));
    expect(onOpen).toHaveBeenCalledWith(2);
  });
});

describe("sessions panel — filter", () => {
  it("filters by title, case-insensitively and across both groups", () => {
    renderPanel();
    fireEvent.change(filter(), { target: { value: "ALPHA" } });
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Old alpha notes/ })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Beta thread/ })).toBeNull();
  });

  it("trims the query and restores the full list when cleared", () => {
    renderPanel();
    fireEvent.change(filter(), { target: { value: "   " } });
    expect(
      screen.getByRole("button", { name: /Beta thread/ })
    ).toBeInTheDocument();

    fireEvent.change(filter(), { target: { value: "beta" } });
    expect(screen.queryByRole("button", { name: /Alpha thread/ })).toBeNull();

    fireEvent.change(filter(), { target: { value: "" } });
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
  });

  it("says the filter matched nothing — distinct from an empty store", () => {
    renderPanel();
    fireEvent.change(filter(), { target: { value: "no such title" } });
    expect(
      screen.getByText("No sessions match that filter")
    ).toBeInTheDocument();
    expect(screen.queryByText("No sessions yet")).toBeNull();
  });

  it("says there are no sessions at all, not that a filter failed", () => {
    renderPanel({ conversations: [] });
    expect(screen.getByText("No sessions yet")).toBeInTheDocument();
    expect(screen.queryByText("No sessions match that filter")).toBeNull();
  });
});

describe("sessions panel — loading", () => {
  it("shows the loading note instead of an empty-state claim", () => {
    renderPanel({ conversations: [], loading: true });
    expect(screen.getByText(/Loading/)).toBeInTheDocument();
    expect(screen.queryByText("No sessions yet")).toBeNull();
    // The filter stays available: the store may resolve while the user types.
    expect(filter()).toBeInTheDocument();
  });
});

// The row's second line is a fact the old panel lost: when the conversation
// was last touched, in the reader's locale. It is the row's only date, so a
// regression here is invisible in a title-only assertion.
describe("sessions panel — row meta", () => {
  it("names the conversation's last activity on every row", () => {
    renderPanel({
      conversations: [
        conversation({
          id: 1,
          title: "Alpha thread",
          updated_at: 1_700_000_000,
        }),
      ],
    });
    const row = screen.getByRole("button", { name: /Alpha thread/ });
    const meta = row.querySelector(".nex-sessions-row-meta");
    expect(meta).not.toBeNull();
    expect(meta).toHaveTextContent(/\d/);
  });
});

const rowActions = (title: string) =>
  screen.getByRole("toolbar", { name: `Actions for ${title}` });

const action = (title: string, name: string) =>
  within(rowActions(title)).getByRole("button", { name });

describe("sessions panel — rename", () => {
  it("edits in place with the current title prefilled and focused", () => {
    renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));

    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    expect(input).toHaveValue("Alpha thread");
    expect(document.activeElement).toBe(input);
    // The row itself steps aside while it is an input.
    expect(screen.queryByRole("button", { name: /Alpha thread/ })).toBeNull();
  });

  it("commits the trimmed title on Enter and returns focus to the row", async () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "  Renamed thread  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(onRename).toHaveBeenCalledWith(1, "Renamed thread")
    );
    const row = await screen.findByRole("button", { name: /Alpha thread/ });
    await waitFor(() => expect(document.activeElement).toBe(row));
  });

  it("cancels on Escape without calling the store", async () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "never saved" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(onRename).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("textbox", { name: "Rename conversation" })
    ).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /Alpha thread/ })
      )
    );
  });

  it("rejects an empty or whitespace-only title", () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRename).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
  });

  it("does not write a title that did not change", () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onRename).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
  });

  it("commits on blur, the way a click elsewhere expects, without stealing focus back", async () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "Blurred thread" } });

    // The reader aimed at another control; that control keeps focus.
    const elsewhere = filter();
    elsewhere.focus();
    fireEvent.blur(input);

    await waitFor(() =>
      expect(onRename).toHaveBeenCalledWith(1, "Blurred thread")
    );
    expect(document.activeElement).toBe(elsewhere);
  });

  it("does not poison the next Enter commit after Escape on another row", () => {
    // Reviewer repro: Esc on Alpha left `skipBlur` set (unmount fires no
    // blur), so renaming Beta + Enter returned early — 0 store calls.
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const abandoned = screen.getByRole("textbox", {
      name: "Rename conversation",
    });
    fireEvent.change(abandoned, { target: { value: "Discarded title" } });
    fireEvent.keyDown(abandoned, { key: "Escape" });
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.click(action("Beta thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "Beta renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // SYNCHRONOUS probe, before any timer runs. On f6e8e33 the guard
    // swallowed this Enter and left the input mounted; the pending
    // return-focus timer later blur-committed it, which is exactly how a
    // waitFor-based assertion passed on the old code.
    expect(
      screen.queryByRole("textbox", { name: "Rename conversation" })
    ).toBeNull();
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith(2, "Beta renamed");
  });

  it("does not poison the next Enter commit after an empty-title cancel", () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const empty = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(empty, { target: { value: "   " } });
    fireEvent.keyDown(empty, { key: "Enter" });
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.click(action("Beta thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "Beta renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Same synchronous contract: no waitFor, no timer advance.
    expect(
      screen.queryByRole("textbox", { name: "Rename conversation" })
    ).toBeNull();
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith(2, "Beta renamed");
  });

  it("does not poison the next Enter commit after an unchanged-title cancel", () => {
    const { onRename } = renderPanel();
    fireEvent.click(action("Alpha thread", "Rename conversation"));
    const unchanged = screen.getByRole("textbox", {
      name: "Rename conversation",
    });
    fireEvent.keyDown(unchanged, { key: "Enter" });
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.click(action("Beta thread", "Rename conversation"));
    const input = screen.getByRole("textbox", { name: "Rename conversation" });
    fireEvent.change(input, { target: { value: "Beta renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // Same synchronous contract: no waitFor, no timer advance.
    expect(
      screen.queryByRole("textbox", { name: "Rename conversation" })
    ).toBeNull();
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith(2, "Beta renamed");
  });
});

describe("sessions panel — archive and restore", () => {
  it("archives an active row and restores an archived one", () => {
    const { onArchive, onRestore } = renderPanel();
    fireEvent.click(action("Alpha thread", "Archive conversation"));
    expect(onArchive).toHaveBeenCalledWith(1);
    expect(onRestore).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    fireEvent.click(action("Old alpha notes", "Restore conversation"));
    expect(onRestore).toHaveBeenCalledWith(3);
  });

  it("offers only the action the row's own status allows", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
    expect(
      within(rowActions("Alpha thread")).queryByRole("button", {
        name: "Restore conversation",
      })
    ).toBeNull();
    expect(
      within(rowActions("Old alpha notes")).queryByRole("button", {
        name: "Archive conversation",
      })
    ).toBeNull();
  });

  it("disables every row action while a store write is in flight", () => {
    renderPanel({ busy: true });
    for (const name of [
      "Rename conversation",
      "Archive conversation",
      "Delete conversation",
    ]) {
      expect(action("Alpha thread", name)).toBeDisabled();
    }
  });
});

describe("sessions panel — delete", () => {
  it("asks in-app first, naming the conversation, and calls nothing yet", () => {
    const { onDelete } = renderPanel();
    fireEvent.click(action("Alpha thread", "Delete conversation"));

    expect(
      screen.getByRole("dialog", { name: "Delete conversation" })
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Delete “Alpha thread” permanently? This cannot be undone."
      )
    ).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("cancels without deleting", () => {
    const { onDelete } = renderPanel();
    fireEvent.click(action("Alpha thread", "Delete conversation"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The row is still there — cancel is not a quiet delete.
    expect(
      screen.getByRole("button", { name: /Alpha thread/ })
    ).toBeInTheDocument();
  });

  it("deletes only after the explicit confirm, then closes the dialog", async () => {
    const { onDelete } = renderPanel();
    fireEvent.click(action("Alpha thread", "Delete conversation"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(onDelete).toHaveBeenCalledWith(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the row's native OS gate downstream — one in-app confirm, one store call", () => {
    // R6-06a: `delete_conversation_permanently` is gated by the backend's
    // confirmation registry, and the store's `remove` owns that prompt. The
    // panel adds the in-app question; it must not invent a second backend
    // path or call the store twice.
    const { onDelete } = renderPanel();
    fireEvent.click(action("Alpha thread", "Delete conversation"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});

describe("sessions panel — action reveal", () => {
  it("reveals by opacity, never display, so every action stays in the tab order", () => {
    const sheet = readRepoFile("src/styles/dockPanels.css");
    const start = sheet.indexOf(".nex-sessions-row-actions {");
    expect(start, ".nex-sessions-row-actions has no rule").toBeGreaterThan(-1);
    const body = sheet.slice(start, sheet.indexOf("}", start));
    expect(body).toMatch(/opacity:\s*0/);
    expect(body).toMatch(/pointer-events:\s*none/);
    expect(body).not.toMatch(/display:\s*none/);
    expect(body).not.toMatch(/visibility:\s*hidden/);

    const focusRevealStart = sheet.indexOf(
      ".nex-sessions-item:focus-within .nex-sessions-row-actions {"
    );
    expect(focusRevealStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(focusRevealStart, sheet.indexOf("}", focusRevealStart))
    ).toMatch(/opacity:\s*1/);

    const hoverRevealStart = sheet.indexOf(
      ".nex-sessions-item:hover .nex-sessions-row-actions {"
    );
    expect(hoverRevealStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(hoverRevealStart, sheet.indexOf("}", hoverRevealStart))
    ).toMatch(/opacity:\s*1/);
  });

  it("fades the viewport's bottom edge into the panel surface", () => {
    // A row sliced by the panel's bottom edge reads as a rendering bug unless
    // the edge itself says "more below". The old overlay painted a background
    // gradient — NEXORA-THEME.md §2 bans gradient declarations — so the fade
    // is now an alpha mask on the scroller: it erases content instead of
    // painting anything over it, and adds no element that could intercept a
    // pointer.
    const sheet = readRepoFile("src/styles/dockPanels.css");
    expect(sheet, "the painted fade overlay still exists").not.toContain(
      ".nex-sessions::after"
    );
    // The mask is the sheet's only ramp — nothing is painted with a gradient.
    expect(sheet).not.toMatch(/background:[^;]*gradient/);
    const start = sheet.indexOf(".nex-sessions .nex-sessions-scroll {");
    expect(start, "sessions scroll mask rule is missing").toBeGreaterThan(-1);
    const body = sheet.slice(start, sheet.indexOf("}", start));
    // Whitespace-tolerant at the printer's wrap points; the value's
    // token sequence stays exact (incl. the calc() spacing CSS needs).
    expect(body).toMatch(
      /mask-image:\s*linear-gradient\(\s*to\s+bottom,\s*black\s+calc\(100% - var\(--space-xl\)\),\s*transparent\s*\)/
    );
  });

  it("reserves scroll padding so the last row clears the fade", () => {
    const sheet = readRepoFile("src/styles/dockPanels.css");
    const start = sheet.indexOf(".nex-sessions-scroll {");
    expect(start).toBeGreaterThan(-1);
    const body = sheet.slice(start, sheet.indexOf("}", start));
    expect(body).toMatch(/padding-block-end:\s*var\(--space-xl\)/);
  });

  it("portals row-action tooltips out of the scroll container", () => {
    // Real capture: the always-mounted, centered bubble of the last action
    // extended to x=394 inside a 272 px scroller, so `scrollWidth` was 313
    // and the panel grew a horizontal bar even with the tooltip hidden.
    const { container } = renderPanel();
    const scroll = container.querySelector(".nex-sessions-scroll");
    expect(scroll).not.toBeNull();
    expect(scroll?.querySelector('[data-slot="tooltip-bubble"]')).toBeNull();

    const bubbles = [
      ...document.body.querySelectorAll('[data-slot="tooltip-bubble"]'),
    ];
    expect(bubbles.length).toBeGreaterThan(0);
    expect(
      bubbles.some((bubble) => bubble.textContent === "Rename conversation")
    ).toBe(true);

    // Second guard: the sheet refuses sideways overflow even if a future
    // always-mounted child tries to widen the list again.
    const sheet = readRepoFile("src/styles/dockPanels.css");
    const start = sheet.indexOf(".nex-sessions-scroll {");
    expect(start).toBeGreaterThan(-1);
    const body = sheet.slice(start, sheet.indexOf("}", start));
    expect(body).toMatch(/overflow-x:\s*hidden/);
  });
});

describe("sessions panel — export", () => {
  it.each([
    [2, "Beta thread"],
    [3, "Old alpha notes"],
  ] as const)(
    "exports exact inactive row %i without navigation or mutation",
    (id, title) => {
      const props = renderPanel({ activeId: 1 });
      if (id === 3) {
        fireEvent.click(screen.getByRole("button", { name: "Archived (1)" }));
      }
      const button = action(title, "Export conversation");
      button.focus();
      fireEvent.click(button);
      expect(props.onExport).toHaveBeenCalledExactlyOnceWith(id);
      expect(button).toHaveFocus();
      for (const callback of [
        props.onOpen,
        props.onRename,
        props.onArchive,
        props.onRestore,
        props.onDelete,
      ])
        expect(callback).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: /Alpha thread/ })
      ).toHaveAttribute("aria-current", "true");
      expect(
        [...props.container.querySelectorAll(".nex-sessions-row-title")].map(
          (row) => row.textContent
        )
      ).toEqual(
        id === 3
          ? ["Alpha thread", "Beta thread", "Old alpha notes"]
          : ["Alpha thread", "Beta thread"]
      );
    }
  );

  it("disables row export while a mutation is in flight", () => {
    const { onExport } = renderPanel({ busy: true });
    const button = action("Beta thread", "Export conversation");
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(onExport).not.toHaveBeenCalled();
  });

  it("reaches Export by the existing toolbar arrow navigation", () => {
    const { onExport } = renderPanel();
    action("Beta thread", "Rename conversation").focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(action("Beta thread", "Archive conversation")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(action("Beta thread", "Export conversation")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(action("Beta thread", "Delete conversation")).toHaveFocus();
    expect(onExport).not.toHaveBeenCalled();
  });

  it("localizes export in Russian", () => {
    window.localStorage.setItem("nexora.locale", "ru");
    try {
      renderPanel();
      fireEvent.click(screen.getByRole("button", { name: "Архив (1)" }));
      expect(
        screen.getAllByRole("button", { name: "Экспортировать разговор" })
      ).toHaveLength(3);
    } finally {
      window.localStorage.removeItem("nexora.locale");
    }
  });
});

describe("sessions panel — Stage 14 compact one-line rows & live indicators (#29, #33, #46)", () => {
  it("renders leading 12px Spinner (running) and 6px --state-warn dot (approval) via aria-label and portal tooltip without row badge text", () => {
    renderPanel({
      liveStatuses: {
        1: "running",
        2: "approval",
      },
    });
    const alphaRow = screen.getByRole("button", { name: /Alpha thread/ });
    const spinner = within(alphaRow).getByRole("img", { name: "Running" });
    expect(spinner).toHaveClass("nex-sessions-status-spinner");
    expect(spinner).toHaveClass("size-3");
    expect(spinner).not.toHaveClass("size-4");
    expect(spinner).not.toHaveAttribute("aria-hidden");
    expect(spinner).toHaveAttribute("aria-label", "Running");
    expect(alphaRow.querySelector(".nex-sessions-status-badge")).toBeNull();
    expect(alphaRow).not.toHaveTextContent("Running");

    const betaRow = screen.getByRole("button", { name: /Beta thread/ });
    const dot = betaRow.querySelector(".nex-sessions-status-dot.is-approval");
    expect(dot).not.toBeNull();
    expect(dot).toHaveAttribute("aria-label", "Approval");
    expect(betaRow.querySelector(".nex-sessions-status-badge")).toBeNull();
    expect(betaRow).not.toHaveTextContent("Approval");

    // Both status indicators expose Portal tooltips instead of native title attrs.
    const bubbles = [
      ...document.body.querySelectorAll('[data-slot="tooltip-bubble"]'),
    ];
    expect(bubbles.some((b) => b.textContent === "Running")).toBe(true);
    expect(bubbles.some((b) => b.textContent === "Approval")).toBe(true);
  });

  it("enforces single-line 32px row geometry, zero-shift meta/actions swap, 26px action buttons, and 32px rename input", () => {
    const { container } = renderPanel({ activeId: 1 });
    const row = screen.getByRole("button", { name: /Alpha thread/ });
    expect(row.querySelector(".nex-sessions-row-head")).toBeNull();
    expect(row.querySelector(".nex-sessions-row-title")).not.toBeNull();
    expect(row.querySelector(".nex-sessions-row-meta")).not.toBeNull();

    // Hover action buttons are 26px compact targets.
    const actionButtons = [
      ...container.querySelectorAll(
        '.nex-sessions-actions [data-slot="button"]'
      ),
    ];
    expect(actionButtons.length).toBeGreaterThan(0);
    for (const btn of actionButtons) {
      expect(btn.className).toContain("size-[26px]");
    }

    const sheet = readRepoFile("src/styles/dockPanels.css");

    // Single-line 32px horizontal row contract.
    const rowStart = sheet.indexOf(".nex-sessions-row {");
    expect(rowStart).toBeGreaterThan(-1);
    const rowBody = sheet.slice(rowStart, sheet.indexOf("}", rowStart));
    expect(rowBody).toMatch(/flex-direction:\s*row/);
    expect(rowBody).toMatch(/align-items:\s*center/);
    expect(rowBody).toMatch(/gap:\s*var\(--space-1-5\)/);
    expect(rowBody).toMatch(/min-height:\s*var\(--control-h-std\)/);
    expect(rowBody).toMatch(/padding:\s*var\(--space-xxs\)\s+var\(--space-sm\)/);

    // Title: 13px/400 default, 500 when active.
    const titleStart = sheet.indexOf(".nex-sessions-row-title {");
    expect(titleStart).toBeGreaterThan(-1);
    const titleBody = sheet.slice(titleStart, sheet.indexOf("}", titleStart));
    expect(titleBody).toMatch(/font-size:\s*var\(--type-size-body-small\)/);
    expect(titleBody).toMatch(/font-weight:\s*var\(--type-weight-regular\)/);

    const activeTitleStart = sheet.indexOf(
      ".nex-sessions-row.is-current .nex-sessions-row-title {"
    );
    expect(activeTitleStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(activeTitleStart, sheet.indexOf("}", activeTitleStart))
    ).toMatch(/font-weight:\s*var\(--type-weight-medium\)/);

    // Meta: right-aligned 11px --text-3 tabular-nums, fades on hover & focus-within.
    const metaStart = sheet.indexOf(".nex-sessions-row-meta {");
    expect(metaStart).toBeGreaterThan(-1);
    const metaBody = sheet.slice(metaStart, sheet.indexOf("}", metaStart));
    expect(metaBody).toMatch(/flex-shrink:\s*0/);
    expect(metaBody).toMatch(/margin-inline-start:\s*auto/);
    expect(metaBody).toMatch(/font-size:\s*var\(--type-size-label-small\)/);
    expect(metaBody).toMatch(/color:\s*var\(--text-3\)/);
    expect(metaBody).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(metaBody).toMatch(
      /transition:\s*opacity\s+var\(--motion-duration-hover\)/
    );

    // Zero-shift hover/focus-within swap: no padding-inline-end: 124px hack.
    expect(sheet).not.toMatch(/padding-inline-end:\s*124px/);

    const focusMetaStart = sheet.indexOf(
      ".nex-sessions-item:focus-within .nex-sessions-row-meta {"
    );
    expect(focusMetaStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(focusMetaStart, sheet.indexOf("}", focusMetaStart))
    ).toMatch(/opacity:\s*0/);

    const hoverMetaStart = sheet.indexOf(
      ".nex-sessions-item:hover .nex-sessions-row-meta {"
    );
    expect(hoverMetaStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(hoverMetaStart, sheet.indexOf("}", hoverMetaStart))
    ).toMatch(/opacity:\s*0/);

    // Actions plate anchored at right: 6px (--space-1-5).
    const actionsStart = sheet.indexOf(".nex-sessions-row-actions {");
    expect(actionsStart).toBeGreaterThan(-1);
    expect(
      sheet.slice(actionsStart, sheet.indexOf("}", actionsStart))
    ).toMatch(/inset-inline-end:\s*var\(--space-1-5\)/);

    // Inline rename input keeps exact 32px row height without text jump.
    const renameStart = sheet.indexOf(".nex-sessions-rename-input {");
    expect(renameStart).toBeGreaterThan(-1);
    const renameBody = sheet.slice(renameStart, sheet.indexOf("}", renameStart));
    expect(renameBody).toMatch(/height:\s*var\(--control-h-std\)/);
    expect(renameBody).toMatch(/padding:\s*0\s+var\(--space-sm\)/);
  });

  it("centers the search magnifier as an inline flex child and omits native title tooltips", () => {
    const { container } = renderPanel();
    const field = container.querySelector(".nex-sessions-search-field");
    expect(field).not.toBeNull();
    expect(field?.querySelector(".nex-sessions-search-icon")).not.toBeNull();
    expect(field?.querySelector(".nex-sessions-search-input")).not.toBeNull();

    // Zero native title attributes on rows or action buttons (#29).
    expect(container.querySelector("[title]")).toBeNull();

    // Unclipped 2px × 16px active tick inset at 4px (--space-xxs).
    const sheet = readRepoFile("src/styles/dockPanels.css");
    const tickStart = sheet.indexOf(".nex-sessions-row.is-current::before {");
    expect(tickStart).toBeGreaterThan(-1);
    const tickBody = sheet.slice(tickStart, sheet.indexOf("}", tickStart));
    expect(tickBody).toMatch(/inset-inline-start:\s*var\(--space-xxs\)/);
    expect(tickBody).toMatch(/width:\s*var\(--space-xxxs\)/);
    expect(tickBody).toMatch(/height:\s*var\(--space-md\)/);
  });
});

describe("sessions panel — Stage 14 PR 3 Projects grouping (#35)", () => {
  it("groups registered roots plus orphan active roots under Projects, unbound rows under Conversations, and archived under Archived (N)", () => {
    const onAddProject = vi.fn();
    const { container } = renderPanel({
      workspaceRoots: ["D:\\projects\\nx", "D:\\projects\\empty-repo"],
      activeWorkspaceRoot: "D:\\projects\\nx",
      onAddProject,
      conversations: [
        conversation({
          id: 1,
          title: "Bound to nx",
          workspace_root: "D:\\projects\\nx",
          updated_at: 2000,
        }),
        conversation({
          id: 2,
          title: "Orphan project chat",
          workspace_root: "D:\\archive\\orphan",
          updated_at: 3000,
        }),
        conversation({
          id: 3,
          title: "Legacy unbound chat",
          workspace_root: null,
          updated_at: 1500,
        }),
        conversation({
          id: 4,
          title: "Archived nx chat",
          status: "archived",
          workspace_root: "D:\\projects\\nx",
          updated_at: 500,
        }),
      ],
    });

    const sectionLabels = [
      ...container.querySelectorAll(".nex-dock-panel-group"),
    ].map((node) => node.textContent);
    expect(sectionLabels).toEqual(["Projects", "Conversations"]);

    // Order: active project first (nx), then most recent updated_at desc (orphan),
    // then remaining registered root in registry order (empty-repo).
    const projectOrder = [
      ...container.querySelectorAll("[data-project-path]"),
    ].map((node) => node.getAttribute("data-project-path"));
    expect(projectOrder).toEqual([
      "D:\\projects\\nx",
      "D:\\archive\\orphan",
      "D:\\projects\\empty-repo",
    ]);

    // Unbound row appears under Conversations.
    expect(
      screen.getByRole("button", { name: /Legacy unbound chat/ })
    ).toBeInTheDocument();

    // Archived stays global below Conversations.
    expect(
      screen.getByRole("button", { name: "Archived (1)" })
    ).toHaveAttribute("aria-expanded", "false");

    // Add project button invokes folder picker handler.
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));
    expect(onAddProject).toHaveBeenCalledTimes(1);
  });

  it("disambiguates duplicate basenames as `name · parent` and exposes full path in tooltip", () => {
    const { container } = renderPanel({
      workspaceRoots: ["D:\\projects\\nx", "C:\\work\\nx", "D:\\projects\\ah"],
      conversations: [
        conversation({
          id: 1,
          title: "First nx chat",
          workspace_root: "D:\\projects\\nx",
        }),
        conversation({
          id: 2,
          title: "Second nx chat",
          workspace_root: "C:\\work\\nx",
        }),
      ],
    });

    const names = [...container.querySelectorAll(".nex-project-name")].map(
      (node) => node.textContent
    );
    expect(names).toEqual(["nx · projects", "nx · work", "ah"]);

    const bubbles = [
      ...document.body.querySelectorAll('[data-slot="tooltip-bubble"]'),
    ].map((node) => node.textContent);
    expect(bubbles).toContain("D:\\projects\\nx");
    expect(bubbles).toContain("C:\\work\\nx");
    expect(bubbles).toContain("D:\\projects\\ah");
  });

  it("persists collapsed project state in localStorage and auto-expands matching collapsed projects on filter", () => {
    const { unmount } = renderPanel({
      workspaceRoots: ["D:\\projects\\nx", "D:\\projects\\ah"],
      activeWorkspaceRoot: "D:\\projects\\nx",
      conversations: [
        conversation({
          id: 1,
          title: "Stage 14 research",
          workspace_root: "D:\\projects\\nx",
        }),
        conversation({
          id: 2,
          title: "Alpha helper",
          workspace_root: "D:\\projects\\ah",
        }),
      ],
    });

    const nxHeader = screen.getByRole("button", { name: /nx\s*1/ });
    expect(nxHeader).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(nxHeader);
    expect(nxHeader).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: /Stage 14 research/ })).toBeNull();
    expect(
      JSON.parse(
        window.localStorage.getItem(PROJECTS_COLLAPSED_STORAGE_KEY) ?? "[]"
      )
    ).toEqual(["D:\\projects\\nx"]);

    // Remounting restores collapsed state from localStorage.
    unmount();
    renderPanel({
      workspaceRoots: ["D:\\projects\\nx", "D:\\projects\\ah"],
      activeWorkspaceRoot: "D:\\projects\\nx",
      conversations: [
        conversation({
          id: 1,
          title: "Stage 14 research",
          workspace_root: "D:\\projects\\nx",
        }),
        conversation({
          id: 2,
          title: "Alpha helper",
          workspace_root: "D:\\projects\\ah",
        }),
      ],
    });
    expect(screen.queryByRole("button", { name: /Stage 14 research/ })).toBeNull();

    // Filtering auto-expands matching collapsed group and hides non-matching groups.
    fireEvent.change(filter(), { target: { value: "Stage 14" } });
    expect(
      screen.getByRole("button", { name: /Stage 14 research/ })
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /ah/ })).toBeNull();
  });

  it("truncates project groups after 5 rows behind `Show N more` and wires hover `+` and `⋯` actions", () => {
    const onNewInProject = vi.fn();
    const onSelectProject = vi.fn();
    const onRemoveProject = vi.fn();
    const items = Array.from({ length: 7 }, (_, i) =>
      conversation({
        id: i + 1,
        title: `Thread ${i + 1}`,
        workspace_root: "D:\\projects\\nx",
        updated_at: 2000 - i,
      })
    );

    renderPanel({
      workspaceRoots: ["D:\\projects\\nx", "D:\\projects\\ah"],
      activeWorkspaceRoot: "D:\\projects\\ah",
      conversations: items,
      onNewInProject,
      onSelectProject,
      onRemoveProject,
    });

    // Only first 5 visible initially; Show 2 more expands all 7.
    expect(screen.getByRole("button", { name: /Thread 5/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Thread 6/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more" }));
    expect(screen.getByRole("button", { name: /Thread 6/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Thread 7/ })).toBeInTheDocument();

    // Hover `+` creates a new conversation in that project.
    fireEvent.click(
      screen.getByRole("button", { name: "New conversation in nx" })
    );
    expect(onNewInProject).toHaveBeenCalledWith("D:\\projects\\nx");

    // Hover `⋯` menu exposes Set as active workspace and Remove project.
    fireEvent.click(screen.getByRole("button", { name: "Actions for nx" }));
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Set as active workspace" })
    );
    expect(onSelectProject).toHaveBeenCalledWith("D:\\projects\\nx");

    fireEvent.click(screen.getByRole("button", { name: "Actions for nx" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
    expect(onRemoveProject).toHaveBeenCalledWith("D:\\projects\\nx");
  });

  it("retains unassigned history while Projects loads, retries, or has no registrations", () => {
    const retry = vi.fn();
    const props = {
      conversations: [conversation({ workspace_root: null })], loading: false, activeId: null,
      onOpen: vi.fn(), onExport: vi.fn(), onRename: vi.fn(), onArchive: vi.fn(), onRestore: vi.fn(),
      onDelete: vi.fn(), onAddProject: vi.fn(), workspaceRoots: [],
    };
    const state = (extra: Partial<SessionsPanelProps>) => (
      <LocaleProvider><SessionsPanel {...props} projectsStatus="complete" {...extra} /></LocaleProvider>
    );
    const view = render(state({ projectsStatus: "loading" }));
    expect(screen.getByRole("status")).toHaveTextContent(/loading/i);
    expect(screen.queryByText("No projects added")).toBeNull();
    view.rerender(state({ projectsStatus: "unavailable", onRetryProjects: retry }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: /Alpha thread/ })).toBeInTheDocument();
    view.rerender(state({}));
    expect(screen.getByText("No projects added")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add project" })).toBeInTheDocument();
    expect(view.container.querySelector("[data-project-path]")).toBeNull();
  });

  it("rehomes focus after adding or removing a project", async () => {
    const path = "/user/agent_workspace";
    const props = {
      conversations: [], loading: false, activeId: null, onOpen: vi.fn(), onExport: vi.fn(),
      onRename: vi.fn(), onArchive: vi.fn(), onRestore: vi.fn(), onDelete: vi.fn(),
      onAddProject: vi.fn(async () => [path]), onRemoveProject: vi.fn(async () => []),
    };
    const state = (roots: string[]) => (
      <LocaleProvider><SessionsPanel {...props} projectsStatus="complete" workspaceRoots={roots} /></LocaleProvider>
    );
    const view = render(state([]));
    const add = screen.getByRole("button", { name: "Add project" });
    add.focus();
    fireEvent.click(add);
    view.rerender(state([path]));
    await waitFor(() => expect(view.container.querySelector(".nex-project-head")).toHaveFocus());
    fireEvent.click(screen.getByRole("button", { name: "Actions for agent_workspace" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
    view.rerender(state([]));
    await waitFor(() => expect(add).toHaveFocus());
  });

  it("restores focus to the invoking project action on Escape", () => {
    renderPanel({ conversations: [], workspaceRoots: ["/work/long-project-name"], onRemoveProject: vi.fn() });
    const trigger = screen.getByRole("button", { name: "Actions for long-project-name" });
    trigger.focus();
    fireEvent.click(trigger);
    const item = screen.getByRole("menuitem", { name: "Remove project" });
    expect(item).toHaveFocus();
    const outerKeyDown = vi.fn();
    window.addEventListener("keydown", outerKeyDown);
    try {
      fireEvent.keyDown(item, { key: "Escape" });
    } finally {
      window.removeEventListener("keydown", outerKeyDown);
    }
    expect(outerKeyDown).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("aligns the Projects + button flush with the right sidebar gutter and reveals project count only on hover/focus", () => {
    const sheet = readRepoFile("src/styles/dockPanels.css");

    // 4px (.nex-sessions-scroll) + 4px (--space-xxs) = 8px (--space-xs) right gutter.
    const sectionHeadStart = sheet.indexOf(".nex-projects-section-head {");
    expect(sectionHeadStart).toBeGreaterThan(-1);
    const sectionHeadBody = sheet.slice(
      sectionHeadStart,
      sheet.indexOf("}", sectionHeadStart)
    );
    expect(sectionHeadBody).toMatch(
      /margin:\s*var\(--space-xs\)\s+var\(--space-xxs\)\s+var\(--space-xxs\)\s+var\(--space-xs\)/
    );

    // Project count hidden at rest (opacity: 0), fades in over --motion-duration-hover (120ms).
    const countStart = sheet.indexOf(".nex-project-count {");
    expect(countStart).toBeGreaterThan(-1);
    const countBody = sheet.slice(countStart, sheet.indexOf("}", countStart));
    expect(countBody).toMatch(/opacity:\s*0/);
    expect(countBody).toMatch(
      /transition:\s*opacity\s+var\(--motion-duration-hover\)/
    );

    // One intrinsic seat per action, never a hover-time change in row padding.
    expect(sheet).toMatch(/\.nex-project-head-wrap\s*\{[^}]*display:\s*grid/);
    expect(sheet).toMatch(/\.nex-project-head-wrap\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);
    expect(sheet).not.toMatch(/\.nex-project-head-wrap[^{]*:(?:hover|focus-within)[^{]*\.nex-project-head\s*\{[^}]*padding/);
    const actions = sheet.match(/\.nex-project-actions\s*\{([^}]*)\}/)?.[1];
    expect(actions).toBeDefined();
    expect(actions).not.toMatch(/background|position:\s*absolute/);
    expect(sheet).not.toContain(".nex-project-head-wrap:hover .nex-project-head");
    expect(sheet).toContain(":has(:focus-visible)");

  });
});
