import { readFileSync, rmSync, statSync } from "node:fs";
import { redact, spawnText, vast, vastaiBin, type SpawnResult } from "./vast";

const HOME = process.env.HOME ?? "~";

/** Shared between provision.sh and setup-model.sh. Contains no secrets. */
export const STATE_FILE =
  process.env.VAST_STATE_FILE ?? `${HOME}/.config/opencode/vast-subagents.state`;

/**
 * Provisioning is done by two shell scripts. They ship inside this package so a
 * git install needs nothing else on the machine; an existing vast-llm skill
 * install is still honoured, and VAST_SCRIPTS_DIR overrides both.
 */
const BUNDLED_SCRIPTS = `${import.meta.dir}/../scripts`;
const SKILL_SCRIPTS = `${HOME}/.config/opencode/skills/vast-llm/scripts`;

function scriptsDir(): string {
  const override = process.env.VAST_SCRIPTS_DIR;
  if (override) return override;
  try {
    if (statSync(`${BUNDLED_SCRIPTS}/provision.sh`).isFile()) return BUNDLED_SCRIPTS;
  } catch {
    // not bundled: fall through to the skill install
  }
  return SKILL_SCRIPTS;
}


export const PROVIDER_ID = "flint";

export type Offer = {
  id: string;
  price: number;
  inetDown: number;
  diskBw: number;
  reliability: number;
  /** Physical host. Two offers on one machine fail together, so only one is tried. */
  machineId?: string;
  /** e.g. "China, CN". Visible here even though the agent cannot see it. */
  geolocation?: string;
};

export class ProvisionError extends Error {}

function skillEnv(): Record<string, string> {
  return { VAST_STATE_FILE: STATE_FILE, STATE_FILE };
}

function num(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Rank rentable offers.
 *
 * Price alone is the wrong objective, and so is network alone. Measured on this
 * account: the cheapest RTX PRO 5000 shipped a QEMU virtual disk at 45 MB/s, which
 * turned a 23 GB model load into 40+ minutes (the process blocks in state `Dl`).
 * Offers at the same price offered 1110-17700 MB/s. Require a usable disk and a
 * usable uplink, then take the cheapest of those.
 */
export async function pickOffers(filter: {
  gpuName: string;
  minReliability?: number;
  minInetDown?: number;
  minDiskBw?: number;
  limit?: number;
  /** Machines that already failed; a host that cannot pull the image will never work. */
  excludeMachines?: string[];
  /** Optional region filter, e.g. /China/i. */
  excludeGeo?: RegExp;
}): Promise<Offer[]> {
  const res = await vast([
    "search",
    "offers",
    `gpu_name=${filter.gpuName}`,
    "-o",
    "dph+",
    "--raw",
  ]);
  if (res.code !== 0) return [];

  let rows: Record<string, unknown>[];
  try {
    rows = JSON.parse(res.stdout) as Record<string, unknown>[];
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];

  const minRel = filter.minReliability ?? 0.95;
  const minDown = filter.minInetDown ?? 1000;
  const minDisk = filter.minDiskBw ?? 1000;
  const excluded = new Set(filter.excludeMachines ?? []);
  const seenMachines = new Set<string>();

  return rows
    .map((row) => {
      const rawRel = num(row.reliability2 ?? row.reliability, 1);
      return {
        id: String(row.id ?? row.ask_contract_id ?? ""),
        price: num(row.dph_total ?? row.dph_base, Number.POSITIVE_INFINITY),
        inetDown: num(row.inet_down, 0),
        diskBw: num(row.disk_bw, 0),
        reliability: rawRel > 1 ? rawRel / 100 : rawRel,
        machineId: row.machine_id !== undefined ? String(row.machine_id) : undefined,
        geolocation: row.geolocation ? String(row.geolocation) : undefined,
      };
    })
    .filter(
      (o) =>
        o.id !== "" &&
        Number.isFinite(o.price) &&
        o.reliability >= minRel &&
        o.inetDown >= minDown &&
        o.diskBw >= minDisk,
    )
    .filter((o) => !(o.machineId && excluded.has(o.machineId)))
    .filter((o) => !(filter.excludeGeo && o.geolocation && filter.excludeGeo.test(o.geolocation)))
    .sort((a, b) => a.price - b.price)
    .filter((o) => {
      // One offer per physical machine: a host that rejects the image at pull time
      // rejects every offer it lists, so trying its second offer only burns a boot.
      const key = o.machineId ?? o.id;
      if (seenMachines.has(key)) return false;
      seenMachines.add(key);
      return true;
    })
    .slice(0, filter.limit ?? 5);
}

/** Run provision.sh: create the instance, attach the key, wait for SSH, write state. */
export async function provisionInstance(opts: {
  offerId: string;
  diskGb: string;
  label: string;
  sshKey: string;
  /** Docker image. Prebuilt llama.cpp images skip the compile in setup-model.sh. */
  image: string;
  waitSec?: number;
}): Promise<SpawnResult> {
  // A previous attempt leaves INSTANCE_ID in this file. Callers poll it while the
  // instance boots, so an unremoved file would hand them a dead instance id.
  rmSync(STATE_FILE, { force: true });

  const res = await spawnText(
    [
      "bash",
      `${scriptsDir()}/provision.sh`,
      "--yes",
      "--offer-id",
      opts.offerId,
      "--image",
      opts.image,
      "--disk",
      opts.diskGb,
      "--label",
      opts.label,
      "--wait-sec",
      String(opts.waitSec ?? 150),
    ],
    { ...skillEnv(), SSH_KEY: opts.sshKey },
  );
  if (res.code !== 0) {
    throw new ProvisionError(
      `provision.sh failed (${res.code}): ${redact(res.stderr || res.stdout).slice(-600)}`,
    );
  }
  return res;
}

/** Run setup-model.sh: build llama.cpp + download weights in parallel, then serve. */
export async function setupModel(opts: {
  modelRepo: string;
  ggufFile: string;
  modelDir: string;
  ctx: string;
  sshKey: string;
}): Promise<SpawnResult> {
  const res = await spawnText(
    [
      "bash",
      `${scriptsDir()}/setup-model.sh`,
      "--model-repo",
      opts.modelRepo,
      "--gguf-file",
      opts.ggufFile,
      "--model-dir",
      opts.modelDir,
      "--name",
      PROVIDER_ID,
      "--ctx",
      opts.ctx,
    ],
    { ...skillEnv(), SSH_KEY: opts.sshKey },
  );
  if (res.code !== 0) {
    throw new ProvisionError(
      `setup-model.sh failed (${res.code}): ${redact(res.stderr || res.stdout).slice(-600)}`,
    );
  }
  return res;
}

export async function destroyInstance(id: string): Promise<void> {
  await spawnText([
    "bash",
    "-c",
    `printf 'y\\n' | "${vastaiBin()}" destroy instance "${id}"`,
  ]);
}

/** Parse KEY=VALUE lines. Returns {} when the file is absent. */
export function readStateFile(): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(STATE_FILE, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}
