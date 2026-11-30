import { Model, Provider } from "@opencode/plugin";

export const PROVIDER_ID = "flint" as Provider.ID;
export const MODEL_ID = "flint" as Model.ID;
export const PROVIDER_PACKAGE = "@opencode/ai/providers/openai-compatible";

/**
 * Desired provider presence.
 *
 * Transform editors are replay-scoped: holding one and calling add() later does
 * nothing. Instead we keep this flag, read it inside the transform callback, and
 * call ctx.provider.reload() after changing it.
 */
let wanted = false;

export function wantProvider(on: boolean): void {
  wanted = on;
}

export function providerWanted(): boolean {
  return wanted;
}

export function providerInfo(baseURL: string): Provider.Info {
  return {
    ...Provider.Info.empty(PROVIDER_ID),
    name: "Flint (vast.ai)",
    activation: "enabled",
    package: PROVIDER_PACKAGE,
    settings: { baseURL },
  };
}

export function flintModel(): Model.Info {
  return {
    id: MODEL_ID,
    modelID: MODEL_ID,
    providerID: PROVIDER_ID,
    name: "Flint 40B-A2.5B",
    capabilities: {
      tools: true,
      input: ["text"],
      output: ["text"],
      temperature: true,
    },
    variants: [],
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: { context: 262144, output: 65536 },
  };
}
