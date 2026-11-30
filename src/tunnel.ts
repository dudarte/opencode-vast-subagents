export type Tunnel = {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly localPort: number;
};

/**
 * Open an SSH local-forward to the llama-server bound to 127.0.0.1 on the instance.
 * Requires the instance's ssh host/port and an identity file.
 */
export function startTunnel(opts: {
  host: string;
  port: string;
  key: string;
  localPort?: number;
}): Tunnel {
  const localPort = opts.localPort ?? 8080;
  const proc = Bun.spawn(
    [
      "ssh",
      "-N",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-i",
      opts.key,
      "-p",
      opts.port,
      "-L",
      `${localPort}:127.0.0.1:8080`,
      `root@${opts.host}`,
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
  );
  return { proc, localPort };
}

export function stopTunnel(tunnel: Tunnel): void {
  try {
    tunnel.proc.kill();
  } catch {
    // already gone
  }
}

/** Poll until the forwarded endpoint answers, or the deadline passes. */
export async function waitForModels(
  localPort: number,
  timeoutMs = 120_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${localPort}/v1/models`);
      if (res.ok) {
        const body = (await res.json()) as { data?: unknown };
        if (Array.isArray(body.data)) return true;
      }
    } catch {
      // not up yet
    }
    await Bun.sleep(2000);
  }
  return false;
}
