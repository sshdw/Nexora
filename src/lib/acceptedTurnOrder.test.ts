import { describe, expect, it } from "vitest";
import { orderThread } from "./acceptedTurnOrder";
import type { AgentRunView } from "./useAgentRun";
import type { Message } from "./tauri";

const prompt = (id: number): Message => ({
  id,
  conversation_id: 1,
  role: "user",
  content: "Repeat",
  created_at: 1000,
  provider_id: null,
  model_name: null,
});
const run = (id: number): AgentRunView => ({
  run_id: id,
  conversation_id: 1,
  started_at: 1000,
  finished_at: null,
  status: "running",
  model: "fixture",
  steps: [],
  steps_loaded: true,
  total_steps: 0,
  pending_approval: null,
  error: null,
});
const ids = (items: ReturnType<typeof orderThread>) =>
  items.map((i) =>
    i.kind === "message" ? `m${i.message.id}` : `r${i.run.run_id}`
  );

describe("admitted turn order", () => {
  it("uses only an actual receipt to break the cross-table tie", () => {
    const messages = [prompt(73), prompt(72), prompt(71)];
    const runs = [run(20), run(19)];
    // The third message might be a persisted plain-chat or failed-start
    // input. The snapshots alone do not say which of the three lacked a run.
    expect(ids(orderThread(messages, runs, new Map()))).toEqual([
      "m71",
      "m72",
      "m73",
      "r19",
      "r20",
    ]);
    const links = new Map([
      [19, 72],
      [20, 73],
    ]);
    expect(ids(orderThread(messages, runs, links))).toEqual([
      "m71",
      "m72",
      "r19",
      "m73",
      "r20",
    ]);
    expect(
      ids(
        orderThread(
          messages,
          runs,
          new Map([
            [19, 71],
            [20, 72],
          ])
        )
      )
    ).toEqual(["m71", "r19", "m72", "r20", "m73"]);
  });

  it("temporarily anchors a frame-started run by receipt, never by its receive clock", () => {
    const messages = [prompt(71), { ...prompt(72), created_at: 1001 }];
    const frameFirst = {
      ...run(19),
      started_at: 1002.25,
      started_at_provisional: true,
    };
    const links = new Map([[19, 71]]);
    expect(ids(orderThread(messages, [frameFirst], links))).toEqual([
      "m71",
      "r19",
      "m72",
    ]);
    expect(ids(orderThread(messages, [frameFirst], new Map()))).toEqual([
      "m71",
      "m72",
      "r19",
    ]);
    const hydrated = {
      ...frameFirst,
      started_at: 1002,
      started_at_provisional: false,
    };
    expect(ids(orderThread(messages, [hydrated], links))).toEqual([
      "m71",
      "m72",
      "r19",
    ]);
  });

  it("prefers persisted identity to a visit receipt, including authoritative null", () => {
    const runs = [
      { ...run(19), accepted_user_message_id: 71 },
      { ...run(20), accepted_user_message_id: null },
    ];
    const staleReceipts = new Map([[19, 73], [20, 72]]);
    expect(ids(orderThread([prompt(71), prompt(72), prompt(73)], runs, staleReceipts)))
      .toEqual(["m71", "r19", "m72", "m73", "r20"]);
  });

  it("keeps known turns causal across a backwards clock without reordering later runs", () => {
    const messages = [prompt(71), { ...prompt(72), created_at: 1001 }, { ...prompt(73), created_at: 1002 }];
    const runs = [
      { ...run(19), accepted_user_message_id: 72 },
      { ...run(20), accepted_user_message_id: 71, started_at: 1003 },
    ];
    expect(ids(orderThread(messages, runs, new Map())))
      .toEqual(["m71", "m72", "r19", "m73", "r20"]);
  });

  it("does not synthesize an input, link a foreign or assistant row, or move a run across a clock boundary", () => {
    const messages = [
      prompt(71),
      { ...prompt(72), role: "assistant" as const },
      prompt(73),
    ];
    const runs = [
      run(20),
      { ...run(21), conversation_id: 2 },
      { ...run(22), started_at: 1001 },
      run(23),
    ];
    const links = new Map([
      [20, 72],
      [21, 71],
      [22, 71],
      [23, 99],
    ]);
    expect(ids(orderThread(messages, runs, links))).toEqual([
      "m71",
      "m72",
      "m73",
      "r20",
      "r21",
      "r23",
      "r22",
    ]);
  });
});
