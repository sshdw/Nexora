import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { listAgentRuns, type AgentRunEventPayload } from "../lib/tauri";
import { createRunStopStore, RunStopScope } from "../lib/useRunStop";

export default function RunStopScopeProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createRunStopStore);
  useLayoutEffect(() => () => store.reset(), [store]);

  useEffect(() => {
    let active = true;
    let checking = false;
    const confirmAtPressure = async () => {
      if (checking) return;
      const candidates = store.resolveAtPressure();
      if (!candidates.length) return;
      checking = true;
      try {
        await Promise.allSettled(candidates.map(async ({ conversationId, observed, range }) => {
          const rows = await listAgentRuns(conversationId, { limit: 50 });
          if (active) store.confirmRows(conversationId, rows.map((row) => ({
            ...row, run_id: row.id, conversation_id: row.conversation_id ?? -1,
          })), observed, range);
        }));
      } finally {
        checking = false;
      }
    };
    // The Finished discriminant is itself a terminal witness. Its budget
    // label is also used by a non-terminal governance park, not by this branch.
    const subscription = listen<AgentRunEventPayload>("agent-run-event", ({ payload }) => {
      if (active && payload.type === "finished") {
        store.observeFinished(payload.event.conversation_id, payload.run_id, payload.event.status);
        void confirmAtPressure();
      }
    }).catch(() => undefined);
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten?.());
    };
  }, [store]);

  return <RunStopScope.Provider value={store}>{children}</RunStopScope.Provider>;
}
