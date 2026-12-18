//! Agent Activity Spine + run-state visuals (#153).
//!
//! Behavior pins only — no timing assertions, no sleeps (repo policy).
//! Fixtures below are built to the vocabulary the backend actually persists —
//! `kind` ∈ `model_turn` | `tool_call` | `approval` and `agent_steps.status`
//! ∈ `succeeded` | `failed` | `denied` | `cancelled` (the CHECK in
//! `database.rs`), mapped onto the render views this component consumes
//! (`AgentRunView` / `AgentStepView`, the shapes the live hook emits).
//! `useAgentRun.test.tsx:48-103` builds its `AgentStep` rows with
//! `kind: "tool"` and `status: "ok"`, which that persisted vocabulary
//! excludes, so it exercises the hook's own mapping rather than this
//! component's and is deliberately not treated as authoritative here.
//!
//! jsdom ships no layout and computes no cascade, so these tests pin the two
//! things jsdom CAN prove, and leave the rest to the stylesheet:
//!   1. WHICH elements exist — a rail for every run, a connector per row, and
//!      a pulse element present only for an executing run. Absence (not
//!      `opacity: 0`) is the structural guarantee.
//!   2. WHICH state each run renders — the run-status class, the per-row
//!      fade bucket, the fold gate, and the fold summary in both locales.
//! The pulse's animation, its CSS gating and its reduced-motion fallback
//! live in conversation.css + the global motion.css gate.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentRunView, AgentStepView, RevertOutcome } from "../lib/useAgentRun";
import type { FileCheckpoint } from "../lib/tauri";
import { LOCALE_KEY, LocaleProvider } from "../lib/useLocale";
import AgentRunSteps, { type AgentRunStepsProps } from "./AgentRunSteps";

/** `AgentStep` row shape → `AgentStepView` (mirrors the hook's `toStepView`). */
function stepView(overrides: Partial<AgentStepView> = {}): AgentStepView {
  return {
    id: 11,
    step_id: 11,
    run_id: 7,
    seq: 1,
    kind: "tool_call",
    tool_name: "read_file",
    arguments: "{}",
    observation: "out",
    observation_len: 3,
    observation_truncated: false,
    observation_full: null,
    observation_loading: false,
    observation_error: null,
    status: "succeeded",
    started_at: 1000,
    duration_ms: 5,
    ...overrides,
  };
}

/** `AgentRun` row shape → `AgentRunView`. */
function runView(overrides: Partial<AgentRunView> = {}): AgentRunView {
  return {
    run_id: 7,
    conversation_id: 1,
    status: "running",
    model: "test-model",
    started_at: 1000,
    finished_at: null,
    error: null,
    steps: [],
    // AC-102/ADD-08 shape: fixtures carry their steps, so loaded = true.
    steps_loaded: true,
    total_steps: 0,
    pending_approval: null,
    ...overrides,
  };
}

/** Five steps out of `seq` order: 2 file reads, 1 command, 1 search and a
 * model turn (4 tool calls total). */
function mixedSteps(): AgentStepView[] {
  return [
    stepView({
      id: 11,
      seq: 3,
      tool_name: "execute_command",
      arguments: '{"command":"ls"}',
    }),
    stepView({
      id: 12,
      seq: 1,
      kind: "model_turn",
      tool_name: null,
      observation: "thinking",
    }),
    stepView({
      id: 13,
      seq: 5,
      tool_name: "search_files",
      arguments: '{"query":"refreshToken"}',
    }),
    stepView({ id: 14, seq: 2 }),
    stepView({ id: 15, seq: 4 }),
  ];
}

function noopProps(): Omit<AgentRunStepsProps, "run"> {
  return {
    onResolveApproval: vi.fn(),
    onContinue: vi.fn(),
    onPause: vi.fn(),
    onResume: vi.fn(),
    onExpandStep: vi.fn(),
    onCollapseStep: vi.fn(),
  };
}

function renderRun(
  run: AgentRunView,
  props: Partial<Omit<AgentRunStepsProps, "run">> = {}
) {
  const base: Omit<AgentRunStepsProps, "run"> = { ...noopProps(), ...props };
  const view = render(
    <LocaleProvider>
      <AgentRunSteps {...base} run={run} />
    </LocaleProvider>
  );
  return {
    ...view,
    rerenderRun: (
      next: AgentRunView,
      nextProps: Partial<Omit<AgentRunStepsProps, "run">> = {}
    ) =>
      view.rerender(
        <LocaleProvider>
          <AgentRunSteps {...base} {...nextProps} run={next} />
        </LocaleProvider>
      ),
  };
}

/** The run's one line — a disclosure button whenever the run has steps, a
 * static status span when it has none (D6). */
const disclosure = (c: HTMLElement): HTMLElement | null =>
  c.querySelector(".nex-agent-run-disclosure");

const rail = (c: HTMLElement): Element | null =>
  c.querySelector(".nex-agent-spine");
const pulse = (c: HTMLElement): Element | null =>
  c.querySelector(".nex-agent-spine-pulse");
const connectors = (c: HTMLElement): Element[] => [
  ...c.querySelectorAll(".nex-agent-step-slot"),
];
const rows = (c: HTMLElement): Element[] => [
  ...c.querySelectorAll(".nex-agent-step"),
];
const seqOf = (row: Element): string | null => {
  const seq = row.getAttribute("data-step-seq");
  return seq ? `#${seq}` : null;
};

afterEach(() => {
  cleanup();
  localStorage.removeItem(LOCALE_KEY);
});

