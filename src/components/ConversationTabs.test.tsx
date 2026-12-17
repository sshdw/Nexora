//! Permanent strip, compact split identities, keyboard activation and overflow.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LocaleProvider } from "../lib/useLocale";
import ConversationPane from "./ConversationPane";
import ConversationTabs, { type TabEntry } from "./ConversationTabs";
import WorkspaceChip from "./WorkspaceChip";
import type { AutonomyStore } from "../lib/useAutonomy";
import type { Conversation } from "../lib/tauri";
import type { WorkspaceStore } from "../lib/useWorkspace";

// The pane's content is not under test here (thread/composer are P3/P4
// surfaces) — stubbing it keeps this suite on the header and the strip.
vi.mock("./ConversationView", () => ({
  default: () => <div data-testid="conversation-view" />,
}));

const TABS: TabEntry[] = [
  { id: 1, title: "Refactor the parser", archived: false },
  { id: 2, title: "Обзор миграции схемы", archived: false },
];

function tabStrip(
  overrides: Partial<Parameters<typeof ConversationTabs>[0]> = {}
) {
  const props = {
    tabs: TABS,
    activeId: TABS[0]!.id,
    splitId: null,
    onActivate: vi.fn(),
    onClose: vi.fn(),
    splitOpen: false,
    onToggleSplit: vi.fn(),
    ...overrides,
  };
  const view = render(
    <LocaleProvider>
      <ConversationTabs {...props} />
    </LocaleProvider>
  );
  return { props, view };
}

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 1,
    title: "Refactor the parser",
    status: "active",
    created_at: 0,
    updated_at: 0,
    workspace_root: null,
    ...overrides,
  };
}

const autonomy = {
  access: {
    profile: "standard",
    loading: false,
    saving: false,
    error: null,
    reload: vi.fn(async () => {}),
    setProfile: vi.fn(async () => null),
  },
  mode: "suggest",
  setMode: vi.fn(),
  budgetUsd: 1,
  setBudgetUsd: vi.fn(),
  dailyUsd: 0,
} as unknown as AutonomyStore;

function workspaceStub(
  overrides: Partial<WorkspaceStore> = {}
): WorkspaceStore {
  return {
    root: null,
    configured: false,
    recent: [],
    roots: [],
    loading: false,
    saving: false,
    error: null,
    reload: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    selectRecent: vi.fn(async () => null),
    addRootFolder: vi.fn(async () => null),
    addRoot: vi.fn(async () => null),
    removeRoot: vi.fn(async () => null),
    ...overrides,
  };
}

function pane(overrides: Partial<Parameters<typeof ConversationPane>[0]> = {}) {
  const props = {
    conversation: conversation(),
    selectedProvider: null,
    selectedModel: null,
    models: [],
    onSelectModel: vi.fn(),
    modelError: null,
    autonomy,
    draft: "",
    setDraft: vi.fn(),
    onOpenSettings: vi.fn(),
    onMessageSent: vi.fn(),
    workspace: workspaceStub(),
    secondary: false,
    ...overrides,
  };
  render(
    <LocaleProvider>
      <ConversationPane {...props} />
    </LocaleProvider>
  );
  return props;
}

afterEach(() => {
  cleanup();
});

// jsdom implements no scrolling at all — `scrollIntoView` is simply
// absent from Element.prototype, and the strip calls it on every
// active-tab change. Stubbed for the whole file (one test asserts on
// the call itself), restored on teardown.
const realScrollIntoView = Element.prototype.scrollIntoView;
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  Element.prototype.scrollIntoView = realScrollIntoView;
});

