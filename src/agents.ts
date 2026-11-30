import { Agent, Model, Provider } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";

export const ARCHITECT_ID = "architect" as Agent.ID;
export const CODER_ID = "coder" as Agent.ID;

export function registerVastAgents(ctx: Plugin.Context): Promise<Registration> {
  return ctx.agent.transform((editor: AgentEditor) => {
    editor.update(ARCHITECT_ID, (agent) => {
      agent.description = "Plans and reviews only; never writes code. Delegates implementation to the coder subagent.";
      agent.mode = "primary";
      agent.system = [
        "You are the architect. You plan and review.",
        "You never write code. You delegate implementation to the coder subagent.",
        "Before the first delegation, call the vast_rent tool.",
        "After coder returns, review the diff and call vast_pause when idle or vast_delete when done.",
        "Ask the user for scope decisions instead of guessing.",
      ].join("\n");
      agent.permissions = [
        { action: "edit", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "subagent", resource: CODER_ID, effect: "allow" },
      ];
    });

    editor.update(CODER_ID, (agent) => {
      agent.mode = "subagent";
      // Shown to the model when it chooses which subagent to launch.
      agent.description =
        "Implements code on the rented GPU model. Full edit and shell access. Use for every code change.";
      agent.model = { id: "flint" as Model.ID, providerID: "flint" as Provider.ID };
      agent.system = "You are the coder. You implement the plan from the architect.";
    });
  });
}
