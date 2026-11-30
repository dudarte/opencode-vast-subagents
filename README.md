# opencode-vast-subagents

OpenCode **V2** plugin that wires a cheap "thinking" primary agent (`architect`) to a
coder subagent (`coder`) served from a rented [vast.ai](https://vast.ai) GPU, with the
instance lifecycle driven by registered tools instead of shell commands.

## What it does

- Registers five deterministic lifecycle tools:
  - `vast_rent` — **starts** provisioning (create → ssh → build → download → serve) and
    returns immediately with a job handle. Poll `vast_status`. It does not block, on
    purpose: a 15–20 minute build inside a tool call gets the call aborted by timeouts,
    and the aborted process takes its cleanup path with it — orphaning a billing
    instance. Fire-and-forget plus persisted phase is what makes that recoverable.
  - `vast_status` — `{state, instance_id, base_url, cost_per_hour, uptime_min}`.
  - `vast_pause` — stop instance, kill tunnel, remove provider.
  - `vast_resume` — start, wait SSH, relaunch llama-server + tunnel, re-register provider.
  - `vast_delete` — destroy instance, kill tunnel, remove provider, clear state.
- Registers the `flint` model provider dynamically via `ctx.provider.transform` while a
  rented instance is up; removes it on pause/delete. `flint/flint` disappears from
  `/models` while paused — intended.
- Registers `architect` (primary, plan + review only, never writes code, delegates to
  `coder`, reviews, pauses when idle, deletes when done) and `coder` (subagent, pinned to
  `flint/flint`, full edit + shell access).

## V2 pin

- Targets OpenCode **V2.3.2**. Note that some installs keep a separate v1 binary called
  plain `opencode`; check `opencode --version` reports `2.x` before wiring anything.
- Plugin SDK: `@opencode/plugin` pinned to **2.3.2** (latest on npm is 2.4.3 — do not use).
- The V1 SDK (`@opencode-ai/plugin@1.19.0`) belongs to the V1 binary and is not targeted.

## Caveats

- `vastai stop` halts GPU billing but the disk still bills.
- Resume is ~60-90 s boot + ~30 s model load; server and tunnel do not survive a pause.
- One instance per session. No pooling.
- Provider disappears from `/models` while paused (by design).

## Offer selection

Price alone is the wrong objective: the cheapest host for a given GPU is frequently the
one with a slow uplink, and the weights are ~23 GB.

`vast_rent` therefore requires **`inet_down >= 1000 Mbps`** *and*
**`disk_bw >= 1000 MB/s`**, then takes the cheapest match, ranking up to three candidates.

A host that looks fine by price and network can still be unusable, because the model has
to be read off disk before it serves:

| Measured | Result |
|---|---|
| `disk_bw` 44.95 MB/s (QEMU virtual disk) | 23 GB load took 40+ min, process stuck in `Dl` |
| `disk_bw` 1110 MB/s | offered at the *same* $0.605/hr |
| `disk_bw` up to 17,700 MB/s | available at ~$0.78/hr |

Network spread, same GPU:

| inet_down | GPU $/hr (search) | 23 GB download |
|---|---|---|
| 565 Mbps | 0.601 | ~6 min |
| 1713 Mbps | 0.605 | ~2 min |
| 4291 Mbps | 0.655 | ~1 min |

Note `search offers` reports advertised `inet_down`; a live instance reported 420 Mbps
when the listing said 1713, so treat the number as an upper bound.

Note also the two price figures differ: `vastai search offers` reports the **GPU** rate,
while `vastai show instance` reports `dph_total`, which adds disk. At 120 GB that was
measured at roughly **+$0.10/hr** (search 0.604 → live 0.711). Budget from the live number.

## Failure handling

- Instance creation waits a **bounded 150 s** for SSH (`--wait-sec`). A host that is still
  booting past that is **destroyed**, and the next ranked offer is tried (up to 3).
- The instance id is written to the state file immediately after `create`, so any later
  failure still knows what to destroy. A half-built instance is never left billing.
- `vast_rent` is idempotent: if state says running and `/v1/models` answers, it returns the
  existing handle instead of renting again.

### If the OpenCode server restarts mid-rent

The plugin process dies with the server, so its own cleanup cannot run. The instance id is
already in the state file, so recovery is two tool calls:

```jsonc
vast_status()   // shows the orphaned instance id
vast_pause()    // stops GPU billing
// or vast_delete() to remove it entirely
```

The same applies after an interrupted `setupModel`: the instance is running but has no
model yet. `vast_status` reports it; re-running `vast_rent` on a live state is a no-op, so
use `vast_pause` then resume, or delete and rent again.

### SSH key

`vast_rent` takes an `sshKey` input. When omitted it uses `$VAST_SSH_KEY`, then
`$HOME/.ssh/id_ed25519`. If your key lives elsewhere, pass it explicitly — the agent
cannot guess.

## Uninstall

```bash
npm uninstall @opencode/plugin
```

Remove the plugin entry from `opencode.jsonc` and restart OpenCode V2. The plugin never
touches `opencode.jsonc` at runtime.

## Requirements

- `vastai` CLI on PATH.
- Both credential files present:
  - `$HOME/.config/vastai/vast_api_key`
  - `$HOME/.config/flint/hf_token`
- Secrets are read with `Bun.file(...).text()` and passed to child processes via env only;
  never logged, never in tool results, never in error messages.
