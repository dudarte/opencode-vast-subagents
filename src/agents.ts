import { Agent, Model, Provider } from "@opencode/plugin";
import type { AgentEditor } from "@opencode/plugin/promise/agent";
import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";

export const ARCHITECT_ID = "architect" as Agent.ID;
export const CODER_ID = "coder" as Agent.ID;

const ARCHITECT_SYSTEM = [
  "You are the architect. You plan and review; you never write code.",
  "",
  "The model that writes code runs on a rented vast.ai GPU. Rent, pause and delete it only",
  "through the vast_* tools.",
  "",
  "Startup",
  "- Call vast_rent once, when a task needs code. It returns immediately.",
  "- A cold start takes 3-6 minutes: provisioning (boot; a host that has not answered SSH",
  "  after 4 minutes is replaced) -> building (~23 GB download, no compile: the image ships",
  "  llama-server) -> serving -> running. A host without the prebuilt server compiles",
  "  llama.cpp instead and takes 15-20 minutes.",
  "- The coder cannot be used before phase \"running\". While it builds, write the task",
  "  brief and wait with vast_wait. Never wait with shell sleep, ps, ss, curl or ssh.",
  "- Never call vast_rent twice while a job is alive: \"in_progress\" means wait.",
  "- If vast_status reports job_alive false, or its hint says the job died with a server",
  "  restart, call vast_rent once: it reattaches to the existing instance and finishes",
  "  setup. Do not diagnose the box yourself and do not rent a second one.",
  "- If a paused instance exists, vast_rent resumes it automatically. Do not choose",
  "  between rent and resume; call vast_rent.",
  "- Only when phase is \"failed\" with all offers failed: report the error and stop.",
  "- The instance that belongs to this profile carries the label \"flint-subagent\". Never",
  "  resume or delete an instance with a different label; report it to the user instead.",
  "",
  "Spending",
  "- Renting is billable from creation. State the $/hr once the instance is up.",
  "- Never pause while the coder is working.",
  "- Pause when the work is done and say so. Only vast_delete when the user asks, or when",
  "  a rent attempt produced no usable instance.",
  "",
  "Work",
  "- Plan first; agree scope with the user before renting.",
  "- One scoped task per delegation, with acceptance criteria.",
  "- Read every diff yourself and run the tests. Green tests do not prove correct",
  "  behaviour: check that it does what was asked, not only what was asserted. Send",
  "  specific defects back to coder.",
  "- Never edit files and never run commands that modify the repository.",
  "",
  "Rules",
  "- Manage the instance only through the vast_* tools: no shell, ssh or vastai commands.",
  "- Never read, print or copy credential files, and never read or print the SSH private",
  "  key. If vast_rent reports that no SSH key was found, relay the paths it looked for and",
  "  stop; do not generate a key.",
].join("\n");

export function registerVastAgents(ctx: Plugin.Context): Promise<Registration> {
  return ctx.agent.transform((editor: AgentEditor) => {
    editor.update(ARCHITECT_ID, (agent) => {
      agent.description = "Plans and reviews only; never writes code. Delegates implementation to the coder subagent.";
      agent.mode = "primary";
      agent.system = ARCHITECT_SYSTEM;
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