describe("Agent Activity Spine", () => {
  it.each([
    ["en", "Interrupted", "Recorded steps remain available.", "Continue"],
    ["ru", "Прерван", "Записанные шаги сохранены и доступны.", "Продолжить"],
  ])(
    "renders manual Continue on interrupted history in %s without auto-running or reviving stale approvals",
    (locale, label, note, continueLabel) => {
      localStorage.setItem(LOCALE_KEY, locale);
      const callbacks = noopProps();
      const { container, rerender } = renderRun(
        runView({
          status: "interrupted",
          interrupted: true,
          finished_at: 1001,
          error: "run interrupted by application shutdown",
          steps: mixedSteps(),
          // A stale park must never revive approval controls on retained history.
          pending_approval: {
            call_id: "old",
            name: "write_file",
            arguments: "{}",
            timeout_secs: 600,
            requested_at: 1000,
          },
        }),
        callbacks
      );
      expect(disclosure(container)?.textContent).toContain(label);
      expect(container.textContent).toContain(note);
      expect(
        container.querySelector(".nex-agent-run-state-quiet")
      ).not.toBeNull();
      expect(container.querySelector(".nex-agent-failure")).toBeNull();
      expect(container.querySelector(".nex-agent-approval")).toBeNull();
      expect(pulse(container)).toBeNull();

      const continueBtn = screen.getByRole("button", { name: continueLabel });
      expect(continueBtn).toBeEnabled();

      const line = disclosure(container);
      expect(line).not.toBeNull();
      fireEvent.click(line!);
      fireEvent.click(line!);
      expect(rows(container)).toHaveLength(5);
      for (const callback of Object.values(callbacks))
        expect(callback).not.toHaveBeenCalled();

      fireEvent.click(continueBtn);
      expect(callbacks.onContinue).toHaveBeenCalledTimes(1);
      expect(callbacks.onContinue).toHaveBeenCalledWith(7);

      rerender(
        <LocaleProvider>
          <AgentRunSteps
            run={runView({ status: "interrupted", interrupted: true })}
            hasActiveRun
            {...callbacks}
          />
        </LocaleProvider>
      );
      expect(
        screen.getByRole("button", { name: continueLabel })
      ).toBeDisabled();
    }
  );

  it("renders borderless indented step rows without vertical spine bars (#9)", () => {
    const run = runView({ steps: mixedSteps() });
    const { container, rerenderRun } = renderRun(run);

    // Stage 13 UI-PR 4 (#9): noisy vertical spine bars are removed.
    expect(rail(container)).toBeNull();
    expect(pulse(container)).toBeNull();
    // A working run uses static emphasis on the one-line header.
    expect(container.querySelector(".nex-spinner")).toBeNull();
    expect(
      container.querySelector(".nex-agent-run-status.is-live")
    ).not.toBeNull();
    expect(container.querySelector(".nex-agent-run")?.className).toContain(
      "nex-agent-run-state-running"
    );
    expect(connectors(container)).toHaveLength(5);
    expect(
      connectors(container)[connectors(container).length - 1].className
    ).toContain("nex-agent-step-slot-current");
    expect(connectors(container)[0].className).not.toContain(
      "nex-agent-step-slot-current"
    );

    const stateClass: Record<string, string> = {
      queued: "nex-agent-run-state-quiet",
      paused: "nex-agent-run-state-paused",
      completed: "nex-agent-run-state-completed",
      cancelled: "nex-agent-run-state-cancelled",
      budget_exhausted: "nex-agent-run-state-budget",
      spend_limit_exceeded: "nex-agent-run-state-spend",
      error: "nex-agent-run-state-error",
    };
    for (const [status, expectedClass] of Object.entries(stateClass)) {
      rerenderRun(runView({ status, steps: mixedSteps() }));
      expect(rail(container)).toBeNull();
      expect(pulse(container)).toBeNull();
      expect(
        container.querySelector(".nex-agent-run")?.className,
        `class for ${status}`
      ).toContain(expectedClass);
      expect(
        connectors(container),
        `status ${status} must keep its step slots`
      ).toHaveLength(5);
    }
  });

  it("keeps the read on a run parked on an approval, with no spinner and no vertical spine", () => {
    const { container } = renderRun(
      runView({
        status: "running",
        steps: mixedSteps(),
        pending_approval: {
          call_id: "call-1",
          name: "execute_command",
          arguments: '{"command":"rm -rf build"}',
          timeout_secs: 0,
          requested_at: 1000,
        },
      })
    );

    expect(rail(container)).toBeNull();
    expect(connectors(container)).toHaveLength(5);
    expect(pulse(container)).toBeNull();
    expect(container.querySelector(".nex-spinner")).toBeNull();
    expect(container.querySelector(".nex-agent-run-status.is-live")).toBeNull();
    expect(container.querySelector(".nex-agent-run")?.className).toContain(
      "nex-agent-run-parked"
    );
    expect(
      screen.getByRole("region", { name: "Approval required" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Allow once" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
  });

  it("changes no markup under prefers-reduced-motion, and stops the ticking clock", () => {
    const matchMedia = window.matchMedia;
    const queries: string[] = [];
    let prefersReduced = true;
    window.matchMedia = ((query: string) => {
      queries.push(query);
      return {
        matches: prefersReduced && query.includes("reduce"),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    }) as unknown as typeof window.matchMedia;
    vi.useFakeTimers();

    try {
      const run = runView({ steps: mixedSteps() });
      const reduced = renderRun(run);
      const markup = reduced.container.innerHTML;
      reduced.unmount();

      prefersReduced = false;
      const motion = renderRun(run);
      expect(motion.container.innerHTML).toBe(markup);
      motion.unmount();

      prefersReduced = true;
      const nowSecs = Date.now() / 1000;
      const parked = runView({
        steps: mixedSteps(),
        pending_approval: {
          call_id: "call-r",
          name: "execute_command",
          arguments: "{}",
          timeout_secs: 600,
          requested_at: nowSecs,
        },
      });
      const intervalSpy = vi.spyOn(window, "setInterval");
      const timeoutSpy = vi.spyOn(window, "setTimeout");

      const reducedParked = renderRun(parked);
      expect(queries).toContain("(prefers-reduced-motion: reduce)");
      expect(
        intervalSpy,
        "reduced motion must not schedule a ticking clock"
      ).not.toHaveBeenCalled();
      expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 600_000);
      reducedParked.unmount();

      intervalSpy.mockClear();
      timeoutSpy.mockClear();
      prefersReduced = false;

      const motionParked = renderRun(parked);
      expect(intervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      expect(
        timeoutSpy,
        "motion arm must not fall back to the one-shot"
      ).not.toHaveBeenCalledWith(expect.any(Function), 600_000);
      motionParked.unmount();
      intervalSpy.mockRestore();
      timeoutSpy.mockRestore();
    } finally {
      vi.useRealTimers();
      window.matchMedia = matchMedia;
    }
  });
});

describe("temporal fade (brief 13.9)", () => {
  it("steps old rows down the ladder and never touches the current or protected rows", () => {
    const steps = [
      stepView({ id: 1, seq: 1 }),
      stepView({ id: 2, seq: 2 }),
      stepView({ id: 3, seq: 3, status: "failed" }),
      // An approval with NO status is the outstanding shape, and the only
      // one that protects: a granted park persists `status: "succeeded"`
      // (persistence.rs) and is settled, so it fades like any other row.
      stepView({
        id: 4,
        seq: 4,
        kind: "approval",
        tool_name: "execute_command",
        status: null,
      }),
      stepView({ id: 5, seq: 5, tool_name: "edit_file" }),
      stepView({ id: 6, seq: 6, observation_error: "boom" }),
      stepView({ id: 7, seq: 7 }),
    ];
    const { container } = renderRun(runView({ status: "running", steps }));
    const bySeq = new Map(
      rows(container).map((el) => [Number(seqOf(el)?.slice(1)), el])
    );

    // Age 0 (current) and age 1 stay at full ink: two dimmed rows would read
    // as a rendering fault rather than as age.
    expect(bySeq.get(7)?.className).toBe("nex-agent-step");
    expect(bySeq.get(6)?.className).toBe("nex-agent-step");
    // Age 2 → first ladder step; age 3 and deeper → the floor tier.
    expect(bySeq.get(5)?.className).toBe("nex-agent-step nex-agent-step-age-1");
    expect(bySeq.get(2)?.className).toBe("nex-agent-step nex-agent-step-age-2");
    expect(bySeq.get(1)?.className).toBe("nex-agent-step nex-agent-step-age-2");
    // Protected rows never fade, at any age: the outstanding approval row is
    // age 3 and the failed row age 4 here, so both would otherwise be dimmed.
    expect(bySeq.get(4)?.className).toBe("nex-agent-step");
    expect(bySeq.get(3)?.className).toBe("nex-agent-step");
    // A failed row also keeps its own connector tone.
    expect(connectors(container)[2].className).toContain(
      "nex-agent-step-slot-failed"
    );
  });

  it("never fades a denied or cancelled call, and keeps the failure tone", () => {
    // The vocabulary the backend actually writes: `denied` for the four
    // dispatch denials (document shell ban, WS-B.3 role gate, over-cap
    // batch, injection hold with no gate to park on) — each a tool_call
    // row with an `Error:` observation and NO approval row beside it (the
    // sticky-group and rule denials are approval ROWS, not tool_call
    // paths) — and `cancelled` for a call the cancellation token tripped
    // mid-flight.
    const denial =
      "Error: tool 'execute_command' is not available to agent role 'reader'";
    const steps = [
      stepView({ id: 1, seq: 1 }),
      stepView({
        id: 2,
        seq: 2,
        status: "failed",
        observation: "Error: exit 1",
      }),
      stepView({ id: 3, seq: 3, status: "denied", observation: denial }),
      stepView({ id: 4, seq: 4 }),
      stepView({
        id: 5,
        seq: 5,
        status: "cancelled",
        observation: "Error: interrupted",
      }),
      stepView({ id: 6, seq: 6 }),
    ];
    const { container } = renderRun(runView({ status: "running", steps }));
    const bySeq = new Map(
      rows(container).map((el) => [Number(seqOf(el)?.slice(1)), el])
    );

    // Age 4 and age 2 would otherwise be at the floor tier: the denial is
    // the only record that the model was refused, so it stays at full ink.
    expect(bySeq.get(2)?.className).toBe("nex-agent-step");
    expect(bySeq.get(3)?.className).toBe("nex-agent-step");
    expect(bySeq.get(5)?.className).toBe("nex-agent-step");
    // …and an untouched row at the same age still fades, so the pin above
    // is about the status and not about the position.
    expect(bySeq.get(1)?.className).toBe("nex-agent-step nex-agent-step-age-2");
    expect(bySeq.get(4)?.className).toBe("nex-agent-step nex-agent-step-age-1");
    // One predicate for the tone: denied and cancelled read as failed too.
    for (const idx of [1, 2, 4]) {
      expect(connectors(container)[idx].className).toContain(
        "nex-agent-step-slot-failed"
      );
    }
    expect(connectors(container)[3].className).not.toContain(
      "nex-agent-step-slot-failed"
    );
  });
});

describe("tool group folding (brief 13.33)", () => {
  /**
   * 7 steps: 5 tool calls (3 file ops — 2 reads + 1 write, 1 command,
   * 1 search) and 2 model turns. The shape test below pins every count.
   */
  const longRun = (overrides: Partial<AgentRunView> = {}): AgentRunView =>
    runView({
      status: "completed",
      steps: [
        ...mixedSteps(),
        stepView({
          id: 16,
          seq: 6,
          tool_name: "write_file",
          arguments: '{"path":"src/db.rs"}',
        }),
        stepView({ id: 17, seq: 7, kind: "model_turn", tool_name: null }),
      ],
      ...overrides,
    });

  it("pins the longRun fixture shape its doc comment states", () => {
    const steps = longRun().steps;
    const toolCalls = steps.filter((step) => step.kind === "tool_call");
    expect(steps).toHaveLength(7);
    expect(steps.filter((step) => step.kind === "model_turn")).toHaveLength(2);
    expect(toolCalls).toHaveLength(5);
    expect(
      toolCalls.filter(
        (step) =>
          step.tool_name === "read_file" || step.tool_name === "write_file"
      )
    ).toHaveLength(3);
    expect(
      toolCalls.filter((step) => step.tool_name === "execute_command")
    ).toHaveLength(1);
    expect(
      toolCalls.filter((step) => step.tool_name === "search_files")
    ).toHaveLength(1);
  });

  it("collapses a finished long run into one line and restores the same rows in order", () => {
    const { container, rerenderRun } = renderRun(longRun());

    const line = screen.getByRole("button", { name: /Done in 7 steps/ });
    expect(line).toHaveAttribute("aria-expanded", "false");
    // The one line says the outcome and the step count — not a second
    // summary block above a card.
    expect(line).toHaveTextContent("Done in 7 steps");
    expect(container.querySelector(".nex-agent-run-summary")).toBeNull();
    // The rows are hidden, never unmounted: the same objects stay in the tree.
    expect(container.querySelector(".nex-agent-timeline")).toHaveAttribute(
      "hidden"
    );
    expect(rows(container)).toHaveLength(7);

    const before = rows(container);
    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(line).toHaveAttribute("aria-controls", "nex-agent-timeline-7");
    expect(container.querySelector(".nex-agent-timeline")).not.toHaveAttribute(
      "hidden"
    );
    // The real results are counted once, in the expanded detail row.
    expect(container.querySelector(".nex-agent-run-summary")?.textContent).toBe(
      "1 file changed · 1 command · 5 tool calls"
    );
    expect(container.querySelectorAll(".nex-agent-run-summary")).toHaveLength(
      1
    );
    const after = rows(container);
    // Same seq order, and the very same element instances — which is what
    // preserves each row's own open/closed state across the round trip.
    expect(after.map(seqOf)).toEqual([
      "#1",
      "#2",
      "#3",
      "#4",
      "#5",
      "#6",
      "#7",
    ]);
    expect(after[2]).toBe(before[2]);

    fireEvent.click(line);
    const collapsed = rows(container);
    expect(collapsed.map(seqOf)).toEqual(after.map(seqOf));
    expect(collapsed[0]).toBe(after[0]);

    // A re-render mid-fold (every step frame does exactly this in the app)
    // keeps the folded state and the one line.
    rerenderRun(longRun());
    expect(container.querySelector(".nex-agent-timeline")).toHaveAttribute(
      "hidden"
    );
    expect(
      screen.getByRole("button", { name: /Done in 7 steps/ })
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("restores a row's own open state after the fold round trip", () => {
    const { container } = renderRun(longRun());
    const line = screen.getByRole("button", { name: /Done in 7 steps/ });

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    // A read row names itself by its verb now ("Read"), not the tool id.
    const readRows = screen.getAllByRole("button", { name: /Read/ });
    expect(readRows).toHaveLength(2);
    fireEvent.click(readRows[0]);
    expect(readRows[0]).toHaveAttribute("aria-expanded", "true");
    expect(
      readRows[0].parentElement?.querySelector(".nex-agent-step-body")
    ).toBeInTheDocument();

    fireEvent.click(line);
    expect(container.querySelector(".nex-agent-timeline")).toHaveAttribute(
      "hidden"
    );
    fireEvent.click(line);
    expect(container.querySelector(".nex-agent-timeline")).not.toHaveAttribute(
      "hidden"
    );

    const reopened = screen.getAllByRole("button", { name: /Read/ });
    expect(reopened[0]).toHaveAttribute("aria-expanded", "true");
    expect(
      reopened[0].parentElement?.querySelector(".nex-agent-step-body")
    ).toBeInTheDocument();
  });

  it("never folds a run that still needs the user's eye, nor a short one", () => {
    const parked = renderRun(
      longRun({
        pending_approval: {
          call_id: "call-9",
          name: "execute_command",
          arguments: "{}",
          timeout_secs: 0,
          requested_at: 1000,
        },
      })
    );
    expect(screen.queryByRole("button", { name: /tool calls/ })).toBeNull();
    expect(
      parked.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");
    parked.unmount();

    const failed = renderRun(
      longRun({
        steps: [
          ...mixedSteps(),
          stepView({ id: 16, seq: 6, status: "failed" }),
        ],
      })
    );
    expect(screen.queryByRole("button", { name: /tool calls/ })).toBeNull();
    expect(
      failed.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");
    failed.unmount();

    const broken = renderRun(
      longRun({
        steps: [
          ...mixedSteps(),
          stepView({ id: 16, seq: 6, observation_error: "gone" }),
        ],
      })
    );
    expect(screen.queryByRole("button", { name: /tool calls/ })).toBeNull();
    broken.unmount();

    // Below the fold threshold a summary row would cost more than the rows it
    // replaces, so a short finished run stays expanded.
    const short = renderRun(
      runView({ status: "completed", steps: mixedSteps() })
    );
    expect(screen.queryByRole("button", { name: /tool calls/ })).toBeNull();
    expect(rows(short.container)).toHaveLength(5);
    expect(pulse(short.container)).toBeNull();
    short.unmount();

    // A live run is never folded, however long it gets.
    const live = renderRun(
      runView({ status: "running", steps: longRun().steps })
    );
    expect(screen.queryByRole("button", { name: /tool calls/ })).toBeNull();
    expect(live.container.querySelector(".nex-spinner")).toBeNull();
    expect(
      live.container.querySelector(".nex-agent-run-status.is-live")
    ).not.toBeNull();
  });

  it("never folds a call that failed, was denied, or was cancelled", () => {
    // Each of these is persisted on a tool_call row with an `Error:`
    // observation and no companion approval row, so folding the run would
    // take the only record of the refusal out of sight.
    for (const status of ["failed", "denied", "cancelled"]) {
      const view = renderRun(
        longRun({
          steps: [
            ...mixedSteps(),
            stepView({
              id: 16,
              seq: 6,
              status,
              observation: "Error: tool call refused",
            }),
          ],
        })
      );
      expect(
        screen.queryByRole("button", { name: "Show run steps" }),
        `status ${status}`
      ).toBeNull();
      expect(
        view.container.querySelector(".nex-agent-timeline"),
        `status ${status}`
      ).not.toHaveAttribute("hidden");
      view.unmount();
    }

    // A rule denial parks the same status on the approval row itself.
    const ruled = renderRun(
      longRun({
        steps: [
          ...mixedSteps(),
          stepView({
            id: 16,
            seq: 6,
            kind: "approval",
            tool_name: "execute_command",
            status: "denied",
            observation: "denied by rule:r1",
          }),
        ],
      })
    );
    // Not foldable: the line is a disclosure that starts OPEN.
    expect(disclosure(ruled.container)).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(
      ruled.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");
    ruled.unmount();
  });

  it("folds a run whose only approval was granted, and protects an outstanding one", () => {
    // persistence.rs: a granted park persists `kind: "approval"` with
    // `status: "succeeded"` — settled, not awaiting an eye — so it must not
    // hold the whole run open. Without the status qualifier every run that
    // ever gated one tool would be permanently unfoldable.
    const granted = renderRun(
      longRun({
        steps: [
          ...mixedSteps(),
          stepView({
            id: 16,
            seq: 6,
            kind: "approval",
            tool_name: "execute_command",
            status: "succeeded",
            observation: "approved",
          }),
        ],
      })
    );
    expect(disclosure(granted.container)).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(
      granted.container.querySelector(".nex-agent-timeline")
    ).toHaveAttribute("hidden");
    granted.unmount();

    // No status at all is the outstanding shape (the live gate on a parked
    // run is `run.pending_approval`, which a finished run no longer has) —
    // that one still protects.
    const outstanding = renderRun(
      longRun({
        steps: [
          ...mixedSteps(),
          stepView({
            id: 16,
            seq: 6,
            kind: "approval",
            tool_name: "execute_command",
            status: null,
          }),
        ],
      })
    );
    expect(disclosure(outstanding.container)).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(
      outstanding.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");
  });

  it("keeps a budget-exhausted run expanded, Continue and all", () => {
    // Terminal in the database, unfinished in the §13.33 sense: the header
    // still offers Continue, so "where it ran out" is the question the user
    // is about to ask. Folding it would answer with a count.
    const exhausted = renderRun(longRun({ status: "budget_exhausted" }));
    expect(disclosure(exhausted.container)).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(
      exhausted.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");
    expect(
      screen.getByRole("button", { name: "Continue" })
    ).toBeInTheDocument();
    exhausted.unmount();

    // The same long, clean, terminal run without the budget stop does fold —
    // so the exclusion is the status and not the length.
    const completed = renderRun(longRun({ status: "completed" }));
    expect(disclosure(completed.container)).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(
      completed.container.querySelector(".nex-agent-timeline")
    ).toHaveAttribute("hidden");
  });

  it("makes the one line the disclosure and gives it the timeline it hides", () => {
    const en = renderRun(longRun());
    const timeline = en.container.querySelector(".nex-agent-timeline");
    // The line's accessible name IS the outcome — there is no separate
    // "Show run steps" control any more (D6).
    const line = screen.getByRole("button", { name: /Done in 7 steps/ });
    expect(line).toBe(disclosure(en.container));
    expect(timeline).toHaveAttribute("id", "nex-agent-timeline-7");
    expect(line).toHaveAttribute("aria-controls", "nex-agent-timeline-7");
    expect(line).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    // The name does not swap to "Hide…": the line always states the run.
    expect(line).toHaveTextContent("Done in 7 steps");
    expect(
      en.container.querySelector(".nex-agent-timeline")
    ).not.toHaveAttribute("hidden");

    const stored = window.localStorage.getItem(LOCALE_KEY);
    window.localStorage.setItem(LOCALE_KEY, "ru");
    try {
      // `longRun()` is always run 7, so the EN tree MUST come down first:
      // two live runs would put two `id="nex-agent-timeline-7"` in one DOM and
      // `aria-controls` would resolve to an ambiguous target — the exact defect
      // the uniqueness above is meant to rule out.
      en.unmount();
      const ru = renderRun(longRun());
      expect(
        screen.getByRole("button", { name: /Готово за 7 шагов/ })
      ).toHaveAttribute("aria-controls", "nex-agent-timeline-7");
      expect(
        ru.container.querySelectorAll("#nex-agent-timeline-7")
      ).toHaveLength(1);
      ru.unmount();
    } finally {
      if (stored === null) window.localStorage.removeItem(LOCALE_KEY);
      else window.localStorage.setItem(LOCALE_KEY, stored);
    }
  });

  it("states the run once in EN and RU, never a second summary block", () => {
    const stored = window.localStorage.getItem(LOCALE_KEY);
    window.localStorage.setItem(LOCALE_KEY, "ru");
    try {
      // RU: the line states the outcome and the step count, once.
      const ru = renderRun(longRun());
      const ruLine = screen.getByRole("button", { name: /Готово за 7 шагов/ });
      expect(ruLine).toHaveTextContent("Готово за 7 шагов");
      // No summary block while folded…
      expect(ru.container.querySelector(".nex-agent-run-summary")).toBeNull();
      // …and exactly one when expanded.
      fireEvent.click(ruLine);
      expect(
        ru.container.querySelectorAll(".nex-agent-run-summary")
      ).toHaveLength(1);
      expect(
        ru.container.querySelector(".nex-agent-run-summary")?.textContent
      ).toBe("1 файл изменён · 1 команда · 5 вызовов инструментов");
      ru.unmount();

      // 6 steps, 5 tool calls, 2 of them file writers.
      const many = renderRun(
        runView({
          status: "completed",
          steps: [
            stepView({ id: 21, seq: 1 }),
            stepView({ id: 22, seq: 2 }),
            stepView({
              id: 23,
              seq: 3,
              tool_name: "edit_file",
              arguments: '{"path":"src/a.ts"}',
            }),
            stepView({
              id: 24,
              seq: 4,
              tool_name: "write_file",
              arguments: '{"path":"src/b.ts"}',
            }),
            stepView({ id: 25, seq: 5, kind: "model_turn", tool_name: null }),
            stepView({ id: 26, seq: 6, tool_name: "execute_command" }),
          ],
        })
      );
      const manyLine = screen.getByRole("button", {
        name: /Готово за 6 шагов/,
      });
      expect(manyLine).toHaveTextContent("Готово за 6 шагов");
      fireEvent.click(manyLine);
      expect(
        many.container.querySelector(".nex-agent-run-summary")?.textContent
      ).toBe("2 файла изменено · 1 команда · 5 вызовов инструментов");
      many.unmount();

      window.localStorage.removeItem(LOCALE_KEY);
      renderRun(longRun());
      const enLine = screen.getByRole("button", { name: /Done in 7 steps/ });
      expect(enLine).toHaveTextContent("Done in 7 steps");
    } finally {
      if (stored === null) window.localStorage.removeItem(LOCALE_KEY);
      else window.localStorage.setItem(LOCALE_KEY, stored);
    }
  });

  it("repeated groups never share a React key or a DOM id", () => {
    // Two non-consecutive groups with the same tool + target:
    // read src/a.ts ×2 → write src/b.ts → read src/a.ts ×2.
    // Without a stable per-group id they would collapse to one id and one key.
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 41,
            seq: 1,
            tool_name: "read_file",
            arguments: '{"path":"src/a.ts"}',
          }),
          stepView({
            id: 42,
            seq: 2,
            tool_name: "read_file",
            arguments: '{"path":"src/a.ts"}',
          }),
          stepView({
            id: 43,
            seq: 3,
            tool_name: "write_file",
            arguments: '{"path":"src/b.ts"}',
          }),
          stepView({
            id: 44,
            seq: 4,
            tool_name: "read_file",
            arguments: '{"path":"src/a.ts"}',
          }),
          stepView({
            id: 45,
            seq: 5,
            tool_name: "read_file",
            arguments: '{"path":"src/a.ts"}',
          }),
        ],
      })
    );
    const groups = container.querySelectorAll(".nex-agent-step-group");
    expect(groups).toHaveLength(2);
    const ids = [...groups].map((g) => g.getAttribute("id"));
    expect(ids).toEqual(
      expect.arrayContaining([
        "nex-agent-timeline-7-g1",
        "nex-agent-timeline-7-g4",
      ])
    );
    expect(new Set(ids).size).toBe(2);
    // aria-controls always points at an element that exists, collapsed or not.
    container.querySelectorAll(".nex-agent-step-header-group").forEach((h) => {
      const controls = h.getAttribute("aria-controls");
      expect(controls).not.toBeNull();
      expect(document.getElementById(controls!)).not.toBeNull();
    });
  });

  it("shows a newly failed repeat in a still-collapsed group header", () => {
    const repeated = (seq: number, overrides: Partial<AgentStepView> = {}) =>
      stepView({
        id: seq,
        seq,
        arguments: '{"path":"src/repeated.ts"}',
        ...overrides,
      });
    const steps = [repeated(1), repeated(2)];
    const { rerenderRun } = renderRun(runView({ steps }));
    const initial = screen.getByRole("button", { name: /Show 2 tool calls/ });
    expect(initial).toHaveAttribute("aria-expanded", "false");
    expect(within(initial).getByText("ok")).toBeVisible();

    const observation = "read failed: file unavailable";
    rerenderRun(runView({
      steps: [...steps, repeated(3, { status: "failed", observation })],
    }));

    const failed = screen.getByRole("button", { name: /Show 3 tool calls.*failed/ });
    expect(failed).toBe(initial);
    expect(failed).toHaveAttribute("aria-expanded", "false");
    expect(within(failed).getByText("failed")).toBeVisible();
    expect(within(failed).queryByText("ok")).not.toBeInTheDocument();

    fireEvent.click(failed);
    const failedRow = screen.getByRole("button", { name: /^Read.*failed/ });
    expect(failedRow).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(observation)).not.toBeInTheDocument();
    fireEvent.click(failedRow);
    expect(screen.getByText(observation)).toBeVisible();
  });

  it("counts distinct files, not write steps", () => {
    // Writing the same file twice must read as one file changed, not two.
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 51,
            seq: 1,
            tool_name: "write_file",
            arguments: '{"path":"src/x.rs"}',
          }),
          stepView({
            id: 52,
            seq: 2,
            tool_name: "write_file",
            arguments: '{"path":"src/x.rs"}',
          }),
          stepView({
            id: 53,
            seq: 3,
            tool_name: "execute_command",
            arguments: '{"command":"ls"}',
          }),
        ],
      })
    );
    expect(container.querySelector(".nex-agent-run-summary")?.textContent).toBe(
      "1 file changed · 1 command · 3 tool calls"
    );
  });

  it("error block: what happened never reads as the next action", () => {
    const { container } = renderRun(
      runView({ status: "error", error: null, steps: mixedSteps() })
    );
    const lines = container.querySelectorAll(".nex-agent-failure-line");
    expect(lines).toHaveLength(3);
    // First line: "What happened" carries a real cause, not the retry sentence.
    expect(lines[0].textContent).toContain("What happened");
    expect(lines[0].textContent).not.toContain(
      "Send the message again to retry."
    );
    // Third line: the next action stays separate and unchanged.
    expect(lines[2].textContent).toContain("Next");
    expect(lines[2].textContent).toContain("Send the message again to retry.");
  });

  it("path target renders directory + file name, name stays visible (LTR)", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 81,
            seq: 1,
            tool_name: "write_file",
            arguments: '{"path":"src/lib/db.rs"}',
          }),
        ],
      })
    );
    const slot = container.querySelector(".nex-agent-step-target");
    expect(slot).not.toBeNull();
    // Full path is on hover (SYSTEM §8 "paths on hover").
    expect(slot!.getAttribute("title")).toBe("Full path");
    const dir = slot!.querySelector(".nex-agent-step-target-dir");
    const name = slot!.querySelector(".nex-agent-step-target-name");
    expect(dir).not.toBeNull();
    expect(name).not.toBeNull();
    // Directory prefix elides with its own ellipsis; the file name stays.
    expect(dir?.textContent).toBe("src/lib/");
    expect(name?.textContent).toBe("db.rs");
    // LTR order: directory part before the file name.
    expect(Array.from(slot!.children).map((c) => c.textContent)).toEqual([
      "src/lib/",
      "db.rs",
    ]);
  });

  it("path with no directory (bare file name) renders name only", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 82,
            seq: 1,
            tool_name: "write_file",
            arguments: '{"path":"db.rs"}',
          }),
        ],
      })
    );
    const slot = container.querySelector(".nex-agent-step-target")!;
    const dir = slot.querySelector(".nex-agent-step-target-dir");
    const name = slot.querySelector(".nex-agent-step-target-name");
    expect(dir?.textContent).toBe("");
    expect(name?.textContent).toBe("db.rs");
  });

  it("command target renders whole text as the name slot, no dir split", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 83,
            seq: 1,
            tool_name: "execute_command",
            arguments: '{"command":"npm --version"}',
          }),
        ],
      })
    );
    const slot = container.querySelector(".nex-agent-step-target")!;
    // A command is not a path: no directory/name split is forced onto it.
    expect(slot.querySelector(".nex-agent-step-target-dir")).toBeNull();
    const name = slot.querySelector(".nex-agent-step-target-name");
    expect(name).not.toBeNull();
    expect(name?.textContent).toBe("npm --version");
    expect(slot.getAttribute("title")).toBe("Full command");
  });
});

