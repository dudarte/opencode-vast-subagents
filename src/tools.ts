import type { Info as ToolInfo, ToolEditor } from "@opencode/plugin/promise/tool";
import type { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import {
  DEFAULT_BASE_URL,
  absentState,
  busy,
  clearState,
  getState,
  isStale,
  cancelToken,
  clearBadHost,
  clearBadHosts,
  getBadHosts,
  markBadHost,
  patchState,
  persistState,
  requestCancel,
  uptimeMinutes,
  type VastState,
} from "./state";
import { wantProvider } from "./profiles";
import {
  destroyInstance,
  pickOffers,
  provisionInstance,
  readStateFile,
  setupModel,
  type Offer,
} from "./provision";
import { startTunnel, stopTunnel, waitForModels, type Tunnel } from "./tunnel";
import { existsSync } from "node:fs";
import {
  DEFAULT_HF_TOKEN_FILE,
  DEFAULT_VAST_KEY_FILE,
  DEFAULT_VASTAI_PATH,
  redact,
  secretPresent,
  vast,
  vastaiBin,
} from "./vast";

export const VAST_NAMESPACE = "vast";

type Flavour = "flint";

const PROFILES: Record<
  Flavour,
  {
    gpuName: string;
    modelRepo: string;
    ggufFile: string;
    modelDir: string;
    ctx: string;
    /** Prebuilt /app/llama-server: cold start is boot + download + load, no compile. */
    image: string;
    /** Instance label. Also how an orphan or paused instance is recognised as ours. */
    label: string;
  }
> = {
  flint: {
    gpuName: "RTX_PRO_5000",
    modelRepo: "RecursiveSI/flint-nvfp4-gguf",
    ggufFile: "flint-nvfp4.gguf",
    modelDir: "/workspace/flint-nvfp4-gguf",
    ctx: "262144",
    image: "ghcr.io/ggml-org/llama.cpp:server-cuda",
    label: "flint-subagent",
  },
};

let runtime: Plugin.Context | undefined;
let tunnel: Tunnel | undefined;
let job: Promise<void> | undefined;
let cancelled = false;

export function bindContext(ctx: Plugin.Context): void {
  runtime = ctx;
}

function needContext(): Plugin.Context {
  if (!runtime) throw new Error("vast.subagents: plugin context not bound");
  return runtime;
}

function parseInstance(raw: string): {
  status?: string;
  host?: string;
  port?: string;
  dph?: number;
  label?: string;
} {
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    return {
      status: d.actual_status ? String(d.actual_status) : undefined,
      host: d.ssh_host ? String(d.ssh_host) : undefined,
      port: d.ssh_port ? String(d.ssh_port) : undefined,
      dph: d.dph_total !== undefined ? Number(d.dph_total) : undefined,
      label: d.label ? String(d.label) : undefined,
    };
  } catch {
    return {};
  }
}

async function instanceInfo(id: string) {
  const res = await vast(["show", "instance", id, "--raw"]);
  return res.code === 0 ? parseInstance(res.stdout) : {};
}

type LiveInstance = {
  id: string;
  label?: string;
  status?: string;
  host?: string;
  port?: string;
  dph?: number;
};

/** All instances on the account, parsed. Empty on any failure: adoption is best-effort. */
async function listInstances(): Promise<LiveInstance[]> {
  const res = await vast(["show", "instances", "--raw"]);
  if (res.code !== 0) return [];
  try {
    const rows = JSON.parse(res.stdout) as Record<string, unknown>[];
    if (!Array.isArray(rows)) return [];
    return rows.map((row) => {
      const parsed = parseInstance(JSON.stringify(row));
      return { id: String(row.id ?? ""), ...parsed };
    });
  } catch {
    return [];
  }
}

