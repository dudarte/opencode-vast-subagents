/** Thin, secret-safe wrapper around the vastai CLI. */

const HOME = process.env.HOME ?? "~";

export const VASTAI_BIN =
  process.env.VASTAI_BIN ?? `${HOME}/.local/bin/vastai`;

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

export function vast(args: string[]): Promise<SpawnResult> {
  return spawnText([VASTAI_BIN, ...args]);
}
