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
import { spawnText } from "./vast";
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

async function canSsh(host: string, port: string, key: string): Promise<boolean> {
  const res = await spawnText([
    "ssh",
    "-i",
    key,
    "-p",
    port,
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "ConnectTimeout=8",
    `root@${host}`,
    "echo ok",
  ]);
  return res.code === 0;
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

/**
 * Bring an existing instance from "has a disk" to "serves the model". Idempotent: the
 * weight download and the serve step both check what is already on the box, so this is
 * the same code path for a resume, for a recovery after a server restart, and for an
 * adopted orphan. No step destroys the instance on a transient failure.
 */
async function serveOnInstance(
  ctx: Plugin.Context,
  o: {
    instanceId: string;
    sshKey: string;
    flavour: (typeof PROFILES)[Flavour];
    restart: boolean;
  },
): Promise<void> {
  let host: string | undefined;
  let port: string | undefined;
  let dph: number | undefined;

  if (o.restart) {
    await vast(["start", "instance", o.instanceId]);
    const info = await waitForInstance(o.instanceId);
    host = info.host;
    port = info.port;
    dph = info.dph;
  } else {
    const live = await instanceInfo(o.instanceId);
    host = live.host;
    port = live.port;
    dph = live.dph;
  }

  if (!host || !port) throw new Error(`instance ${o.instanceId} has no SSH endpoint`);

  await patchState(ctx, {
    phase: "building",
    instance_id: o.instanceId,
    ssh_host: host,
    ssh_port: port,
    ssh_key: o.sshKey,
    error: null,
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

  if (tunnel) stopTunnel(tunnel);
  tunnel = startTunnel({ host, port, key: o.sshKey });
  if (!(await waitForModels(8080, 180_000))) {
    throw new Error("llama-server did not answer through the tunnel");
  }

  await patchState(ctx, {
    phase: "running",
    base_url: DEFAULT_BASE_URL,
    started_at: Date.now(),
    cost_per_hour: dph ?? getState().cost_per_hour,
    error: null,
  });
  await enableProvider();
}

/**
 * Run work in the background while keeping `job` set, so vast_status can distinguish
 * "still working" from "the job died with the server process". A failure stops the GPU
 * meter but keeps the disk, so the weights are not paid for twice.
 */
function startJob(ctx: Plugin.Context, label: string, work: () => Promise<void>): void {
  job = work()
    .catch(async (err) => {
      if (tunnel) {
        stopTunnel(tunnel);
        tunnel = undefined;
      }
      const msg = redact(err instanceof Error ? err.message : String(err));
      const id = getState().instance_id;
      await patchState(ctx, { phase: "failed", error: `${label} failed: ${msg}` });
      if (id) await vast(["stop", "instance", id]);
    })
    .finally(() => {
      job = undefined;
    });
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
  const flavour = PROFILES[opts.profile ?? "flint"];
  const label = flavour.label;

  if (state.phase === "running" && state.instance_id && (await waitForModels(8080, 2000))) {
    return {
      status: "already_running",
      instance_id: state.instance_id,
      base_url: state.base_url,
      model: "flint/flint",
      cost_per_hour: state.cost_per_hour,
    };
  }

  if (job) {
    return {
      status: "in_progress",
      phase: getState().phase,
      instance_id: getState().instance_id,
      note: "a provisioning job is already running in this process; use vast_wait",
    };
  }

  await ensureSecrets();
  await ensureVastCli();
  // The key that created the instance is the only one that can reach it. After a
  // restart, the shell that rents may not be the shell that created it.
  const sshKey = opts.sshKey
    ? resolveSshKey(opts.sshKey)
    : (state.ssh_key ?? resolveSshKey());

  // An instance we already own beats renting, and the saved phase is not authoritative:
  // after a server restart the job (an in-process promise) is gone while the box is
  // still billing. Reattach and finish the setup instead of reporting in_progress.
  if (state.instance_id) {
    const instanceId = state.instance_id;
    const live = await instanceInfo(instanceId);

    if (!live.status) {
      await clearState(ctx); // deleted outside the plugin
    } else if (live.label && live.label !== label) {
      return {
        status: "label_mismatch",
        instance_id: instanceId,
        found_label: live.label,
        expected_label: label,
        note: `the saved instance does not carry the ${label} label; refusing to rent while it exists. Inspect it with vast_status, then vast_delete.`,
      };
    } else {
      const restart = live.status !== "running";
      startJob(ctx, restart ? "resume" : "recovery", () =>
        serveOnInstance(ctx, { instanceId, sshKey, flavour, restart }),
      );
      return {
        status: restart ? "resuming" : "recovering",
        instance_id: instanceId,
        live_status: live.status,
        note: restart
          ? "starting the stopped instance and relaunching llama-server; wait with vast_wait"
          : "reattaching to the running instance and finishing setup (the previous job died with the server); wait with vast_wait",
      };
    }
  }

  // State lost entirely: adopt an instance carrying our label before paying for another.
  const mine = (await listInstances()).find((i) => i.id !== "" && i.label === label);
  if (mine) {
    const restart = mine.status !== "running";
    const instanceId = mine.id;

    // Same label, unknown provenance: only adopt it if our key actually opens it.
    // Otherwise a second machine on this vast account could hijack (or break) it.
    if (!restart && mine.host && mine.port && !(await canSsh(mine.host, mine.port, sshKey))) {
      return {
        status: "untracked_instance",
        instance_id: instanceId,
        live_status: mine.status,
        note: `an instance labelled ${label} exists but this machine's SSH key does not open it (created elsewhere?). Not touching it. Delete it in the vast.ai UI, or rent without label matching.`,
      };
    }

    if (!restart) {
      await patchState(ctx, {
        ...absentState,
        phase: "serving",
        instance_id: instanceId,
        ssh_host: mine.host ?? null,
        ssh_port: mine.port ?? null,
        cost_per_hour: mine.dph ?? null,
      });
      if (mine.host && mine.port) {
        if (tunnel) {
          stopTunnel(tunnel);
          tunnel = undefined;
        }
        tunnel = startTunnel({ host: mine.host, port: mine.port, key: sshKey });
        if (await waitForModels(8080, 8000)) {
          await patchState(ctx, { phase: "running", started_at: Date.now(), error: null });
          await enableProvider();
          return {
            status: "adopted_running",
            instance_id: instanceId,
            base_url: DEFAULT_BASE_URL,
            note: "adopted an existing instance with the same label instead of renting",
          };
        }
        stopTunnel(tunnel);
        tunnel = undefined;
      }
    }

    startJob(ctx, restart ? "resume" : "recovery", () =>
      serveOnInstance(ctx, { instanceId, sshKey, flavour, restart }),
    );
    return {
      status: restart ? "resuming" : "recovering",
      instance_id: instanceId,
      live_status: mine.status,
      note: "adopted an existing instance with the same label; wait with vast_wait",
    };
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
    ssh_key: sshKey,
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
  const jobAlive = job !== undefined;
  const busyNow = busy(state);
  const lostJob = busyNow && !jobAlive;

  const hint = lostJob
    ? "the provisioning job is not running in this process (server restart or crash). " +
      "Call vast_rent: it reattaches to the instance and finishes setup. Do not inspect the box with ssh."
    : busyNow
      ? "provisioning; wait with vast_wait (max 120 s per call), not shell sleep"
      : state.phase === "paused"
        ? "paused; vast_rent resumes it automatically (or vast_resume)"
        : undefined;

  return {
    phase: lostJob ? "failed" : state.phase,
    job_alive: jobAlive,
    stale: lostJob || isStale(state) || undefined,
    instance_id: state.instance_id,
    base_url: state.base_url,
    cost_per_hour: state.cost_per_hour,
    uptime_min: uptimeMinutes(state),
    live_status: live.status,
    error: state.error,
    hint,
  };
}

/**
 * Bounded wait so the agent never needs `sleep` or a shell loop. Capped at 120 s
 * because a tool call that blocks longer risks being aborted by the harness.
 */
export async function runWait(
  input: { timeoutSec?: number } = {},
): Promise<Record<string, unknown>> {
  const requested = Number(input.timeoutSec ?? 90);
  const budget = Math.min(Math.max(Number.isFinite(requested) ? requested : 90, 1), 120);
  const deadline = Date.now() + budget * 1000;
  const terminal = new Set(["running", "paused", "failed", "absent"]);

  while (Date.now() < deadline && !terminal.has(getState().phase)) {
    await Bun.sleep(2000);
  }

  const status = await runStatus();
  return { ...status, waited_sec: budget, ready: getState().phase === "running" };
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

  cancelled = false;
  await serveOnInstance(ctx, {
    instanceId: state.instance_id,
    sshKey: resolveSshKey(),
    flavour: PROFILES.flint,
    restart: true,
  });
  return {
    phase: getState().phase,
    instance_id: state.instance_id,
    base_url: getState().base_url,
  };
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
    "Start or reattach a vast.ai GPU: create an instance from the prebuilt llama.cpp image, download weights, serve, open tunnel, register the flint provider. Returns immediately with a job handle; use vast_wait, never shell sleep. It never double-spends: already_running when live, in_progress when a job is running, recovering after a server restart (reattaches to the existing instance and finishes setup), resuming when a paused instance exists (it resumes automatically), label_mismatch when the saved instance belongs to another profile. If vast_status says the job died, call this — it repairs the situation, so there is nothing to debug by hand.",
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
    "Report provisioning phase (provisioning|building|serving|running|paused|failed|absent), whether a job is alive in this process (job_alive), instance id, base URL, cost per hour, uptime, error and a hint with the next action.",
  input: { type: "object", properties: {}, additionalProperties: false },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async () => json(await runStatus()),
};

export const vastWaitTool: ToolInfo = {
  name: "vast_wait",
  description:
    "Wait up to timeoutSec seconds (1-120, default 90) for provisioning to finish, then return the same fields as vast_status with ready true/false. Use this instead of shell sleep, ps, ss or ssh polling. If it returns ready false, call it again.",
  input: {
    type: "object",
    properties: {
      timeoutSec: { type: "number", description: "seconds to wait, 1-120 (default 90)" },
    },
    additionalProperties: false,
  },
  options: { namespace: VAST_NAMESPACE, codemode: true },
  execute: async (input) => json(await runWait((input ?? {}) as { timeoutSec?: number })),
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
    editor.add(vastWaitTool);
    editor.add(vastPauseTool);
    editor.add(vastResumeTool);
    editor.add(vastDeleteTool);
  });
}