async function waitForInstance(
  id: string,
  timeoutMs = 240_000,
): Promise<{ host: string; port: string; dph?: number }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await instanceInfo(id);
    if (info.host && info.port && info.status === "running") {
      return { host: info.host, port: info.port, dph: info.dph };
    }
    await Bun.sleep(5000);
  }
  throw new Error(`instance ${id} did not reach running+ssh within ${timeoutMs}ms`);
}

/**
 * Dedicated key first, so installing this plugin never means reusing (or clobbering)
 * the user's general-purpose ~/.ssh/id_ed25519. The legacy name is still honoured for
 * anyone already set up with it.
 */
const DEFAULT_SSH_KEY = `${process.env.HOME ?? "~"}/.ssh/vast_ed25519`;
const LEGACY_SSH_KEY = `${process.env.HOME ?? "~"}/.ssh/id_ed25519`;

function resolveSshKey(explicit?: string): string {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`ssh key not found at ${explicit}`);
    return explicit;
  }
  const fromEnv = process.env.VAST_SSH_KEY;
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`VAST_SSH_KEY points at a missing file: ${fromEnv}`);
    return fromEnv;
  }
  if (existsSync(DEFAULT_SSH_KEY)) return DEFAULT_SSH_KEY;
  if (existsSync(LEGACY_SSH_KEY)) return LEGACY_SSH_KEY;
  throw new Error(
    `no SSH key found; looked for ${DEFAULT_SSH_KEY} and ${LEGACY_SSH_KEY}. ` +
      `Create one with: ssh-keygen -t ed25519 -C vast-subagent -f ${DEFAULT_SSH_KEY} -N ''`,
  );
}

async function ensureSecrets(): Promise<void> {
  const missing: string[] = [];
  if (!(await secretPresent(DEFAULT_VAST_KEY_FILE))) missing.push("vast.ai key");
  if (!(await secretPresent(DEFAULT_HF_TOKEN_FILE))) missing.push("HF token");
  if (missing.length > 0) {
    throw new Error(`missing credential file(s): ${missing.join(", ")}`);
  }
}

/**
 * Fail with instructions rather than spawning a binary that is not there. On a fresh
 * machine the first thing a user hits is a missing CLI, and ENOENT from posix_spawn is
 * not an actionable message.
 */
async function ensureVastCli(): Promise<void> {
  const bin = vastaiBin();
  if (!existsSync(bin)) {
    throw new Error(
      `vast.ai CLI not found: no "vastai" on PATH and no file at ${DEFAULT_VASTAI_PATH}. ` +
        `Install with "pipx install vastai" (or "pip install --user vastai"), put the API key in ` +
        `${DEFAULT_VAST_KEY_FILE}, then retry. Set VASTAI_BIN if the binary lives elsewhere. ` +
        `Nothing was created and nothing is billing.`,
    );
  }
  const probe = await vast(["show", "instances", "--raw"]);
  if (probe.code !== 0) {
    const detail = redact((probe.stderr || probe.stdout).trim()).slice(0, 300);
    throw new Error(
      `vast.ai CLI found at ${bin} but it did not work: ${detail || "no output"}. ` +
        `Check the API key in ${DEFAULT_VAST_KEY_FILE}. Nothing was created and nothing is billing.`,
    );
  }
}

async function enableProvider(): Promise<void> {
  wantProvider(true);
  await needContext().provider.reload();
}

async function disableProvider(): Promise<void> {
  wantProvider(false);
  await needContext().provider.reload();
}

export type RentOptions = {
  profile?: Flavour;
  offerId?: string;
  gpuName?: string;
  sshKey?: string;
  diskGb?: string;
};

/**
 * Starts provisioning and returns immediately.
 *
 * A provision compiles llama.cpp and pulls ~23 GB, so it runs for 15-20 minutes.
 * Awaiting that inside a tool call gets the call aborted by timeouts, which also
 * kills the cleanup path and orphans a billing instance. So the caller gets a job
 * handle and polls vast_status instead.
 */
