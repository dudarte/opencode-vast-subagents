import { Plugin } from "@opencode/plugin";
import { bindContext, registerVastTools, runRent } from "./tools";
import { CODER_ID, registerVastAgents } from "./agents";
import { PROVIDER_ID, flintModel, providerInfo, providerWanted } from "./profiles";
import { getState, loadState, busy } from "./state";

/**
 * If the model a subagent will use needs the rented endpoint, bring it up first.
 * The event shape for the target agent is not fully pinned down, so this checks
 * every plausible location and treats rent as idempotent (a live endpoint is a
 * cheap no-op).
 */
function targetsCoder(event: {
  tool: unknown;
  agent?: unknown;
  input?: unknown;
}): boolean {
  if (String(event.tool) !== "subagent") return false;
  const input = (event.input ?? {}) as Record<string, unknown>;
  const candidates = [
    input.agent,
    input.subagent,
    input.name,
    input.agentID,
    input.target,
    event.agent,
  ]
    .filter((v) => v !== undefined && v !== null)
    .map(String);
  return candidates.includes(String(CODER_ID));
}

export default Plugin.define({
  id: "vast.subagents",
  async setup(ctx) {
    bindContext(ctx);
    await loadState(ctx);

    const tools = await registerVastTools(ctx);
    const agents = await registerVastAgents(ctx);

    // Replayed by OpenCode; reads current state, never retains the editor.
    const provider = await ctx.provider.transform((editor) => {
      if (providerWanted()) {
        editor.add({
          info: providerInfo(getState().base_url),
          models: [flintModel()],
        });
        return;
      }
      if (editor.get(PROVIDER_ID)) editor.remove(PROVIDER_ID);
    });

    const hook = await ctx.tool.hook("execute.before", async (event) => {
      if (!targetsCoder(event as { tool: unknown; agent?: unknown; input?: unknown })) {
        return;
      }
      if (getState().phase === "running" || busy()) return;
      try {
        await runRent();
      } catch {
        // Fail soft: the subagent call surfaces the failure as a normal tool error
        // instead of deadlocking the session.
      }
    });

    return () => {
      tools.dispose();
      agents.dispose();
      provider.dispose();
      hook.dispose();
    };
  },
});
