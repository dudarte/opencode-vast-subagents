import type { Plugin } from "@opencode/plugin";

export const STATE_KEY = "vast.subagents.state";
export const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";

/**
 * Single coarse lifecycle value. The in-flight phases exist because a provision is
 * long (compile + download + load) and must survive the tool call that started it.
 */
export type VastPhase =
  | "absent"
  | "provisioning"
  | "building"
  | "serving"
  | "running"
  | "paused"
  | "failed";

export const BUSY: readonly VastPhase[] = ["provisioning", "building", "serving"];

export type VastState = {
  instance_id: string | null;
  ssh_host: string | null;
  ssh_port: string | null;
  /** Key used at create time. Recovery must use the same key or SSH fails. */
  ssh_key: string | null;
  base_url: string;
  phase: VastPhase;
  error: string | null;
  cost_per_hour: number | null;
  started_at: number | null;
  updated_at: number | null;
};

export const absentState: VastState = {
  instance_id: null,
  ssh_host: null,
  ssh_port: null,
  ssh_key: null,
  base_url: DEFAULT_BASE_URL,
  phase: "absent",
  error: null,
  cost_per_hour: null,
  started_at: null,
  updated_at: null,
};

// Sync mirror: transform callbacks run synchronously and cannot await storage.
let current: VastState = absentState;

export function getState(): VastState {
  return current;
}

export function setState(state: VastState): void {
  current = state;
}

export function busy(state: VastState = current): boolean {
  return BUSY.includes(state.phase);
}

/** A job that has not updated for 15 minutes is presumed dead (server restart). */
export function isStale(state: VastState = current, ms = 15 * 60_000): boolean {
  return busy(state) && state.updated_at !== null && Date.now() - state.updated_at > ms;
}

export function uptimeMinutes(state: VastState = current): number | null {
  if (state.phase !== "running" || state.started_at === null) return null;
  return Math.max(0, Math.round((Date.now() - state.started_at) / 60_000));
}

export async function loadState(ctx: Plugin.Context): Promise<VastState> {
  const stored = (await ctx.storage.get(STATE_KEY)) as VastState | null | undefined;
  if (stored && typeof stored === "object" && "phase" in stored) {
    current = { ...absentState, ...stored };
  }
  return current;
}

export async function persistState(
  ctx: Plugin.Context,
  state: VastState,
): Promise<void> {
  setState(state);
  await ctx.storage.set(STATE_KEY, state);
}

export async function patchState(
  ctx: Plugin.Context,
  patch: Partial<VastState>,
): Promise<VastState> {
  const next: VastState = { ...getState(), ...patch, updated_at: Date.now() };
  await persistState(ctx, next);
  return next;
}

export async function clearState(ctx: Plugin.Context): Promise<void> {
  setState(absentState);
  await ctx.storage.remove(STATE_KEY);
}

/**
 * Cross-reload cancellation.
 *
 * A plugin reload replaces this module but does NOT stop a promise the previous
 * module already started — that orphan keeps calling provision.sh and creating
 * instances. A timestamp in storage is visible to both, so a pause/delete issued
 * after a reload can still stop an earlier job.
 */
export const CANCEL_KEY = "vast.subagents.cancel";

export async function cancelToken(ctx: Plugin.Context): Promise<number> {
  const v = await ctx.storage.get(CANCEL_KEY);
  return typeof v === "number" ? v : 0;
}

export async function requestCancel(ctx: Plugin.Context): Promise<void> {
  await ctx.storage.set(CANCEL_KEY, Date.now());
}

/**
 * Machines that produced an unusable instance (image pull rejected, container exited).
 * Persisted because the heuristic that picks offers is price-first: without memory it
 * picks the same broken host every time, which is exactly what happened with machine
 * 156628 — cheapest RTX PRO 5000 on the account, unable to pull ghcr.io images.
 */
export const BAD_HOSTS_KEY = "vast.subagents.badhosts";

export type BadHosts = Record<string, { reason: string; at: number }>;

export async function getBadHosts(ctx: Plugin.Context): Promise<BadHosts> {
  const v = await ctx.storage.get(BAD_HOSTS_KEY);
  return v && typeof v === "object" ? (v as BadHosts) : {};
}

export async function markBadHost(
  ctx: Plugin.Context,
  machineId: string,
  reason: string,
): Promise<void> {
  const all = await getBadHosts(ctx);
  all[machineId] = { reason: reason.slice(0, 240), at: Date.now() };
  await ctx.storage.set(BAD_HOSTS_KEY, all);
}

export async function clearBadHost(ctx: Plugin.Context, machineId: string): Promise<void> {
  const all = await getBadHosts(ctx);
  if (!(machineId in all)) return;
  delete all[machineId];
  await ctx.storage.set(BAD_HOSTS_KEY, all);
}

export async function clearBadHosts(ctx: Plugin.Context): Promise<void> {
  await ctx.storage.remove(BAD_HOSTS_KEY);
}