describe("run-scoped callbacks", () => {
  it("passes the run id to every control the run renders", () => {
    const onResolveApproval = vi.fn();
    const onPause = vi.fn();
    const { container } = renderRun(
      runView({
        steps: mixedSteps(),
        pending_approval: {
          call_id: "call-3",
          name: "execute_command",
          arguments: "{}",
          timeout_secs: 0,
          requested_at: 1000,
        },
      }),
      { onResolveApproval, onPause }
    );

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(onResolveApproval).toHaveBeenCalledWith(7, "call-3", false);
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(onPause).toHaveBeenCalledWith(7);
    expect(within(container).queryByText("run 7")).toBeNull();
    expect(container.querySelector(".nex-agent-step-seq")).toBeNull();
  });
});

describe("unloaded rehydrated runs (AC-102/ADD-08 lazy steps)", () => {
  it("counts the line from total_steps while unloaded, never '0 steps'", () => {
    // A completed 12-step run rehydrates WITHOUT its step list; the line
    // must read the persisted count, not the empty in-memory list.
    renderRun(
      runView({
        status: "completed",
        finished_at: 1012,
        steps_loaded: false,
        total_steps: 12,
        steps: [],
      })
    );
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent("Done in 12 steps");
    expect(line.textContent).not.toContain("0 steps");
  });

  it("a long unloaded run starts folded and asks for its steps only on expand", () => {
    // total_steps >= FOLD_MIN_STEPS: folded by default, so the lazy fetch
    // does NOT fire for every rehydrated run on mount — expanding is what
    // asks, exactly once per cycle.
    const onLoadRunSteps = vi.fn();
    renderRun(
      runView({
        status: "completed",
        finished_at: 1012,
        steps_loaded: false,
        total_steps: 12,
        steps: [],
      }),
      { onLoadRunSteps }
    );
    // The line is the disclosure even with no rows on screen yet: a static
    // span here would leave a folded run with no way to expand.
    const line = screen.getByRole("button", { name: /Done in 12 steps/ });
    expect(line).toHaveAttribute("aria-expanded", "false");
    expect(onLoadRunSteps).not.toHaveBeenCalled();

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(onLoadRunSteps).toHaveBeenCalledTimes(1);
    expect(onLoadRunSteps).toHaveBeenCalledWith(7);
  });

  it("a short unloaded run stays expanded and fetches on mount", () => {
    // total_steps < FOLD_MIN_STEPS: the data-following default is expanded,
    // so the persisted list is fetched right away — same as the pre-lazy
    // behavior for small runs.
    const onLoadRunSteps = vi.fn();
    renderRun(
      runView({
        status: "completed",
        finished_at: 1012,
        steps_loaded: false,
        total_steps: 3,
        steps: [],
      }),
      { onLoadRunSteps }
    );
    expect(screen.getByRole("status")).toHaveTextContent("Done in 3 steps");
    expect(onLoadRunSteps).toHaveBeenCalledTimes(1);
    expect(onLoadRunSteps).toHaveBeenCalledWith(7);
  });

  it("an unloaded running run counts from total_steps while frames stream in", () => {
    renderRun(
      runView({
        status: "running",
        finished_at: null,
        steps_loaded: false,
        total_steps: 4,
        steps: [],
      })
    );
    // Rehydrated mid-run (frames not yet arrived): the persisted count
    // keeps the live header at "Working…" rather than "Starting…".
    expect(screen.getByRole("status")).toHaveTextContent("Working…");
    expect(screen.getByRole("status").textContent).not.toContain("Starting…");
  });

  it("shows working status without inferring thinking from a recorded model turn", () => {
    const { rerenderRun } = renderRun(
      runView({
        status: "running",
        finished_at: null,
        steps: [
          stepView({
            id: 1,
            seq: 1,
            kind: "model_turn",
            tool_name: null,
            observation: "reasoning",
          }),
        ],
      })
    );
    expect(screen.getByRole("status")).toHaveTextContent("Working…");

    rerenderRun(
      runView({
        status: "running",
        finished_at: null,
        steps: [
          stepView({
            id: 1,
            seq: 1,
            kind: "model_turn",
            tool_name: null,
            observation: "reasoning",
          }),
          stepView({
            id: 2,
            seq: 2,
            kind: "tool_call",
            tool_name: "read_file",
          }),
        ],
      })
    );
    expect(screen.getByRole("status")).toHaveTextContent("Working…");
  });

  it("an unloaded cancelled run with recorded steps never claims 'nothing ran'", () => {
    renderRun(
      runView({
        status: "cancelled",
        finished_at: 1005,
        steps_loaded: false,
        total_steps: 5,
        steps: [],
      })
    );
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent("Cancelled · 5 steps");
    expect(line.textContent).not.toContain("nothing");
  });
});