describe("exactly one Split control (SYSTEM §4, MAP row 5)", () => {
  it("keeps the opener in the tab strip and flips its label with the state", () => {
    tabStrip();
    const closedControl = screen.getAllByRole("button", { name: /split/i });
    expect(closedControl).toHaveLength(1);
    expect(closedControl[0]).toHaveTextContent("Split");

    cleanup();

    const open = tabStrip({ splitOpen: true });
    const openControl = screen.getAllByRole("button", { name: /split/i });
    expect(openControl).toHaveLength(1);
    expect(openControl[0]).toHaveTextContent("Close split");
    fireEvent.click(openControl[0]!);
    expect(open.props.onToggleSplit).toHaveBeenCalledTimes(1);
  });

  it("renders no Split control in the pane header", () => {
    // The header owns no split props at all — the prop chain a header
    // Split button needed was removed with the control (SYSTEM §4), so
    // the default pane is the whole surface under test.
    pane();
    expect(screen.queryAllByRole("button", { name: /split/i })).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /export/i })).toBeNull();
    expect(document.querySelector(".nex-pane-header")).toBeNull();
  });
});

describe("permanent strip and compact pane identities (Stage5 PR5A)", () => {
  it.each([0, 1, 2])("keeps one trailing Split control at %i tabs", (count) => {
    const { props } = tabStrip({
      tabs: TABS.slice(0, count),
      activeId: count ? 1 : null,
    });
    const split = screen.getByRole("button", { name: "Split" });
    expect(split).toHaveAttribute("aria-pressed", "false");
    expect(split.closest(".nex-tabstrip-actions")).toBe(
      document.querySelector(".nex-tabstrip")?.lastElementChild
    );
    expect(screen.queryAllByRole("tab")).toHaveLength(count);
    if (count < 2) {
      expect(split).toBeDisabled();
      fireEvent.click(split);
      expect(props.onToggleSplit).not.toHaveBeenCalled();
    } else expect(split).toBeEnabled();
  });

  it("keeps split close enabled and pressed", () => {
    tabStrip({ splitOpen: true, splitId: 2 });
    expect(screen.getByRole("button", { name: "Close split" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByRole("button", { name: "Close split" })).toBeEnabled();
  });

  it("names archived single panes without adding a header or badge", () => {
    pane({ conversation: conversation({ status: "archived" }) });
    expect(
      screen.getByRole("region", { name: "Refactor the parser (archived)" })
    ).toBeInTheDocument();
    expect(document.querySelector(".nex-pane-identity")).toBeNull();
  });

  it("shows compact split titles with full titles and archived identity", () => {
    const title = "An extremely long conversation title ".repeat(8);
    pane({ split: true, conversation: conversation({ title }) });
    pane({
      split: true,
      secondary: true,
      conversation: conversation({
        id: 2,
        title: "History",
        status: "archived",
      }),
    });
    expect(document.querySelectorAll(".nex-pane-title-badge")).toHaveLength(2);
    expect(document.querySelector(".nex-pane-title-badge")).toHaveAttribute(
      "title",
      title
    );
    expect(screen.getByText("Archived")).toBeInTheDocument();
    expect(screen.getAllByTestId("conversation-view")).toHaveLength(2);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});

describe("tab strip grammar (MAP row 4)", () => {
  it("carries no create control: New lives in the Dock (D-04)", () => {
    tabStrip();
    // The strip used to end in a `+`. The register moved creation to the
    // Dock's first destination and forbids the duplicate entry point, so
    // the strip's trailing group is Split alone.
    expect(
      screen.queryByRole("button", { name: "New conversation" })
    ).not.toBeInTheDocument();
    // Zen is deleted outright (R6-04): no control, no leftover tab-strip
    // affordance.
    expect(screen.queryByRole("button", { name: "Zen" })).toBeNull();
    const focusable = Array.from(
      document.querySelectorAll(".nex-tabstrip button, .nex-tabstrip a[href]")
    );
    expect(focusable[focusable.length - 1]).toHaveTextContent("Split");
  });

  it("marks the active tab with aria-selected and nothing else", () => {
    tabStrip();
    const selected = screen
      .getAllByRole("tab")
      .filter((tab) => tab.getAttribute("aria-selected") === "true");
    expect(selected).toHaveLength(1);
    expect(selected[0]).toHaveAccessibleName("Refactor the parser");
  });

  it("scrolls the active tab into view when it changes", () => {
    // jsdom implements no scrolling; the CONTRACT is that the strip
    // asks the browser to bring the active tab into view.
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    const { view } = tabStrip();
    scroll.mockClear();
    view.rerender(
      <LocaleProvider>
        <ConversationTabs
          tabs={TABS}
          activeId={TABS[1]!.id}
          splitId={null}
          onActivate={vi.fn()}
          onClose={vi.fn()}
          splitOpen={false}
          onToggleSplit={vi.fn()}
        />
      </LocaleProvider>
    );
    expect(scroll).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("moves and activates with the arrow keys, and closes per tab", () => {
    const { props } = tabStrip();
    const [first, second] = screen.getAllByRole("tab");

    fireEvent.keyDown(first!, { key: "ArrowRight" });
    expect(second).toHaveFocus();
    expect(props.onActivate).toHaveBeenCalledWith(2);

    fireEvent.keyDown(second!, { key: "Home" });
    expect(first).toHaveFocus();
    // Arriving at the tab that is ALREADY primary moves focus and
    // nothing else — no redundant activation.
    expect(props.onActivate).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(first!, { key: "End" });
    expect(second).toHaveFocus();

    fireEvent.click(
      screen.getByRole("button", { name: "Close Обзор миграции схемы" })
    );
    expect(props.onClose).toHaveBeenCalledWith(2);
  });

  it("annotates the tab shown in the split pane", () => {
    tabStrip({ splitId: 2 });
    const splitTab = screen.getAllByRole("tab")[1]!;
    expect(splitTab).toHaveAccessibleName(
      "Обзор миграции схемы (open in split pane)"
    );
  });

  it("renders lifecycle badges for running, approval, and background unread tabs", () => {
    tabStrip({
      activeId: 1,
      tabs: [
        { id: 1, title: "Active run", archived: false, liveStatus: "running" },
        {
          id: 2,
          title: "Needs approval",
          archived: false,
          liveStatus: "approval",
        },
        { id: 3, title: "Finished bg", archived: false, liveStatus: "unread" },
      ],
    });
    const [runningTab, approvalTab, unreadTab] = screen.getAllByRole("tab");
    expect(runningTab).toHaveAccessibleName("Active run (running)");
    expect(runningTab?.querySelector(".nex-tab-status-spinner")).not.toBeNull();

    expect(approvalTab).toHaveAccessibleName("Needs approval (needs approval)");
    expect(
      approvalTab?.querySelector(".nex-tab-status-dot.is-approval")
    ).not.toBeNull();

    expect(unreadTab).toHaveAccessibleName("Finished bg (completed)");
    expect(
      unreadTab?.querySelector(".nex-tab-status-dot.is-unread")
    ).not.toBeNull();
  });

  it("aligns Split and Overview controls in the trailing action group without native title", () => {
    const onToggleInspector = vi.fn();
    tabStrip({ onToggleInspector, inspectorOpen: true });
    const splitBtn = screen.getByRole("button", { name: "Split" });
    const overviewBtn = screen.getByRole("button", { name: "Overview" });
    expect(splitBtn).not.toHaveAttribute("title");
    expect(overviewBtn).not.toHaveAttribute("title");
    expect(overviewBtn).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(overviewBtn);
    expect(onToggleInspector).toHaveBeenCalledTimes(1);
  });
});

describe("quiet control tone — no control takes the UA's `buttontext` (Defect A)", () => {
  /** One strip/pane-header control: ghost at rest, brightening through
   *  the variant's own utility.
   *
   *  What this pins, and why it is the contract rather than a class-name
   *  snapshot: a `<button>` with no colour of its own takes the UA's
   *  `color: buttontext`, and before R6-08 (no `color-scheme` on the themed
   *  roots) that resolved to BLACK — the tab close ×, the `+`, Split and
   *  the pane header's export glyph were invisible on the strip's
   *  elevated bar (measured on real Tauri frames). `ghost` is the variant
   *  all four use (Button `quiet` → ghost, IconButton → ghost), and
   *  it declares NO rest `text-*` — that absence is the bug's mechanism.
   *  Their rest tone now comes from the one base-layer fallback in
   *  src/index.css; the hover brighten from the utility asserted below.
   *  theme.test.ts pins the fallback's layer and its non-`!important`
   *  shape, which is what keeps a variant's own `text-*` on top. */
  function expectQuietControl(control: HTMLElement) {
    expect(control).toHaveAttribute("data-variant", "ghost");
    const classes = control.className.split(/\s+/).filter(Boolean);
    // The brighten rides the existing variant utility, not new CSS.
    expect(classes).toContain("hover:text-foreground");
    // No REST colour utility. (`text-sm` on the base string is the type
    // scale, not a colour — it is filtered by name below.) If a colour
    // ever lands here, the control has stopped using the fallback and the
    // reasoning above stops holding.
    const restColours = classes.filter((token) =>
      /^text-(?:foreground|background|card-foreground|popover-foreground|primary|primary-foreground|secondary-foreground|muted-foreground|accent-foreground|destructive|tick|ring|border|input)$/.test(
        token
      )
    );
    expect(restColours).toEqual([]);
  }

  it("covers the tab close and Split", () => {
    tabStrip();
    expectQuietControl(
      screen.getByRole("button", { name: "Close Refactor the parser" })
    );
    expectQuietControl(screen.getByRole("button", { name: "Split" }));
  });

  it("keeps workspace and export furniture out of the strip", () => {
    tabStrip();
    expect(document.querySelector(".nex-workspace-chip")).toBeNull();
    expect(screen.queryByRole("button", { name: /export/i })).toBeNull();
  });

  it("leaves the tab label a plain button on its own token, not a ghost", () => {
    // The tab row was never UA-coloured: `.nex-tab-label` declares
    // `color: inherit` and `.nex-tab` owns the token (a class rule, so
    // it out-ranks the base `button` type selector). Asserted so the
    // new fallback cannot be read as "every button in the strip is a
    // ghost now" — the tabs keep their own two-signal grammar.
    tabStrip();
    const tab = screen.getAllByRole("tab")[0]!;
    expect(tab).not.toHaveAttribute("data-variant");
    expect(tab.className).toBe("nex-tab-label");
  });
});

describe("workspace chip (MAP row 5, SYSTEM §4)", () => {
  function chip(props: Parameters<typeof WorkspaceChip>[0]) {
    const { container } = render(
      <LocaleProvider>
        <WorkspaceChip {...props} />
      </LocaleProvider>
    );
    return container;
  }

  it("shows the folder NAME and keeps the path in the tooltip", () => {
    const container = chip({ root: "D:\\projects\\nx", loading: false });
    const el = container.querySelector(".nex-workspace-chip")!;
    expect(el).toHaveTextContent("nx");
    expect(el).not.toHaveTextContent("projects");
    expect(el.getAttribute("title")).toBe("D:\\projects\\nx");
    expect(el.getAttribute("aria-label")).toContain("D:\\projects\\nx");
  });

  it("names a POSIX root the same way", () => {
    const container = chip({
      root: "/home/gogog/projects/nx/",
      loading: false,
    });
    expect(container.querySelector(".nex-workspace-chip")).toHaveTextContent(
      "nx"
    );
  });

  it("carries no glyph: no aria-hidden slot and no pictographic character", () => {
    const container = chip({ root: "D:\\projects\\nx", loading: false });
    // The emoji this chip used to render lived in exactly such a slot.
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.textContent ?? "").not.toMatch(
      /\p{Extended_Pictographic}/u
    );
  });

  it("shows the loading and unset states whole", () => {
    expect(chip({ root: null, loading: true })).toHaveTextContent("Workspace…");
    expect(chip({ root: null, loading: false })).toHaveTextContent(
      "Workspace unset"
    );
  });
});
