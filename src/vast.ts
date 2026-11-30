/** Thin, secret-safe wrapper around the vastai CLI. */

const HOME = process.env.HOME ?? "~";

/** Where a `pip install --user` / manual install normally lands. */
export const DEFAULT_VASTAI_PATH = `${HOME}/.local/bin/vastai`;

/**
 * Resolve the binary at call time, not import time: PATH is where pipx and pip
 * actually install it, and a user may install it while the plugin is already loaded.
 * The old constant-only version looked at ~/.local/bin/vastai and missed both cases.
 */
export function vastaiBin(): string {
  if (process.env.VASTAI_BIN) return process.env.VASTAI_BIN;
  return Bun.which("vastai") ?? DEFAULT_VASTAI_PATH;
}

export const DEFAULT_VAST_KEY_FILE =
  process.env.VAST_KEY_FILE ?? `${HOME}/.config/vastai/vast_api_key`;

export const DEFAULT_HF_TOKEN_FILE =
  process.env.HF_TOKEN_FILE ?? `${HOME}/.config/flint/hf_token`;

export type SpawnResult = { code: number; stdout: string; stderr: string };

/**
 * Async on purpose. Bun.spawnSync blocks the server event loop, and provisioning a
 * GPU takes minutes — a sync spawn would freeze every other OpenCode operation for
 * the duration of the build and weight download.
 */
export async function spawnText(
  cmd: string[],
  env: Record<string, string> = {},
): Promise<SpawnResult> {
  const proc = Bun.spawn({
    cmd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(proc.stdout).text();
  const stderr = new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stdout: await stdout, stderr: await stderr };
}

/** Remove any instance credential before text can reach a tool result or a log. */
export function redact(text: string): string {
  return text
    .replace(/('instance_api_key'\s*:\s*')[^']*'/g, "$1<redacted>'")
    .replace(/("instance_api_key"\s*:\s*")[^"]*"/g, '$1<redacted>"')
    .replace(/(instance_api_key\s*[:=]\s*)[^\s,}]+/gi, "$1<redacted>");
}

export async function secretPresent(path: string): Promise<boolean> {
  try {
    return Bun.file(path).size > 0;
  } catch {
    return false;
  }
}

export async function vast(args: string[]): Promise<SpawnResult> {
  try {
    return await spawnText([vastaiBin(), ...args]);
  } catch (err) {
    // Missing binary or exec failure: report it as a result, so status reads still work.
    return { code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}