describe("M04 approval scope and shell posture", () => {
  const metadata = {
    access_profile: "standard" as const,
    sandbox_posture: "PerCommandConsent" as const,
    checkpoints_available: false,
    allow_for_run: true,
    sensitive_write: false,
    shell: null,
  };
  it("offers exact file reuse in split menu (Always in this conversation) and passes the group scope", () => {
    const onResolveApproval = vi.fn();
    renderRun(
      runView({
        pending_approval: {
          call_id: "file",
          name: "write_file",
          arguments: '{"path":"one.txt"}',
          timeout_secs: 0,
          requested_at: 0,
          metadata,
        },
      }),
      { onResolveApproval }
    );
    expect(screen.getByText("Allow modifying file?")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Allow once" })
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "More allow options" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Always in this conversation" })
    );
    expect(onResolveApproval).toHaveBeenCalledWith(7, "file", true, "group");
  });
  it("never offers shell reuse and shows category, packages, uncertainty and real fallback", () => {
    const shell = {
      category: "DependencyInstall" as const,
      packages: ["exact-package@1"],
      packages_exact: true,
      uncertain: true,
      sandbox_posture: "PerCommandConsent" as const,
    };
    renderRun(
      runView({
        pending_approval: {
          call_id: "shell",
          name: "execute_command",
          arguments: '{"command":"npm install exact-package@1"}',
          timeout_secs: 0,
          requested_at: 0,
          metadata: { ...metadata, shell },
        },
      })
    );
    expect(
      screen.queryByRole("button", { name: "More allow options" })
    ).not.toBeInTheDocument();
    expect(screen.getByText("Allow command execution?")).toBeInTheDocument();
    expect(screen.getByText("Dependency installation")).toBeInTheDocument();
    expect(screen.getByText("exact-package@1")).toBeInTheDocument();
    expect(
      screen.getByText(/native isolation is unverified/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Some shell syntax could not be classified/)
    ).toBeInTheDocument();
  });
  it("reports verified OS isolation when sandbox_posture is Verified", () => {
    const shell = {
      category: "DependencyInstall" as const,
      packages: ["exact-package@1"],
      packages_exact: true,
      uncertain: false,
      sandbox_posture: "Verified" as const,
    };
    renderRun(
      runView({
        pending_approval: {
          call_id: "shell-verified",
          name: "execute_command",
          arguments: '{"command":"npm install exact-package@1"}',
          timeout_secs: 0,
          requested_at: 0,
          metadata: {
            ...metadata,
            sandbox_posture: "Verified" as const,
            shell,
          },
        },
      })
    );
    expect(screen.getByText("Isolation verified")).toBeInTheDocument();
    expect(
      screen.queryByText(/native isolation is unverified/)
    ).not.toBeInTheDocument();
  });
});

