import type { AgentRunView, SubagentView } from "./useAgentRun";

/** Only exact structured spawn identity in already scoped data can select a task. */
export function resolveSubagentPrompt(run: AgentRunView, subagent: SubagentView): string | null {
  const id = subagent.subagent_id;
  for (const step of run.steps) {
    if (step.run_id !== run.run_id || step.kind !== "tool_call" ||
        step.tool_name !== "spawn_subagent" || !step.arguments) continue;
    // The bounded step came from the scoped run. Never inspect cached full
    // observations obtained by the manual accordion's separate raw read.
    const observation = step.observation;
    if (!observation || step.observation_truncated) continue;
    try {
      const result = JSON.parse(observation) as { subagent_id?: unknown; subagents?: unknown };
      const matches = result?.subagents === undefined
        ? result?.subagent_id === id
        : result.subagent_id === undefined && Array.isArray(result.subagents) &&
          result.subagents.length === 1 && result.subagents[0]?.subagent_id === id;
      if (!matches) continue;
      // Rust SpawnArgs consumes task; a prompt/title property is not a substitute.
      const args = JSON.parse(step.arguments) as { task?: unknown };
      if (typeof args?.task === "string" && args.task.trim()) return args.task.trim();
    } catch {
      // Invalid/capped historical JSON has no trustworthy identity.
    }
  }
  return null;
}
