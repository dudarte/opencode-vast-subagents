import { Plugin } from "@opencode/plugin";
import { bindContext, registerVastTools, runRent } from "./tools";
import { CODER_ID, registerVastAgents } from "./agents";
import { PROVIDER_ID, flintModel, providerInfo, providerWanted } from "./profiles";
import { getState, loadState, busy, isStale } from "./state";
import { redact } from "./vast";

/**
 * If the model a subagent will use needs the rented endpoint, make sure it is up.
 * The event shape for the target agent is not fully pinned down, so this checks
 * every plausible location.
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

const WAIT_HINT =
  "A cold start takes 15-20 minutes (boot, then compile + ~23 GB download, then load). " +
  'Poll vast_status; delegate once it reports "running". Do not call vast_rent again.';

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

    // Delegating before the endpoint is live would launch coder against a model that
    // is not registered yet. Deny with an actionable message instead: rent is a
    // background job, so "rent then immediately delegate" can no longer work.
    const hook = await ctx.tool.hook("execute.before", async (event) => {
      if (!targetsCoder(event as { tool: unknown; agent?: unknown; input?: unknown })) {
        return;
      }
      const state = getState();

      if (state.phase === "running") return;

      if (state.phase === "paused") {
        throw new Error(
          "flint endpoint is paused. Call vast_resume, wait for phase to reach " +
            `"running", then delegate again.${state.instance_id ? ` Instance: ${state.instance_id}.` : ""}`,
        );
      }

      // A failed or dead job must not silently start another instance: each attempt is
      // billable, and the user asked to be told rather than retried.
      if (state.phase === "failed" || isStale(state)) {
        throw new Error(
          `the last rent attempt did not succeed${state.error ? `: ${state.error}` : ""}. ` +
            "Report this to the user and ask before retrying; do not rent again on your own. " +
            "Use vast_pause then vast_delete to clear the state.",
        );
      }

      if (busy(state)) {
        throw new Error(
          `flint endpoint is not ready (phase: ${state.phase}). ${WAIT_HINT}` +
            (state.instance_id ? ` Instance: ${state.instance_id}.` : ""),
        );
      }

      try {
        await runRent();
      } catch (err) {
        throw new Error(
          `could not start the flint endpoint: ${redact(
            err instanceof Error ? err.message : String(err),
          )}`,
        );
      }
      throw new Error(
        `flint endpoint provisioning just started (phase: ${getState().phase}). ${WAIT_HINT}` +
          (getState().instance_id ? ` Instance: ${getState().instance_id}.` : ""),
      );
    });

    return () => {
      tools.dispose();
      agents.dispose();
      provider.dispose();
      hook.dispose();
    };
  },
});