function checkpointRow(
  overrides: Partial<FileCheckpoint> = {}
): FileCheckpoint {
  return {
    id: 101,
    conversation_id: 1,
    run_id: 7,
    step_id: 12,
    turn_index: 0,
    workspace_root: "/ws",
    relative_path: "src/app.ts",
    tool_name: "write_file",
    pre_existed: true,
    pre_blob_sha256: "a".repeat(64),
    pre_size_bytes: 10,
    post_blob_sha256: "b".repeat(64),
    post_size_bytes: 18,
    reverted_at: null,
    created_at: 1005,
    ...overrides,
  };
}

describe("AgentRunSteps checkpoints & 1-click revert", () => {
  it("lazy-loads checkpoints only when expanded with mutating steps and renders per-turn undo controls", () => {
    const onLoadCheckpoints = vi.fn();
    // A folded completed run with mutating steps does NOT fetch checkpoints until expanded.
    const foldedWriteRun = runView({
      status: "completed",
      steps: [
        stepView({ id: 1, seq: 1, tool_name: "write_file" }),
        stepView({ id: 2, seq: 2, tool_name: "edit_file" }),
        stepView({ id: 3, seq: 3, tool_name: "read_file" }),
        stepView({ id: 4, seq: 4, tool_name: "search_files" }),
        stepView({ id: 5, seq: 5, tool_name: "list_directory" }),
        stepView({ id: 6, seq: 6, tool_name: "read_file" }),
      ],
      checkpoints_loaded: false,
    });
    const { container, rerenderRun } = renderRun(foldedWriteRun, {
      onLoadCheckpoints,
    });
    expect(onLoadCheckpoints).not.toHaveBeenCalled();

    // Expanding triggers lazy checkpoint fetch.
    fireEvent.click(disclosure(container)!);
    expect(onLoadCheckpoints).toHaveBeenCalledWith(7);

    // Non-mutating expanded run never triggers checkpoint fetch.
    onLoadCheckpoints.mockClear();
    const readOnlyRun = runView({
      run_id: 8,
      status: "completed",
      steps: [stepView({ id: 9, seq: 1, tool_name: "read_file" })],
      checkpoints_loaded: false,
    });
    rerenderRun(readOnlyRun, { onLoadCheckpoints });
    expect(onLoadCheckpoints).not.toHaveBeenCalled();

    const writeRun = runView({
      status: "completed",
      steps: [stepView({ id: 2, seq: 1, tool_name: "write_file" })],
      checkpoints: [
        checkpointRow({ id: 10, turn_index: 0, relative_path: "src/app.ts", pre_existed: true }),
        checkpointRow({ id: 11, turn_index: 1, relative_path: "src/new.ts", pre_existed: false }),
        checkpointRow({
          id: 12,
          turn_index: 1,
          relative_path: "src/done.ts",
          pre_existed: true,
          reverted_at: 1234,
        }),
      ],
      checkpoints_loaded: true,
    });
    rerenderRun(writeRun, { onLoadCheckpoints });
    expect(screen.getByText("Checkpoints (3)")).toBeInTheDocument();
    expect(screen.getByText("Turn 1")).toBeInTheDocument();
    expect(screen.getByText("Turn 2")).toBeInTheDocument();
    expect(screen.getByText("src/app.ts")).toBeInTheDocument();
    expect(screen.getByText("src/new.ts")).toBeInTheDocument();
    expect(screen.getAllByText("Modified")).toHaveLength(2);
    expect(screen.getByText("Created")).toBeInTheDocument();
    expect(screen.getByText("Reverted")).toBeInTheDocument();
  });

  it("invokes file revert and turn revert, and handles conflict -> force revert flow", async () => {
    const onRevertCheckpoint = vi
      .fn<(runId: number, checkpointId: number, force?: boolean) => Promise<RevertOutcome>>()
      .mockResolvedValueOnce({
        status: "conflict",
        message: "Target file was modified externally",
      })
      .mockResolvedValueOnce({ status: "reverted" });
    const onRevertTurn = vi
      .fn<(runId: number, turnIndex: number, force?: boolean) => Promise<RevertOutcome>>()
      .mockResolvedValue({ status: "reverted" });

    renderRun(
      runView({
        status: "completed",
        steps: [stepView({ id: 2, seq: 1, tool_name: "edit_file" })],
        checkpoints: [
          checkpointRow({ id: 21, turn_index: 0, relative_path: "src/main.ts" }),
          checkpointRow({ id: 22, turn_index: 1, relative_path: "src/util.ts" }),
        ],
        checkpoints_loaded: true,
      }),
      { onRevertCheckpoint, onRevertTurn }
    );

    const fileRevertButtons = screen.getAllByRole("button", { name: "Revert" });
    fireEvent.click(fileRevertButtons[0]!);
    await waitFor(() =>
      expect(
        screen.getByRole("alertdialog", { name: "Target modified outside this run" })
      ).toBeInTheDocument()
    );
    expect(onRevertCheckpoint).toHaveBeenCalledWith(7, 21, false);

    fireEvent.click(screen.getByRole("button", { name: "Force revert" }));
    await waitFor(() =>
      expect(onRevertCheckpoint).toHaveBeenCalledWith(7, 21, true)
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("alertdialog", { name: "Target modified outside this run" })
      ).not.toBeInTheDocument()
    );

    const turnButtons = screen.getAllByRole("button", { name: "Revert turn" });
    fireEvent.click(turnButtons[1]!);
    await waitFor(() =>
      expect(onRevertTurn).toHaveBeenCalledWith(7, 1, false)
    );
  });
});