export async function runRent(opts: RentOptions = {}): Promise<Record<string, unknown>> {
  const ctx = needContext();
  const state = getState();

  if (state.phase === "running" && state.instance_id) {
    if (await waitForModels(8080, 2000)) {
      return {
        status: "already_running",
        instance_id: state.instance_id,
        base_url: state.base_url,
        model: "flint/flint",
        cost_per_hour: state.cost_per_hour,
      };
    }
  }

  if (job || (busy(state) && !isStale(state))) {
    return {
      status: "in_progress",
      phase: getState().phase,
      instance_id: getState().instance_id,
      note: "provisioning already under way; poll vast_status",
    };
  }

  await ensureSecrets();
  await ensureVastCli();

  const flavour = PROFILES[opts.profile ?? "flint"];
  const sshKey = resolveSshKey(opts.sshKey);

  const label = flavour.label;

  // Reuse before renting. A paused instance already holds the 23 GB of weights on disk,
  // so resuming is ~2 minutes against a full cold start.
  if (state.phase === "paused" && state.instance_id) {
    const live = await instanceInfo(state.instance_id);
    if (live.label === label) {
      return {
        status: "resume_required",
        phase: "paused",
        instance_id: state.instance_id,
        labels: label,
        note: `a paused ${label} instance already exists; call vast_resume instead of renting a new one`,
      };
    }
    return {
      status: "label_mismatch",
      instance_id: state.instance_id,
      found_label: live.label ?? null,
      expected_label: label,
      note: `the saved instance does not carry the ${label} label; refusing to rent while it exists. Inspect it with vast_status, then vast_delete.`,
    };
  }

  // State can be lost across a server restart. If an instance carrying our label is
  // still alive, adopt it rather than paying for a second one.
  if (state.phase === "absent" || state.phase === "failed") {
    const mine = (await listInstances()).find((i) => i.id !== "" && i.label === label);
    if (mine) {
      if (mine.status === "running" && mine.host && mine.port) {
        await patchState(ctx, {
          ...absentState,
          phase: "serving",
          instance_id: mine.id,
          ssh_host: mine.host,
          ssh_port: mine.port,
          cost_per_hour: mine.dph ?? null,
        });
        if (tunnel) {
          stopTunnel(tunnel);
          tunnel = undefined;
        }
        tunnel = startTunnel({ host: mine.host, port: mine.port, key: sshKey });
        if (await waitForModels(8080, 60_000)) {
          await patchState(ctx, { phase: "running", started_at: Date.now(), error: null });
          await enableProvider();
          return {
            status: "adopted_running",
            instance_id: mine.id,
            base_url: DEFAULT_BASE_URL,
            note: "adopted an existing instance with the same label instead of renting a new one",
          };
        }
        await patchState(ctx, {
          phase: "paused",
          error: "existing instance is running but its server did not answer",
        });
        return {
          status: "resume_required",
          instance_id: mine.id,
          note: "adopted the instance but llama-server is not answering; call vast_resume to relaunch it",
        };
      }

      await patchState(ctx, {
        ...absentState,
        phase: "paused",
        instance_id: mine.id,
        ssh_host: mine.host ?? null,
        ssh_port: mine.port ?? null,
        cost_per_hour: mine.dph ?? null,
      });
      return {
        status: "resume_required",
        instance_id: mine.id,
        note: `found an existing ${label} instance in status "${mine.status ?? "unknown"}"; call vast_resume instead of renting`,
      };
    }
  }

  // Hosts that already failed are skipped: the picker is price-first, so without this
  // it returns the same broken machine on every rent.
  const badHosts = await getBadHosts(ctx);
  const geoFilter = (process.env.VAST_EXCLUDE_GEOLOCATION ?? "").trim();

  const candidates: Offer[] = opts.offerId
    ? [{ id: opts.offerId, price: 0, inetDown: 0, diskBw: 0, reliability: 1 }]
    : await pickOffers({
        gpuName: opts.gpuName ?? flavour.gpuName,
        limit: 3,
        excludeMachines: Object.keys(badHosts),
        excludeGeo: geoFilter ? new RegExp(geoFilter, "i") : undefined,
      });

  if (candidates.length === 0) {
    throw new Error(
      `no rentable offer for ${opts.gpuName ?? flavour.gpuName} with inet_down >= 1000 and disk_bw >= 1000; pass offerId explicitly`,
    );
  }

  // Persist intent BEFORE any long work so an abort is always recoverable.
  cancelled = false;
  const token = await cancelToken(ctx);
  await patchState(ctx, {
    ...absentState,
    phase: "provisioning",
    error: null,
  });

  job = provisionJob(ctx, {
    candidates,
    sshKey,
    flavour,
    diskGb: opts.diskGb ?? "120",
    token,
  })
    .catch(() => {
      // provisionJob records its own failure in state.
    })
    .finally(() => {
      job = undefined;
    });

  return {
    status: "provisioning",
    offers: candidates.map((c) => ({
      id: c.id,
      machine: c.machineId ?? null,
      geo: c.geolocation ?? null,
      usd_per_hour: Number.isFinite(c.price) ? Number(c.price.toFixed(3)) : null,
    })),
    note:
      "provisioning runs in the background: boot, ~23 GB download, load. " +
      "Expect 3-6 min on the prebuilt image (15-20 min if it has to compile). Poll vast_status.",
  };
}

