# opencode-vast-subagents

OpenCode **V2** plugin that wires a cheap "thinking" primary agent (`architect`) to a
coder subagent (`coder`) served from a rented [vast.ai](https://vast.ai) GPU, with the
instance lifecycle driven by registered tools instead of shell commands.

## Install

```bash
opencode plugin add git+https://github.com/dudarte/opencode-vast-subagents.git
```

Then start a session, pick the **architect** agent, and ask for something that needs code.
The architect calls `vast_rent`, delegates to `coder`, reviews the diff, and pauses the
instance when idle.

Prerequisites on the machine:

- OpenCode **2.x** (`opencode --version`). If plain `opencode` is a v1 binary, use the v2
  binary/alias.
- `vastai` CLI. The plugin resolves, in order: `$VASTAI_BIN`, `vastai` on `PATH`, then
  `$HOME/.local/bin/vastai`. Install it with:

  ```bash
  pipx install vastai          # or: python3 -m pip install --user vastai
  ```

  Both the plugin and the bundled scripts tell you exactly what is missing instead of
  failing with `ENOENT`.
- `ssh` and `git`.
- A vast.ai API key at `$HOME/.config/vastai/vast_api_key`.
- A Hugging Face token at `$HOME/.config/flint/hf_token`. This model repo is public, so a
  read-only token is enough; the plugin requires the file regardless.
- An SSH key pair; the public key is attached to the instance. Defaults to the dedicated
  `$HOME/.ssh/vast_ed25519`, then falls back to `$HOME/.ssh/id_ed25519`. Override with
  `VAST_SSH_KEY` or the `sshKey` tool input. A passphrase-less key is required
  (`BatchMode=yes`).

### Create the credential files

Run the block for your shell. Each prompt names the secret it wants; input is **not
echoed** and never enters shell history. A `saved N bytes` line confirms each write — `0
bytes` means the paste did not register.

**bash / zsh**

```bash
mkdir -p ~/.config/vastai ~/.config/flint && chmod 700 ~/.config/vastai ~/.config/flint

IFS= read -rsp 'Paste your vast.ai API key (input hidden), then Enter: ' VK; echo
printf '%s' "$VK" > ~/.config/vastai/vast_api_key && chmod 600 ~/.config/vastai/vast_api_key
echo "  saved $(wc -c < ~/.config/vastai/vast_api_key) bytes -> ~/.config/vastai/vast_api_key"
unset VK

IFS= read -rsp 'Paste your Hugging Face token (input hidden), then Enter: ' HF; echo
printf '%s' "$HF" > ~/.config/flint/hf_token && chmod 600 ~/.config/flint/hf_token
echo "  saved $(wc -c < ~/.config/flint/hf_token) bytes -> ~/.config/flint/hf_token"
unset HF

ssh-keygen -t ed25519 -C vast-subagent -f ~/.ssh/vast_ed25519 -N ''
```

**fish**

```fish
mkdir -p ~/.config/vastai ~/.config/flint; and chmod 700 ~/.config/vastai ~/.config/flint

read -s -P 'Paste your vast.ai API key (input hidden), then Enter: ' VK; echo
printf '%s' "$VK" > ~/.config/vastai/vast_api_key; and chmod 600 ~/.config/vastai/vast_api_key
echo "  saved "(wc -c < ~/.config/vastai/vast_api_key)" bytes -> ~/.config/vastai/vast_api_key"
set -e VK

read -s -P 'Paste your Hugging Face token (input hidden), then Enter: ' HF; echo
printf '%s' "$HF" > ~/.config/flint/hf_token; and chmod 600 ~/.config/flint/hf_token
echo "  saved "(wc -c < ~/.config/flint/hf_token)" bytes -> ~/.config/flint/hf_token"
set -e HF

ssh-keygen -t ed25519 -C vast-subagent -f ~/.ssh/vast_ed25519 -N ''
```

Then confirm both are accepted, without printing either value:

```bash
sh -c 'vastai show instances --raw >/dev/null && echo "vast.ai key: accepted"'
sh -c 'test "$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $(cat "$HOME/.config/flint/hf_token")" https://huggingface.co/api/whoami-v2)" = 200 && echo "HF token: accepted"'
```

The plugin only ever reads these paths; it never puts the values in a prompt, a tool
result or a log. If they live elsewhere, point `VAST_KEY_FILE` and `HF_TOKEN_FILE` at them.

Remote work runs **detached** (`setsid nohup /workspace/bootstrap.sh`) and reports through
`/workspace/.serving` / `/workspace/.failed`; `setup-model.sh` only polls. An SSH drop
therefore loses nothing — the download resumes from its `.part` file.

The two provisioning scripts ship in `scripts/`, so nothing else has to be installed.
`VAST_SCRIPTS_DIR` points the plugin at a different copy if you keep one (for example an
existing `~/.config/opencode/skills/vast-llm` install).

## What it does

- Registers six deterministic lifecycle tools:
  - `vast_rent` — **starts** provisioning (create → ssh → download → serve; the image
    already contains llama-server) and returns immediately with a job handle. Poll
    `vast_status`. It does not block, on purpose: a multi-minute provision inside a tool
    call gets the call aborted by timeouts, and the aborted process takes its cleanup
    path with it — orphaning a billing instance. Fire-and-forget plus a persisted phase
    is what makes that recoverable.
  - `vast_status` — `{phase, job_alive, instance_id, base_url, cost_per_hour, uptime_min, error, hint}`.
  - `vast_wait` — bounded wait (≤120 s) for provisioning. Replaces shell `sleep`/`ssh`
    polling; call it again if it returns `ready: false`.
  - `vast_pause` — stop instance, kill tunnel, remove provider.
  - `vast_resume` — start, wait SSH, relaunch llama-server + tunnel, re-register provider.
  - `vast_delete` — destroy instance, kill tunnel, remove provider, clear state.
- Registers the `flint` model provider dynamically via `ctx.provider.transform` while a
  rented instance is up; removes it on pause/delete. `flint/flint` disappears from
  `/models` while paused — intended.
- Registers `architect` (primary, plan + review only, never writes code, delegates to
  `coder`, reviews, pauses when idle, deletes when done) and `coder` (subagent, pinned to
  `flint/flint`, full edit + shell access).

### Phases

`vast_status.phase` is the single source of truth:

| phase | meaning |
|---|---|
| `absent` | nothing rented |
| `provisioning` | `vastai create` running, or waiting for SSH |
| `building` | compiling llama.cpp and downloading ~23 GB |
| `serving` | weights loading, tunnel opening, health check pending |
| `running` | tunnel up, `/v1/models` answers, provider registered |
| `paused` | instance stopped (GPU billing halted, disk still bills) |
| `failed` | all candidates failed; `error` has the reasons |

A job that has not updated its phase for 15 minutes is reported as `failed` with a hint:
the promise died with a server restart, and `vast_pause` / `vast_delete` will clear it.

## V2 pin

- Targets OpenCode **V2.3.2**. Note that some installs keep a separate v1 binary called
  plain `opencode`; check `opencode --version` reports `2.x` before wiring anything.
- Plugin SDK: `@opencode/plugin` pinned to **2.3.2** (latest on npm is 2.4.3 — do not use).
- The V1 SDK (`@opencode-ai/plugin@1.19.0`) belongs to the V1 binary and is not targeted.

## Caveats

- `vastai stop` halts GPU billing but the disk still bills.
- Resume is ~60-90 s boot, plus the model load; server and tunnel do not survive a pause.
  `/workspace` survives, so the 10-minute compile and the 23 GB download are not repeated.
- One instance per session. No pooling.
- Provider disappears from `/models` while paused (by design).
- Naming one model today. `flint` is the only entry in `PROFILES`; adding another GPU/model
  pair means adding an entry and a `flintModel`-shaped descriptor.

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

- Each attempt waits **240 s** (4 min) for SSH. The bound is wall-clock, not an iteration count —
  an earlier revision counted iterations, so `ConnectTimeout=8` plus `sleep 5` silently
  turned "150 s" into ~6.5 minutes per host.
- A host that is still booting past the bound is **destroyed**, and the next ranked offer
  is tried (at most three).
- A host that reports `exited` / `stopped` / `failed` is dropped **immediately** rather
  than waiting out the 240 s. One machine (`156628`) accepted the instance, booted the
  container, then failed to reach vast's SSH proxy nine times and stopped itself after
  140 s; every second spent waiting on it was wasted.
- The instance id is written to the state file immediately after `create`, and the plugin
  polls that file during provisioning, so `vast_status` shows a destroyable id within
  seconds of creation. The file is removed before each attempt, so a retry cannot adopt
  the previous attempt's dead id.
- `vast_rent` is idempotent: if state says running and `/v1/models` answers, it returns the
  existing handle instead of renting again; while a job is in flight it returns
  `in_progress`.

### Architect prompt

The `architect` prompt is part of the contract, not decoration. It encodes what the tools
cannot enforce: rent is a **background job**, so delegation must wait for `phase: running`
instead of happening right after `vast_rent` returns; rent is called once (`in_progress`
means wait, `paused` means `vast_resume`); a `failed` or stale job is reported, not
retried, because every retry is billable; and a green test suite is not proof the change
is correct, so diffs are read and semantics checked.

The `execute.before` hook backs this up: delegating to `coder` while the endpoint is
`building` is refused with an actionable message rather than launching a subagent against
a model that is not registered yet.

### Reuse before renting

`vast_rent` refuses to create a second instance when one already belongs to the profile:

| state | result |
|---|---|
| paused instance, label matches | `resume_required` — call `vast_resume`; its disk already holds the weights |
| paused instance, label differs | `label_mismatch` — reported, never rented over, never deleted automatically |
| state lost, instance running with our label | **adopted**: tunnel reopened, provider re-registered, `adopted_running` |
| state lost, instance stopped with our label | `resume_required` |
| nothing of ours | picks offers and provisions |

The label is the ownership marker (`flint-subagent`, from the profile). Without it, a
server restart looked like "no instance" and the next rent paid for a duplicate.

### Cancellation

`vast_pause` and `vast_delete` write a timestamp to plugin storage. The provisioning job
checks it before each candidate, on every two-second tick while waiting for the instance,
and after the build. This matters because a **plugin reload does not stop an in-flight
job** — the old module keeps running with its own candidate list after the new module has
taken over. A flag in storage is visible to both.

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

`vast_rent` takes an `sshKey` input. When omitted it resolves, in order: `$VAST_SSH_KEY`,
`$HOME/.ssh/vast_ed25519`, then `$HOME/.ssh/id_ed25519`. A dedicated name keeps the
plugin from reusing your general-purpose key, and it is never generated for you: if none
of those exist the tool fails with the exact paths it tried.

If your key lives elsewhere, pass it explicitly or set `VAST_SSH_KEY` — the agent cannot
guess, and it must never read or print the private key.

## Why provisioning is a background job

The plugin runs the prebuilt image `ghcr.io/ggml-org/llama.cpp:server-cuda`, which ships
`/app/llama-server` built with real `sm_120a` SASS. There is no compile.

| stage | prebuilt image | base image (fallback) |
|---|---|---|
| create → sshd answers | 60–240 s | 60–240 s |
| llama.cpp build | **none** | ~10 min |
| GGUF download (22.9 GB) | 1–4 min | 1–4 min |
| load into VRAM, bind `:8080` | 30–120 s | 30–120 s |
| **total** | **3–6 min** | 15–20 min |

Measured end to end on an RTX PRO 5000 (offer `52840369`, machine `152065`):

| milestone | time |
|---|---|
| create → SSH answers | ~70 s |
| GGUF download, 22.9 GB | 4 min 30 s (~85 MB/s mean) |
| rename + load into VRAM + bind `:8080` | 15 s |
| **create → `running`** | **~5 min** |

Served model: `n_ctx 262144`, `n_params 39,785,323,896`, `ftype NVFP4`, 47.8 GiB card.
Generation measured at **204.6 tok/s**; tool calls return proper `tool_calls` with
`finish_reason: "tool_calls"`.

If the image ever lacks `/app/llama-server`, `setup-model.sh` falls back to cloning and
compiling llama.cpp, so a run never depends on the registry being available.

Either way, the first version of this plugin awaited provisioning inside the tool call. The
harness aborted the call around the ten-minute mark, which killed the cleanup path and left
a billing instance behind. Backgrounding the job is what fixes that, not a longer timeout.

## Uninstall

```bash
opencode2 plugin remove opencode-vast-subagents
```

Remove the plugin entry from `opencode.jsonc` and restart OpenCode V2. The plugin never
touches `opencode.jsonc` at runtime.

## Security

- Secrets are read with `Bun.file(...).text()` and passed to child processes via env only;
  never logged, never in tool results, never in error messages.
- `vastai create` returns an `instance_api_key`; it is redacted before any output is
  surfaced.