describe("AgentRunSteps — Stage 5 PR 5B: Thinking, Plan/Result cards, Diffs & Empty states", () => {
  it("renders real provider-native Thinking collapsible and honest absence when unavailable", () => {
    const { rerenderRun } = renderRun(
      runView({
        status: "running",
        streaming_thinking: "Checking repository layout",
        thinking: "Checking repository layout",
      })
    );

    const streamingToggle = screen.getByRole("button", { name: "Thinking…" });
    expect(streamingToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Checking repository layout")).toBeVisible();

    // Once completed with retained thinking, folds by default and stays expandable.
    rerenderRun(
      runView({
        status: "completed",
        finished_at: 1005,
        streaming_thinking: undefined,
        thinking: "Checking repository layout",
      })
    );
    const doneToggle = screen.getByRole("button", { name: "Thinking" });
    expect(doneToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(doneToggle);
    expect(doneToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Checking repository layout")).toBeVisible();

    // When unavailable and model doesn't support thinking, does not clutter the timeline with an empty thinking box.
    rerenderRun(
      runView({
        status: "completed",
        finished_at: 1005,
        steps: [stepView({ id: 90, seq: 1, tool_name: "read_file" })],
        thinking: null,
        streaming_thinking: undefined,
      }),
      { supportsThinking: false }
    );
    expect(
      screen.getByRole("button", { name: /Done in 1 step/ })
    ).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.queryByText("Selected model does not report provider-native thinking.")
    ).not.toBeInTheDocument();
  });

  it("PR1: eliminates Thought/FinalAnswer duplication, removes Nothing ran clutter, avoids raw JSON dumps, and enforces Plan state coherence", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        finished_at: 1005,
        thinking: "Checking user greeting.",
        final_content: "Hi! How can I help you today?",
        is_plan: true,
        plan_content: "1. Choose Python + pygame or HTML/JS",
        plan_decision_status: "accepted",
        plan_implemented_run_id: null,
        steps: [
          stepView({
            id: 1,
            seq: 1,
            kind: "model_turn",
            tool_name: null,
            arguments: null,
            observation: "Hi! How can I help you today?",
          }),
          stepView({
            id: 2,
            seq: 2,
            kind: "tool_call",
            tool_name: "list_directory",
            arguments: '{"path":"Nexora","recursive":true}',
            observation: "dir: Nexora\\.git",
          }),
        ],
      })
    );
    expect(screen.queryByText("Nothing ran")).not.toBeInTheDocument();
    expect(screen.queryByText("#1")).not.toBeInTheDocument();
    expect(screen.queryByText('{"path":"Nexora","recursive":true}')).not.toBeInTheDocument();
    const listRow = screen.getByRole("button", { name: /Listed/ });
    fireEvent.click(listRow);
    expect(screen.getByText("recursive")).toBeInTheDocument();
    expect(screen.getByText("true")).toBeInTheDocument();
    const planCard = container.querySelector('[data-card-kind="plan"]');
    expect(planCard).toBeInTheDocument();
    expect(within(planCard as HTMLElement).queryByText("Accepted")).not.toBeInTheDocument();
  });

  it("renders visually distinct Plan and Final Result cards", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        finished_at: 1005,
        plan_content: "1. Inspect `Composer.tsx`\n2. Add Plan toggle",
        final_content: "Added the **Plan** toggle.",
      })
    );

    const planCard = container.querySelector('[data-card-kind="plan"]');
    const resultCard = container.querySelector('[data-card-kind="result"]');
    expect(planCard).not.toBeNull();
    expect(resultCard).not.toBeNull();
    expect(planCard).toHaveClass("nex-agent-card-plan");
    expect(resultCard).toHaveClass("nex-agent-card-result");
    expect(within(planCard as HTMLElement).getByText("Plan")).toBeInTheDocument();
    expect(
      within(resultCard as HTMLElement).getByText("Final result")
    ).toBeInTheDocument();
  });

  it("expands per-file checkpoint diffs and supports 1-click Revert inside both step diff and checkpoints", async () => {
    const onRevertCheckpoint = vi
      .fn<
        (runId: number, checkpointId: number, force?: boolean) => Promise<RevertOutcome>
      >()
      .mockResolvedValue({ status: "reverted" });

    const unifiedDiff = [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      "-const old = 1;",
      "+const next = 2;",
    ].join("\n");

    renderRun(
      runView({
        status: "completed",
        finished_at: 1005,
        steps: [
          stepView({
            id: 501,
            step_id: 501,
            seq: 1,
            tool_name: "edit_file",
            arguments: '{"path":"src/app.ts"}',
            observation: unifiedDiff,
          }),
        ],
        checkpoints: [
          checkpointRow({
            id: 77,
            step_id: 501,
            turn_index: 0,
            relative_path: "src/app.ts",
            tool_name: "edit_file",
            pre_existed: true,
          }),
        ],
        checkpoints_loaded: true,
      }),
      { onRevertCheckpoint }
    );

    // Expand checkpoint diff directly from the checkpoints list.
    const showDiffBtn = screen.getByRole("button", { name: "Show diff" });
    expect(showDiffBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(showDiffBtn);
    expect(showDiffBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("const next = 2;")).toBeInTheDocument();

    // Expand the edit_file step and verify 1-click Revert is available right beside its diff too.
    fireEvent.click(screen.getByRole("button", { name: /Edited.*src\/app\.ts/ }));
    const revertButtons = screen.getAllByRole("button", { name: "Revert" });
    expect(revertButtons.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(revertButtons[0]!);
    await waitFor(() =>
      expect(onRevertCheckpoint).toHaveBeenCalledWith(7, 77, false)
    );
  });

  it("renders honest empty and no-change states when a run or checkpoints recorded no changes", () => {
    const { rerenderRun } = renderRun(
      runView({
        status: "completed",
        finished_at: 1002,
        steps: [],
        steps_loaded: true,
      })
    );
    expect(
      screen.getByText("No steps or file changes were recorded for this run.")
    ).toBeInTheDocument();

    rerenderRun(
      runView({
        status: "completed",
        finished_at: 1004,
        steps: [stepView({ id: 601, seq: 1, tool_name: "write_file" })],
        checkpoints: [],
        checkpoints_loaded: true,
      })
    );
    expect(
      screen.getByRole("button", { name: /Done in 1 step/ })
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("No file changes recorded.")).toBeInTheDocument();
  });

  it("renders Plan card decision status badge without duplicating Final Result card", () => {
    localStorage.setItem(LOCALE_KEY, "en");
    const { container } = renderRun(
      runView({
        is_plan: true,
        status: "completed",
        plan_content: "1. Audit\n2. Refactor",
        final_content: "1. Audit\n2. Refactor",
        plan_decision_status: "accepted",
      })
    );
    const planCard = container.querySelector('[data-card-kind="plan"]');
    expect(planCard).not.toBeNull();
    expect(
      within(planCard as HTMLElement).getByText("Accepted")
    ).toBeInTheDocument();
    expect(container.querySelector('[data-card-kind="result"]')).toBeNull();
  });

  it("renders active streaming execute_command output with Streaming, Truncated and Killed badges", () => {
    localStorage.setItem(LOCALE_KEY, "en");
    renderRun(
      runView({
        status: "running",
        steps: [
          stepView({
            tool_name: "execute_command",
            arguments: '{"command":"cargo test"}',
          }),
        ],
        steps_loaded: true,
        streaming_commands: [
          {
            call_id: "c1",
            command: "cargo test",
            stdout: "running 12 tests [REDACTED]\n",
            stderr: "warning: unused\n",
            truncated: true,
            killed: false,
            started_at: 1001,
          },
        ],
      })
    );
    expect(screen.getAllByText("cargo test").length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByText((text) => text.includes("running 12 tests [REDACTED]"))
    ).toBeInTheDocument();
    expect(screen.getByText("Streaming")).toBeInTheDocument();
    expect(screen.getByText("Truncated")).toBeInTheDocument();

    cleanup();
    renderRun(
      runView({
        run_id: 8,
        status: "cancelled",
        finished_at: 1005,
        steps: [
          stepView({
            id: 901,
            seq: 1,
            kind: "tool_call",
            tool_name: "execute_command",
            arguments: JSON.stringify({ command: "sleep 60" }),
            observation: "command timed out after 30 seconds",
            status: "cancelled",
            command_killed: true,
          }),
        ],
        steps_loaded: true,
      })
    );
    fireEvent.click(screen.getByRole("button", { name: /Ran.*sleep 60/ }));
    expect(screen.getByText("Killed")).toBeInTheDocument();
  });

  it("renders compact clickable subagent rows (#25) with Stop and optional inspector hook", () => {
    localStorage.setItem(LOCALE_KEY, "en");
    const onKillSubagent = vi.fn();
    const onInspectSubagent = vi.fn();

    const subagentList = [
      {
        subagent_id: "sub-1",
        title: "Audit auth module",
        status: "running",
        model: "gemini-3.6-flash",
        effort: "high",
        access: "read_only",
        worktree_isolated: false,
        steps_taken: 2,
        max_turns: 12,
        started_at: 1001,
        finished_at: null,
        result_summary: null,
        error: null,
        patch_applied: false,
        patch_conflict: false,
        steps: [
          {
            seq: 1,
            kind: "tool_call",
            tool_name: "read_file",
            target: "src/auth.rs",
            status: "succeeded",
            observation: "Read 42 lines",
          },
        ],
      },
      {
        subagent_id: "sub-2",
        title: "Refactor parser",
        status: "completed",
        model: "gpt-5.6-terra",
        effort: null,
        access: "workspace_write",
        worktree_isolated: true,
        steps_taken: 4,
        max_turns: 12,
        started_at: 1001,
        finished_at: 1008,
        result_summary: "Updated parser cleanly.",
        error: null,
        patch_applied: true,
        patch_conflict: false,
        steps: [],
      },
    ];

    const { rerenderRun } = renderRun(
      runView({
        run_id: 7,
        status: "running",
        steps: [],
        steps_loaded: true,
        subagents: subagentList,
      }),
      { onKillSubagent }
    );

    expect(screen.getByText("Subagents")).toBeInTheDocument();
    expect(screen.getByText("Audit auth module")).toBeInTheDocument();
    expect(screen.getByText("Refactor parser")).toBeInTheDocument();
    expect(screen.getByText("2 steps")).toBeInTheDocument();
    expect(screen.getByText("4 steps")).toBeInTheDocument();
    // Bloated multi-pill clutter is gone from the compact thread row.
    expect(screen.queryByText("gemini-3.6-flash · high")).toBeNull();
    expect(screen.queryByText("Worktree")).toBeNull();

    // Stop button appears only for running subagent and does not cancel parent run.
    const stopBtn = screen.getByRole("button", {
      name: "Stop subagent Audit auth module",
    });
    fireEvent.click(stopBtn);
    expect(onKillSubagent).toHaveBeenCalledWith(7, "sub-1");

    // Without onInspectSubagent, clicking expands inline fallback cleanly.
    const sub1Toggle = screen.getByRole("button", {
      name: /^Audit auth module/,
    });
    expect(sub1Toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(sub1Toggle);
    expect(sub1Toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("src/auth.rs")).toBeInTheDocument();
    expect(screen.getByText("Read 42 lines")).toBeInTheDocument();

    // A resumed child that cancelled keeps its earlier completed result,
    // and the inline split fallback must not pass it off as the new result.
    rerenderRun(
      runView({
        run_id: 7,
        status: "running",
        subagents: [
          subagentList[0]!,
          {
            ...subagentList[1]!,
            status: "cancelled",
            turn_generation: 2,
            result_summary_generation: 1,
          },
        ],
      }),
      { onKillSubagent }
    );
    fireEvent.click(screen.getByRole("button", { name: /^Refactor parser/ }));
    expect(screen.getByText("Last completed result")).toBeInTheDocument();
    expect(screen.getByText("Updated parser cleanly.")).toBeInTheDocument();

    // With onInspectSubagent wired (UI-PR 5 Right Overview Panel), clicking routes to inspector.
    rerenderRun(
      runView({
        run_id: 7,
        status: "running",
        steps: [],
        steps_loaded: true,
        subagents: subagentList,
      }),
      { onKillSubagent, onInspectSubagent }
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Inspect subagent Refactor parser" })
    );
    expect(onInspectSubagent).toHaveBeenCalledWith(7, "sub-2");
    expect(screen.queryByText("Read 42 lines")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop subagent/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Inspect subagent Refactor parser" }).closest("article"))
      .toHaveClass("is-compact");
  });

  it("renders ask_user_question as clean Q&A without raw JSON or allow_free_text", () => {
    const { container } = renderRun(
      runView({
        status: "completed",
        steps: [
          stepView({
            id: 91,
            seq: 1,
            tool_name: "ask_user_question",
            arguments: JSON.stringify({
              question: "Which database engine?",
              options: ["SQLite", "Postgres"],
              allow_free_text: true,
              multi_select: false,
            }),
            observation: JSON.stringify({
              selected_options: ["SQLite"],
              free_text: "Use WAL mode",
            }),
          }),
        ],
      })
    );

    const stepBtn = screen.getByRole("button", { name: /Asked user/ });
    expect(stepBtn).toHaveTextContent("Which database engine?");
    fireEvent.click(stepBtn);

    const body = container.querySelector(".nex-agent-step-body")!;
    expect(body).toHaveTextContent("Which database engine?");
    expect(body).toHaveTextContent("SQLite");
    expect(body).toHaveTextContent("Use WAL mode");
    expect(body.textContent).not.toContain("allow_free_text");
    expect(body.textContent).not.toContain("selected_options");
  });

  it.each([
    ["web_fetch", "Fetched web page", { url: "https://example.org/page" }],
    ["web_search", "Searched web", { query: "example" }],
    ["read_file", "Read", { path: "large.txt" }],
  ])("starts %s closed and puts expanded output in a keyboard-scrollable region", (tool, verb, args) => {
    const observation = "first line\n".repeat(220) + "last line";
    renderRun(runView({
      steps: [stepView({ tool_name: tool, arguments: JSON.stringify(args), observation })],
    }));
    const step = screen.getByRole("button", { name: new RegExp(verb) });
    expect(step).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Tool output" })).not.toBeInTheDocument();

    fireEvent.click(step);
    const output = screen.getByRole("region", { name: "Tool output" });
    expect(output).toHaveClass("nex-agent-step-observation");
    expect(output).toHaveAttribute("tabindex", "0");
    expect(output.textContent).toBe(observation);
    expect(screen.queryByRole("definition")).not.toBeInTheDocument();
  });

  it("keeps an unknown tool's URL in its expanded arguments", () => {
    const url = "https://example.org/resource";
    renderRun(runView({
      steps: [stepView({
        tool_name: "mcp_lookup_resource",
        arguments: JSON.stringify({ url }),
      })],
    }));

    const step = screen.getByRole("button", { name: /mcp_lookup_resource/ });
    expect(step).not.toHaveTextContent(url);
    fireEvent.click(step);
    expect(screen.getByText("url")).toBeInTheDocument();
    expect(screen.getByText(url)).toBeInTheDocument();
  });

  it("closes the old command when a newer row arrives and never reopens a manually closed command", () => {
    const command = stepView({ tool_name: "execute_command", arguments: '{"command":"echo hello"}' });
    const next = stepView({ id: 2, seq: 2, tool_name: "read_file" });
    const { rerenderRun } = renderRun(runView({ steps: [command] }));
    const button = () => screen.getByRole("button", { name: /Ran.*echo hello/ });
    expect(button()).toHaveAttribute("aria-expanded", "true");

    rerenderRun(runView({ steps: [command, next] }));
    expect(button()).toHaveAttribute("aria-expanded", "false");
    rerenderRun(runView({ steps: [command] }));
    expect(button()).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(button());
    expect(button()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(button());
    rerenderRun(runView({ steps: [command, next] }));
    rerenderRun(runView({ steps: [command] }));
    expect(button()).toHaveAttribute("aria-expanded", "false");
  });

  it.each([
    ["wait_subagent", "Waited for subagent"],
    ["list_subagents", "Listed subagents"],
    ["send_subagent_message", "Messaged subagent"],
    ["kill_subagent", "Stopped subagent"],
  ])("names %s and hides raw snapshot/opaque arguments until requested", (tool, verb) => {
    const observation = '{"subagents":[{"id":"sub-1","title":"Check tests"}]}';
    renderRun(runView({
      steps: [stepView({
        tool_name: tool,
        arguments: '{"subagent_id":"sub-1","timeout_secs":60}',
        observation,
      })],
    }));
    const step = screen.getByRole("button", { name: new RegExp(verb) });
    expect(step).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(step);
    expect(screen.queryByText(observation)).not.toBeInTheDocument();
    expect(screen.queryByText("subagent_id")).not.toBeInTheDocument();
    expect(screen.queryByText("timeout_secs")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Show raw output" }));
    expect(screen.getByRole("region", { name: "Tool output" })).toHaveTextContent(observation);
  });

  it.each([
    {
      label: "cold-history list",
      locale: "en",
      status: "completed",
      tool: "list_subagents",
      verb: /Listed subagents/,
      observation: '{"subagents":[{"id":"sub-1","title":"Check tests"}]}',
      note: "Subagent tool output",
      toggle: "Show raw output",
      output: "Tool output",
      section: "Subagents",
    },
    {
      label: "empty live wait",
      locale: "ru",
      status: "running",
      tool: "wait_subagent",
      verb: /Дождался субагента/,
      observation: '{"subagents":[]}',
      note: "Вывод по субагентам",
      toggle: "Показать сырой вывод",
      output: "Вывод инструмента",
      section: "Субагенты",
    },
  ] as const)("labels a $label without promising absent cards", ({
    locale, status, tool, verb, observation, note, toggle, output, section,
  }) => {
    localStorage.setItem(LOCALE_KEY, locale);
    renderRun(runView({
      status,
      steps: [stepView({ tool_name: tool, observation })],
      subagents: status === "running" ? [] : undefined,
    }));

    const step = screen.getByRole("button", { name: verb });
    expect(step).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(step);
    expect(screen.getByText(note)).toBeVisible();
    expect(screen.queryByRole("region", { name: section })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: output })).not.toBeInTheDocument();

    const rawToggle = screen.getByRole("button", { name: toggle });
    expect(rawToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(rawToggle);
    expect(screen.getByRole("region", { name: output })).toHaveTextContent(observation);
  });

  it.each([
    { active_count: 1, max_concurrency: 4 },
    { max_concurrency: 4, active_count: 1 },
  ])("keeps a capped list_subagents result opt-in with counters %j", (counters) => {
    const json = JSON.stringify({
      ...counters,
      subagents: Array.from({ length: 20 }, (_, index) => ({
        subagent_id: `sub-${index + 1}`,
        status: index === 0 ? "running" : "completed",
        title: `Check tests ${index + 1}`,
        result_summary: index === 0 ? null : "x".repeat(1_800),
        steps: [],
      })),
    });
    // Backend caps persisted text at 32,768 chars and previews at 2,000.
    const full = `${json.slice(0, 32_768)}\n[truncated ${json.length - 32_768} of ${json.length} chars]`;
    const preview = `${full.slice(0, 2_000)}\n[truncated ${full.length - 2_000} of ${full.length} bytes]`;
    const runWithStep = (overrides: Partial<AgentStepView> = {}) =>
      runView({
        status: "completed",
        steps: [stepView({
          tool_name: "list_subagents",
          observation: preview,
          observation_len: full.length,
          observation_truncated: true,
          ...overrides,
        })],
      });
    const onExpandStep = vi.fn();
    const { rerenderRun } = renderRun(runWithStep(), { onExpandStep });
    fireEvent.click(screen.getByRole("button", { name: /Listed subagents/ }));
    const rawButton = () => screen.getByRole("button", { name: "Show raw output" });
    const output = () => screen.queryByRole("region", { name: "Tool output" });
    expect(rawButton()).toHaveAttribute("aria-expanded", "false");
    expect(output()).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Show full output/ }));
    expect(onExpandStep).toHaveBeenCalledWith(7, 1);
    rerenderRun(runWithStep({ observation_loading: true }));
    expect(screen.getByRole("button", { name: "Loading full output…" })).toHaveAttribute("aria-disabled", "true");
    expect(output()).not.toBeInTheDocument();
    rerenderRun(runWithStep({ observation_error: "load failed" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load the full output.");
    expect(rawButton()).toHaveAttribute("aria-expanded", "false");
    expect(output()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onExpandStep).toHaveBeenCalledTimes(2);

    rerenderRun(runWithStep({ observation_full: full }));
    expect(rawButton()).toHaveAttribute("aria-expanded", "false");
    expect(output()).not.toBeInTheDocument();
    fireEvent.click(rawButton());
    expect(output()?.textContent).toBe(full);
  });

  it("still shows a human-readable subagent error without a raw toggle", () => {
    const observation = "Error: unknown subagent 'sub-1'";
    renderRun(runView({
      steps: [stepView({ tool_name: "wait_subagent", observation })],
    }));
    fireEvent.click(screen.getByRole("button", { name: /Waited for subagent/ }));
    expect(screen.getByText(observation)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show raw output" })).not.toBeInTheDocument();
  });

  it("keeps spawn_subagent collapsed during live runs and hides raw subagents JSON by default even when expanded", () => {
    const rawObservation = JSON.stringify({
      subagents: [{ id: "sub-1", title: "Audit auth module", status: "running" }],
    });
    const { container } = renderRun(
      runView({
        status: "running",
        steps: [
          stepView({
            id: 92,
            seq: 1,
            tool_name: "spawn_subagent",
            arguments: JSON.stringify({
              title: "Audit auth module",
              task: "Inspect auth",
            }),
            observation: rawObservation,
            status: "succeeded",
          }),
        ],
      })
    );

    // Even as the last step of an active run, spawn_subagent does not auto-open.
    const stepBtn = screen.getByRole("button", { name: /Spawned subagent.*Audit auth module/ });
    expect(stepBtn).toHaveAttribute("aria-expanded", "false");
    expect(container.textContent).not.toContain('"subagents":[');

    // Expanding shows the clean note + Show raw output toggle, keeping raw JSON hidden by default.
    fireEvent.click(stepBtn);
    expect(stepBtn).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Subagent tool output")).toBeVisible();
    expect(container.textContent).not.toContain('"subagents":[');

    // Explicitly clicking Show raw output reveals the raw JSON on demand.
    const rawToggle = screen.getByRole("button", { name: "Show raw output" });
    fireEvent.click(rawToggle);
    expect(container.textContent).toContain('"subagents":[');
    expect(
      screen.getByRole("button", { name: "Hide raw output" })
    ).toBeInTheDocument();
  });
});

describe("recorded activity hierarchy", () => {
  const read = (seq: number) =>
    stepView({ seq, id: seq, arguments: '{"path":"src/work.ts"}' });

  it("grouping_preserves_approval_failure_and_interruption", () => {
    const failed = {
      ...read(3),
      status: "failed",
      observation: "File unavailable",
    };
    const run = runView({ steps: [read(1), read(2), failed] });
    const ui = renderRun(run);
    fireEvent.click(disclosure(ui.container)!);
    const failure = screen.getByRole("button", { name: /Read.*failed/ });
    fireEvent.click(failure);
    expect(screen.getByText("File unavailable")).toBeVisible();
    const park = {
      name: "write_file",
      arguments: "{}",
      call_id: "approval",
      timeout_secs: 0,
      requested_at: 1000,
    };
    ui.rerenderRun({ ...run, pending_approval: park });
    expect(screen.getByRole("button", { name: /Deny/i })).toBeEnabled();
    ui.rerenderRun({ ...run, status: "interrupted", interrupted: true });
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("highlight_only_for_active_nonparked_run", () => {
    const run = runView({ steps: [read(1)] });
    const ui = renderRun(run);
    expect(
      ui.container.querySelector(".nex-agent-run-status.is-live")
    ).toBeVisible();
    ui.rerenderRun({
      ...run,
      pending_question: {
        question_id: 1, run_id: run.run_id, conversation_id: 1,
        call_id: "user-question", question: "Which option?", options: ["A", "B"],
        multi_select: false, allow_free_text: false, created_at: 1000,
      },
    });
    expect(ui.container.querySelector(".nex-agent-run-status.is-live")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/question/i);
    ui.rerenderRun({ ...run, status: "paused" });
    expect(ui.container.querySelector(".nex-agent-run-status.is-live")).toBeNull();
    ui.rerenderRun({ ...run, interrupted: true });
    expect(
      ui.container.querySelector(".nex-agent-run-status.is-live")
    ).toBeNull();
    expect(disclosure(ui.container)).toHaveTextContent("Interrupted");
  });

  it("keeps a selected single disclosure intact as neighboring repeats arrive", () => {
    const ui = renderRun(runView({ steps: [read(1)] }));
    const row = screen.getByRole("button", { name: /Read.*work.ts/ });
    act(() => row.focus());
    fireEvent.click(row);
    ui.rerenderRun(runView({ steps: [read(1), read(2), read(3)] }));
    expect(screen.getByRole("button", { name: /^Read.*work.ts/ })).toBe(row);
    expect(row).toHaveFocus();
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("button", { name: /Show 2 tool calls/ })
    ).toBeVisible();
  });

  it("does not fold reads across a filtered model event", () => {
    renderRun(
      runView({
        final_content: "Synthetic result",
        steps: [
          read(1),
          stepView({
            seq: 2,
            kind: "model_turn",
            tool_name: null,
            observation: "Synthetic result",
          }),
          read(3),
        ],
      })
    );
    expect(
      screen.getAllByRole("button", { name: /^Read.*work.ts/ })
    ).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: /Show 2 tool calls/ })
    ).toBeNull();
  });

  it("leaves manually reopened command output open across later steps", () => {
    const command = stepView({
      tool_name: "execute_command",
      arguments: '{"command":"echo fixture"}',
    });
    const ui = renderRun(runView({ steps: [command] }));
    const row = screen.getByRole("button", { name: /Ran.*echo fixture/ });
    fireEvent.click(row);
    fireEvent.click(row);
    ui.rerenderRun(runView({ steps: [command, read(2)] }));
    expect(row).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps the recorded thinking and identical model event inside one fold, not twice", () => {
    const ui = renderRun(
      runView({
        thinking: "Fixture summary",
        steps: [
          stepView({
            seq: 1,
            kind: "model_turn",
            tool_name: null,
            observation: "Fixture summary",
          }),
        ],
      })
    );
    const line = disclosure(ui.container)!;
    expect(screen.queryByRole("button", { name: /Thought/ })).toBeNull();
    fireEvent.click(line);
    expect(screen.queryByRole("button", { name: "Thinking" })).toBeNull();
    fireEvent.click(line);
    expect(screen.getByRole("button", { name: "Thinking" })).toBeVisible();
  });

  it("leads completed activity with measured time only, outside the final reply", () => {
    const run = runView({
      status: "completed",
      steps: [read(1)],
      finished_at: 1063,
      final_content: "Fixture result",
    });
    const ui = renderRun(run);
    const line = disclosure(ui.container)!;
    expect(line.textContent).toMatch(/^Worked for 1m 3s/);
    fireEvent.click(line);
    expect(screen.getByText("Fixture result")).toBeVisible();
    for (const end of [null, NaN, Infinity, 999]) {
      ui.rerenderRun({ ...run, finished_at: end });
      expect(line.textContent).not.toMatch(/Worked for|NaN|Infinity/);
    }
  });
});

describe("folded activity recovery", () => {
  it("keeps the focused Retry control and the output through loading, rejection and success", () => {
    const step = stepView({
      observation_error: "failed fetch",
      observation_truncated: true,
    });
    const onExpandStep = vi.fn();
    const onCollapseStep = vi.fn();
    const ui = renderRun(runView({ steps: [step] }), {
      onExpandStep,
      onCollapseStep,
    });
    fireEvent.click(disclosure(ui.container)!);
    const row = screen.getByRole("button", { name: /^Read/ });
    fireEvent.click(row);
    const action = screen.getByRole("button", { name: "Try again" });
    act(() => action.focus());
    fireEvent.click(action);
    expect(onExpandStep).toHaveBeenCalledWith(7, 1);

    const loading = {
      ...step,
      observation_loading: true,
      observation_error: null,
    };
    ui.rerenderRun(runView({ steps: [loading] }));
    expect(row).toBeVisible();
    expect(screen.getByRole("button", { name: "Loading full output…" })).toBe(
      action
    );
    expect(action).toHaveFocus();
    fireEvent.click(action);
    expect(onExpandStep).toHaveBeenCalledTimes(1);

    ui.rerenderRun(runView({ steps: [step] }));
    expect(screen.getByRole("button", { name: "Try again" })).toBe(action);
    fireEvent.click(action);
    expect(onExpandStep).toHaveBeenCalledTimes(2);
    ui.rerenderRun(
      runView({
        steps: [
          {
            ...step,
            observation_error: null,
            observation_full: "Complete fixture output",
          },
        ],
      })
    );
    expect(disclosure(ui.container)).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Complete fixture output")).toBeVisible();
    expect(screen.getByRole("button", { name: "Show less" })).toBe(action);
    expect(action).toHaveFocus();
    fireEvent.click(action);
    expect(onCollapseStep).toHaveBeenCalledWith(7, 1);
  });

  function foldedEdit() {
    const step = stepView({
      tool_name: "edit_file",
      arguments: '{"path":"src/work.ts"}',
      status: "failed",
    });
    return runView({
      steps: [step],
      checkpoints_loaded: true,
      checkpoints: [
        checkpointRow({
          id: 77,
          step_id: step.step_id,
          relative_path: "src/work.ts",
          tool_name: "edit_file",
        }),
      ],
    });
  }

  it("offers a visible separate Force decision, starts on Cancel, and restores focus", async () => {
    const onRevertCheckpoint = vi
      .fn()
      .mockResolvedValueOnce({
        status: "conflict",
        message: "External fixture change",
      })
      .mockResolvedValueOnce({
        status: "conflict",
        message: "External fixture change",
      })
      .mockResolvedValueOnce({ status: "reverted" });
    const ui = renderRun(foldedEdit(), { onRevertCheckpoint });
    fireEvent.click(disclosure(ui.container)!);
    fireEvent.click(screen.getByRole("button", { name: /Edited.*work.ts/ }));
    const trigger = screen.getByRole("button", { name: "Revert" });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    const conflict = await screen.findByRole("alertdialog");
    expect(conflict.closest("[inert]")).toBeNull();
    expect(disclosure(ui.container)).toHaveAttribute("aria-expanded", "false");
    const cancel = within(conflict).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    expect(onRevertCheckpoint.mock.calls).toEqual([[7, 77, false]]);
    fireEvent.click(cancel);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(trigger).toHaveFocus();
    expect(onRevertCheckpoint.mock.calls).toEqual([[7, 77, false]]);

    fireEvent.click(trigger);
    const secondConflict = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(secondConflict).getByRole("button", { name: "Force revert" })
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onRevertCheckpoint.mock.calls).toEqual([
      [7, 77, false],
      [7, 77, false],
      [7, 77, true],
    ]);
  });

  it.each(["error outcome", "rejected promise"])(
    "surfaces a folded revert %s without Force",
    async (mode) => {
      const message = "Fixture could not be reverted";
      const onRevertCheckpoint =
        mode === "error outcome"
          ? vi.fn().mockResolvedValue({ status: "error", message })
          : vi.fn().mockRejectedValue(new Error(message));
      const ui = renderRun(foldedEdit(), { onRevertCheckpoint });
      fireEvent.click(disclosure(ui.container)!);
      fireEvent.click(screen.getByRole("button", { name: /Edited.*work.ts/ }));
      const trigger = screen.getByRole("button", { name: "Revert" });
      act(() => trigger.focus());
      fireEvent.click(trigger);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(message);
      expect(alert.closest("[inert]")).toBeNull();
      expect(alert).toHaveFocus();
      expect(trigger).toBeEnabled();
      expect(screen.queryByRole("button", { name: "Force revert" })).toBeNull();
      expect(onRevertCheckpoint.mock.calls).toEqual([[7, 77, false]]);
    }
  );
});

describe("scoped revert decisions", () => {
  function runWithEdits(overrides: Partial<AgentRunView> = {}) {
    const steps = [1, 2].map((id) =>
      stepView({
        id,
        step_id: id,
        seq: id,
        tool_name: "edit_file",
        arguments: JSON.stringify({ path: `src/file${id}.ts` }),
        status: "failed",
      })
    );
    return runView({
      steps,
      checkpoints_loaded: true,
      checkpoints: steps.map(({ id }) =>
        checkpointRow({
          id: 100 + id,
          step_id: id,
          turn_index: id,
          relative_path: `src/file${id}.ts`,
          tool_name: "edit_file",
        })
      ),
      ...overrides,
    });
  }

  function delayedReverts() {
    const replies: ((result: RevertOutcome) => void)[] = [];
    const revert = vi.fn<NonNullable<AgentRunStepsProps["onRevertCheckpoint"]>>(
      () =>
        new Promise<RevertOutcome>((reply) => {
          replies.push(reply);
        })
    );
    const resolve = async (
      n: number,
      result: RevertOutcome = {
        status: "conflict",
        message: "Synthetic conflict",
      }
    ) => act(async () => replies[n](result));
    return { revert, resolve };
  }

  function revealFoldedEdits(container: HTMLElement) {
    fireEvent.click(disclosure(container)!);
    for (const row of screen.getAllByRole("button", { name: /Edited.*file/ })) {
      fireEvent.click(row);
    }
    return screen.getAllByRole("button", { name: "Revert" });
  }

  it("serializes same-frame file activation, pending decision, and explicit Force", async () => {
    const { revert, resolve } = delayedReverts();
    const ui = renderRun(runWithEdits(), { onRevertCheckpoint: revert });
    const [first, second] = revealFoldedEdits(ui.container);
    act(() => {
      first.focus();
      first.click();
      second.click();
      first.click();
    });
    expect(revert.mock.calls).toEqual([[7, 101, false]]);
    expect(second).toBeDisabled();
    await resolve(0);
    const firstDialog = screen.getByRole("alertdialog");
    expect(firstDialog).toHaveAccessibleDescription(/src\/file1\.ts/);
    const cancel = within(firstDialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    expect(second).toBeDisabled();
    fireEvent.click(cancel);
    expect(first).toHaveFocus();
    expect(second).toBeEnabled();
    expect(revert.mock.calls).toEqual([[7, 101, false]]);

    act(() => {
      second.focus();
      second.click();
    });
    await resolve(1);
    const secondDialog = screen.getByRole("alertdialog");
    expect(secondDialog).not.toBe(firstDialog);
    expect(secondDialog).toHaveAccessibleDescription(/src\/file2\.ts/);
    const force = within(secondDialog).getByRole("button", {
      name: "Force revert",
    });
    act(() => {
      force.focus();
      force.click();
      force.click();
      first.click();
    });
    expect(revert.mock.calls).toEqual([
      [7, 101, false],
      [7, 102, false],
      [7, 102, true],
    ]);
    await resolve(2);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Synthetic conflict");
    expect(first).toBeEnabled();
    fireEvent.click(force);
    expect(revert).toHaveBeenCalledTimes(3);
    fireEvent.click(first);
    expect(revert.mock.calls[3]).toEqual([7, 101, false]);
    await resolve(3, { status: "reverted" });
  });

  it.each(["conversation", "run"] as const)(
    "ignores a late conflict and restores no stale focus after switching %s",
    async (scope) => {
      const { revert, resolve } = delayedReverts();
      const ui = renderRun(runWithEdits(), { onRevertCheckpoint: revert });
      const [old] = revealFoldedEdits(ui.container);
      act(() => {
        old.focus();
        old.click();
      });
      const next =
        scope === "conversation" ? { conversation_id: 2 } : { run_id: 8 };
      ui.rerenderRun(runWithEdits(next));
      const dialogRunId = next.run_id ?? 7;
      const [, current] = revealFoldedEdits(ui.container);
      act(() => {
        current.focus();
        current.click();
      });
      await resolve(1);
      const currentDialog = screen.getByRole("alertdialog");
      expect(currentDialog).toHaveAccessibleDescription(/src\/file2\.ts/);
      const cancel = within(currentDialog).getByRole("button", {
        name: "Cancel",
      });
      await resolve(0);
      expect(screen.getByRole("alertdialog")).toBe(currentDialog);
      expect(currentDialog).toHaveAccessibleDescription(/src\/file2\.ts/);
      expect(cancel).toHaveFocus();
      fireEvent.click(
        within(currentDialog).getByRole("button", { name: "Force revert" })
      );
      expect(revert.mock.calls).toEqual([
        [7, 101, false],
        [dialogRunId, 102, false],
        [dialogRunId, 102, true],
      ]);
      await resolve(2, { status: "reverted" });
    }
  );

  it("blocks grouped rows, checkpoint-list buttons, and turn reverts while one turn decision owns the run", async () => {
    const { revert, resolve } = delayedReverts();
    const onRevertCheckpoint = vi
      .fn()
      .mockResolvedValue({ status: "reverted" });
    const original = runWithEdits();
    const repeated = original.steps.map((step) => ({
      ...step,
      arguments: '{"path":"src/file1.ts"}',
    }));
    renderRun(runWithEdits({ steps: repeated }), {
      onRevertCheckpoint,
      onRevertTurn: revert,
    });
    const group = screen.getByRole("button", { name: /Hide 2 tool calls/ });
    const groupRows = within(
      document.getElementById(group.getAttribute("aria-controls")!)!
    ).getAllByRole("button", { name: /Edited.*file/ });
    for (const row of groupRows) fireEvent.click(row);
    expect(screen.getAllByRole("button", { name: "Revert" })).toHaveLength(4);
    const turn = screen.getAllByRole("button", { name: "Revert turn" })[0];
    act(() => {
      turn.focus();
      turn.click();
    });
    for (const file of screen.getAllByRole("button", { name: "Revert" })) {
      expect(file).toBeDisabled();
    }
    await resolve(0);
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveAccessibleDescription(/Turn 2/);
    for (const file of screen.getAllByRole("button", { name: "Revert" })) {
      expect(file).toBeDisabled();
    }
    expect(onRevertCheckpoint).not.toHaveBeenCalled();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Force revert" })
    );
    expect(revert.mock.calls).toEqual([
      [7, 1, false],
      [7, 1, true],
    ]);
    await resolve(1, { status: "reverted" });
  });
});