async function provisionJob(
  ctx: Plugin.Context,
  o: {
    candidates: Offer[];
    sshKey: string;
    flavour: (typeof PROFILES)[Flavour];
    diskGb: string;
    token: number;
  },
): Promise<void> {
  const failures: string[] = [];
  const aborted = async () => cancelled || (await cancelToken(ctx)) !== o.token;

  for (const offer of o.candidates) {
    if (await aborted()) {
      await patchState(ctx, {
        phase: "paused",
        error: "cancelled by vast_pause/vast_delete",
      });
      return;
    }
    let instanceId: string | undefined;
    try {
      await patchState(ctx, {
        phase: "provisioning",
        instance_id: null,
        ssh_host: null,
        ssh_port: null,
        error: null,
      });

      // Surface the instance id the moment provision.sh writes it, so a crash during
      // boot still leaves a destroyable handle instead of an invisible billing box.
      const provisioning = provisionInstance({
        offerId: offer.id,
        diskGb: o.diskGb,
        label: o.flavour.label,
        sshKey: o.sshKey,
        image: o.flavour.image,
        waitSec: Number(process.env.VAST_WAIT_SEC ?? 240),
      });
      let seen = false;
      for (;;) {
        const tick = await Promise.race([
          provisioning.then(() => "done" as const),
          Bun.sleep(2000).then(() => "tick" as const),
        ]);
        if (!seen) {
          const id = readStateFile().INSTANCE_ID;
          if (id) {
            seen = true;
            await patchState(ctx, { instance_id: id });
          }
        }
        if (await aborted()) {
          void provisioning.catch(() => {});
          const id = readStateFile().INSTANCE_ID;
          if (id) await destroyInstance(id);
          await patchState(ctx, {
            phase: "paused",
            instance_id: null,
            ssh_host: null,
            ssh_port: null,
            error: "cancelled",
          });
          return;
        }
        if (tick === "done") break;
      }
      await provisioning;

      if (cancelled) throw new Error("cancelled");

      const st = readStateFile();
      instanceId = st.INSTANCE_ID;
      if (!instanceId) throw new Error("provision.sh reported no INSTANCE_ID");
      if (!st.SSH_HOST || !st.SSH_PORT) {
        throw new Error("provision.sh reported no ssh endpoint");
      }

      await patchState(ctx, {
        instance_id: instanceId,
        ssh_host: st.SSH_HOST,
        ssh_port: st.SSH_PORT,
        phase: "building",
      });

      await setupModel({
        modelRepo: o.flavour.modelRepo,
        ggufFile: o.flavour.ggufFile,
        modelDir: o.flavour.modelDir,
        ctx: o.flavour.ctx,
        sshKey: o.sshKey,
      });

      if (cancelled) throw new Error("cancelled");
      await patchState(ctx, { phase: "serving" });

      tunnel = startTunnel({ host: st.SSH_HOST, port: st.SSH_PORT, key: o.sshKey });
      if (!(await waitForModels(8080, 180_000))) {
        throw new Error("llama-server did not answer through the tunnel");
      }

      if (offer.machineId) await clearBadHost(ctx, offer.machineId);
      await patchState(ctx, {
        phase: "running",
        base_url: DEFAULT_BASE_URL,
        started_at: Date.now(),
        cost_per_hour: st.DPH_TOTAL ? Number(st.DPH_TOTAL) : null,
        error: null,
      });
      await enableProvider();
      return;
    } catch (err) {
      if (tunnel) {
        stopTunnel(tunnel);
        tunnel = undefined;
      }
      const id = instanceId ?? readStateFile().INSTANCE_ID;
      if (id) await destroyInstance(id);

      const msg = redact(err instanceof Error ? err.message : String(err));
      failures.push(`${offer.id}${offer.machineId ? ` (machine ${offer.machineId})` : ""}: ${msg}`);
      if (offer.machineId) await markBadHost(ctx, offer.machineId, msg);
      await patchState(ctx, {
        phase: "provisioning",
        instance_id: null,
        ssh_host: null,
        ssh_port: null,
        error: `offer ${offer.id} failed: ${msg}`,
      });
    }
  }

  await patchState(ctx, {
    phase: "failed",
    instance_id: null,
    ssh_host: null,
    ssh_port: null,
    error: `all ${o.candidates.length} offers failed:\n${failures.join("\n")}`,
  });
}

export async function runStatus(): Promise<Record<string, unknown>> {
  const state = getState();
  const live = state.instance_id ? await instanceInfo(state.instance_id) : {};
  const stale = isStale(state);
  return {
    phase: stale ? "failed" : state.phase,
    stale: stale || undefined,
    pct_elapsed: undefined,
    instance_id: state.instance_id,
    base_url: state.base_url,
    cost_per_hour: state.cost_per_hour,
    uptime_min: uptimeMinutes(state),
    live_status: live.status,
    error: state.error,
    hint: stale
      ? "no progress for 20 min; the job probably died with a server restart. Call vast_pause then vast_delete."
      : undefined,
  };
}

export async function runPause(): Promise<Record<string, unknown>> {
  const ctx = needContext();
  const state = getState();
  cancelled = true;
  await requestCancel(ctx);

  if (tunnel) {
    stopTunnel(tunnel);
    tunnel = undefined;
  }
  if (state.instance_id) {
    await vast(["stop", "instance", state.instance_id]);
  }
  await disableProvider();
  await patchState(ctx, { phase: "paused" });

  return {
    phase: "paused",
    instance_id: state.instance_id,
    note: "GPU billing stopped; disk still bills. The flint model is removed from /models until resume.",
  };
}

export async function runResume(): Promise<Record<string, unknown>> {
  const ctx = needContext();
  const state = getState();
  if (!state.instance_id) throw new Error("nothing to resume: no instance in state");

  const sshKey = resolveSshKey();
  const flavour = PROFILES.flint;
  cancelled = false;

  await vast(["start", "instance", state.instance_id]);
  const info = await waitForInstance(state.instance_id);

  await patchState(ctx, {
    ssh_host: info.host,
    ssh_port: info.port,
    phase: "building",
  });

  await setupModel({
    modelRepo: flavour.modelRepo,
    ggufFile: flavour.ggufFile,
    modelDir: flavour.modelDir,
    ctx: flavour.ctx,
    sshKey,
  });

  if (cancelled) throw new Error("cancelled");
  await patchState(ctx, { phase: "serving" });

  if (tunnel) stopTunnel(tunnel);
  tunnel = startTunnel({ host: info.host, port: info.port, key: sshKey });
  if (!(await waitForModels(8080, 180_000))) {
    throw new Error("llama-server did not answer after resume");
  }

  await patchState(ctx, {
    phase: "running",
    started_at: Date.now(),
    error: null,
  });
  await enableProvider();
  return { phase: "running", instance_id: state.instance_id, base_url: getState().base_url };
}

export async function runDelete(): Promise<Record<string, unknown>> {
  const ctx = needContext();
  const state = getState();
  cancelled = true;
  await requestCancel(ctx);

  if (tunnel) {
    stopTunnel(tunnel);
    tunnel = undefined;
  }
  if (state.instance_id) await destroyInstance(state.instance_id);
  await disableProvider();
  await clearBadHosts(ctx);
  await clearState(ctx);
  return { phase: "absent", instance_id: state.instance_id };
}

function json(value: unknown): { content: string } {
  return { content: JSON.stringify(value) };
}

export const vastRentTool: ToolInfo = {
  name: "vast_rent",
  description:
    "Start provisioning a vast.ai GPU: create an instance from the prebuilt llama.cpp image, download weights, serve, open tunnel, register the flint provider. Compiles llama.cpp only if the image has no server binary. Returns immediately with a job handle — poll vast_status. Idempotent and refuses to double-spend: returns already_running when the endpoint is live, in_progress when a job is running, resume_required when a paused instance with the profile label exists, and label_mismatch when the saved instance carries another label. It never rents while a matching instance exists.",
  input: {
    type: "object",
    properties: {
      profile: { type: "string", enum: ["flint"] },
      offerId: { type: "string", description: "vast.ai offer id; omitted means auto-pick by price with inet_down and disk_bw floors" },
      sshKey: { type: "string", description: "absolute path to the ssh private key" },
    },
    additionalProperties: false,
  },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async (input) => json(await runRent((input ?? {}) as RentOptions)),
};

export const vastStatusTool: ToolInfo = {
  name: "vast_status",
  description:
    "Report provisioning phase (provisioning|building|serving|running|paused|failed|absent), instance id, base URL, cost per hour, uptime and any error.",
  input: { type: "object", properties: {}, additionalProperties: false },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async () => json(await runStatus()),
};

export const vastPauseTool: ToolInfo = {
  name: "vast_pause",
  description:
    "Stop the instance (GPU billing halts, disk keeps billing), cancel any running provision, close the tunnel and unregister the provider.",
  input: { type: "object", properties: {}, additionalProperties: false },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async () => json(await runPause()),
};

export const vastResumeTool: ToolInfo = {
  name: "vast_resume",
  description: "Start the paused instance, relaunch llama-server and the tunnel, re-register the provider.",
  input: { type: "object", properties: {}, additionalProperties: false },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async () => json(await runResume()),
};

export const vastDeleteTool: ToolInfo = {
  name: "vast_delete",
  description: "Destroy the instance, cancel any running provision, close the tunnel, unregister the provider and clear state.",
  input: { type: "object", properties: {}, additionalProperties: false },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async () => json(await runDelete()),
};

export function registerVastTools(ctx: Plugin.Context): Promise<Registration> {
  return ctx.tool.transform((editor: ToolEditor) => {
    editor.namespace({
      name: VAST_NAMESPACE,
      description: "Rent, pause, resume and delete a vast.ai GPU that serves a local coding model.",
    });
    editor.add(vastRentTool);
    editor.add(vastStatusTool);
    editor.add(vastPauseTool);
    editor.add(vastResumeTool);
    editor.add(vastDeleteTool);
  });
}
