#!/usr/bin/env bash
# vast-llm: provision a local LLM on a vast.ai GPU and wire it into OpenCode.
set -euo pipefail

VASTAI="${VASTAI:-$(command -v vastai 2>/dev/null || echo "$HOME/.local/bin/vastai")}"
VAST_SECRET_FILE="${VAST_SECRET_FILE:-$HOME/.config/vastai/vast_api_key}"
HF_SECRET_FILE="${HF_SECRET_FILE:-$HOME/.config/flint/hf_token}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/vast_ed25519}"
# Dedicated key first; fall back to a pre-existing default key.
[ -f "$SSH_KEY" ] || { [ -f "$HOME/.ssh/id_ed25519" ] && SSH_KEY="$HOME/.ssh/id_ed25519"; }

die() { printf 'provision: %s\n' "$*" >&2; exit 2; }

usage() {
  printf 'Usage: provision.sh --offer-id <ID> | --gpu-name <NAME> --model-repo <ORG/REPO> --gguf-file <FILE> --disk <GB> --label <label> --ctx <N> --yes\n'
  printf '  --offer-id   vast.ai offer id to create the instance from (mutually exclusive with --gpu-name)\n'
  printf '  --gpu-name   GPU name to search offers for, e.g. RTX_PRO_5000\n'
  printf '  --model-repo Hugging Face org/repo of the gated model\n'
  printf '  --gguf-file  file name inside the downloaded model dir\n'
  printf '  --disk       requested disk GB\n'
  printf '  --label      instance label\n'
  printf '  --ctx        context window (default 262144)\n'
  printf '  --image      docker image (default vastai/base-image:cuda-13.4.2-auto)\n'
  printf '  --yes        create the billable instance; required before anything is created\n'
}

OFFER_ID=""
GPU_NAME=""
MODEL_REPO=""
GGUF_FILE=""
DISK=""
LABEL=""
CTX=""
WAIT_SEC=""
IMAGE=""
YES=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --offer-id)
      [ "$#" -ge 2 ] || die "missing value for --offer-id"
      OFFER_ID="$2"
      shift 2
      ;;
    --gpu-name)
      [ "$#" -ge 2 ] || die "missing value for --gpu-name"
      GPU_NAME="$2"
      shift 2
      ;;
    --model-repo)
      [ "$#" -ge 2 ] || die "missing value for --model-repo"
      MODEL_REPO="$2"
      shift 2
      ;;
    --gguf-file)
      [ "$#" -ge 2 ] || die "missing value for --gguf-file"
      GGUF_FILE="$2"
      shift 2
      ;;
    --disk)
      [ "$#" -ge 2 ] || die "missing value for --disk"
      DISK="$2"
      shift 2
      ;;
    --label)
      [ "$#" -ge 2 ] || die "missing value for --label"
      LABEL="$2"
      shift 2
      ;;
    --ctx)
      [ "$#" -ge 2 ] || die "missing value for --ctx"
      CTX="${2:-262144}"
      shift 2
      ;;
    --wait-sec)
      [ "$#" -ge 2 ] || die "missing value for --wait-sec"
      WAIT_SEC="$2"
      shift 2
      ;;
    --image)
      [ "$#" -ge 2 ] || die "missing value for --image"
      IMAGE="$2"
      shift 2
      ;;
    --yes)
      YES=1
      shift
      ;;    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

# provision.sh only creates the instance; weights are handled by setup-model.sh.
[ -n "$DISK" ] || die "missing required argument: --disk"
[ -n "$LABEL" ] || die "missing required argument: --label"
[ -n "$OFFER_ID" ] || [ -n "$GPU_NAME" ] || die "one of --offer-id or --gpu-name is required"
if [ -n "$OFFER_ID" ] && [ -n "$GPU_NAME" ]; then
  die "--offer-id and --gpu-name are mutually exclusive"
fi
CTX="${CTX:-262144}"
WAIT_SEC="${WAIT_SEC:-240}"
IMAGE="${IMAGE:-vastai/base-image:cuda-13.4.2-auto}"
case "$WAIT_SEC" in ''|*[!0-9]*) die "--wait-sec must be numeric" ;; esac

print_plan() {
  printf 'Plan:\n'
  printf '  1. Find a GPU offer (reliability R > 95, lowest dph+, RAM >= 48 GB, disk >= 400 GB available).\n'
  printf '  2. Create the instance on %s with --disk %s.\n' "$IMAGE" "$DISK"
  printf '  3. Authorise SSH with vastai attach ssh.\n'
  printf '  4. Prepare the box: mkdir /workspace, pip install huggingface_hub, clone llama.cpp, cmake build.\n'
  printf '  5. Download weights with hf download.\n'
  printf '  6. Serve with llama-server on 127.0.0.1:8080.\n'
  printf '  7. Wire into OpenCode with wire-opencode.sh (V1 provider shape).\n'
  printf '  8. Verify with verify.sh.\n'
  printf '  9. Keep the ssh tunnel running (ssh -N -p <PORT> -L 8080:127.0.0.1:8080 root@<HOST>).\n'
}

if [ "$YES" -ne 1 ]; then
  print_plan
  printf 'provision: refusing to create anything billable without --yes.\n'
  exit 1
fi

if [ -n "$GPU_NAME" ]; then
  printf 'provision: listing offers for gpu_name=%s\n' "$GPU_NAME"
  "$VASTAI" search offers "gpu_name=$GPU_NAME" -o 'dph+' --limit 5
  die "no offer id given; pick one from the list above and re-run with --offer-id <ID> --yes"
fi

STATE_FILE="${STATE_FILE:-$HOME/.config/opencode/skills/vast-llm/.state}"
rm -f "$STATE_FILE"

CREATE_OUTPUT="$("$VASTAI" create instance "$OFFER_ID" \
  --image "$IMAGE" \
  --disk "$DISK" \
  --ssh --direct \
  --label "$LABEL" \
  --cancel-unavail 2>&1)"
# Print the create output with the instance API key redacted: it is a secret.
printf '%s\n' "$CREATE_OUTPUT" | sed -E "s/(instance_api_key'?:?[[:space:]]*')[^']*/\1<redacted>/g"

# The CLI returns {'new_contract': <numeric id>, ...} -- NOT a uuid.
INSTANCE_ID="$(printf '%s\n' "$CREATE_OUTPUT" | grep -oE "new_contract'?:?[[:space:]]*[0-9]+" | grep -oE '[0-9]+$' | head -n 1 || true)"
if [ -z "$INSTANCE_ID" ]; then
  die "could not parse new_contract from create output; run: vastai show instances --raw"
fi

# Write the id immediately: if a later step fails, the caller still knows what to
# destroy so a slow host cannot leave a billing instance behind.
STATE_FILE="${STATE_FILE:-$HOME/.config/opencode/skills/vast-llm/.state}"
printf 'INSTANCE_ID=%s\n' "$INSTANCE_ID" > "$STATE_FILE"
chmod 600 "$STATE_FILE"

"$VASTAI" attach ssh "$INSTANCE_ID" "$(cat "${SSH_KEY}.pub")"

RAW="$("$VASTAI" show instance "$INSTANCE_ID" --raw)"
SSH_HOST="$(printf '%s' "$RAW" | grep -oE '"ssh_host"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed -e 's/.*:[[:space:]]*"//' -e 's/"$//' || true)"
SSH_PORT="$(printf '%s' "$RAW" | grep -oE '"ssh_port"[[:space:]]*:[[:space:]]*[0-9]+' | head -n 1 | grep -oE '[0-9]+' || true)"

# A fresh instance spends 60-120 s in "loading" before sshd answers, so poll for
# several minutes and re-read the endpoint each time (it can change while booting).
# Bound by wall clock, not iteration count: each attempt can spend ConnectTimeout
# seconds plus the sleep, so counting iterations silently multiplied the real wait.
DEADLINE=$(( $(date +%s) + WAIT_SEC ))
SSH_OUT=""
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  # Re-read every tick: the endpoint can change while booting, and the instance can
  # die. A host that stops its own container will never answer SSH, so waiting out
  # the full deadline there only burns time.
  RAW="$("$VASTAI" show instance "$INSTANCE_ID" --raw 2>/dev/null || true)"
  ACTUAL="$(printf '%s' "$RAW" | grep -oE '"actual_status"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed -e 's/.*"[[:space:]]*:[[:space:]]*"//' -e 's/"$//' || true)"
  STATUS_MSG="$(printf '%s' "$RAW" | sed -n 's/.*"status_msg"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true)"
  SSH_HOST="$(printf '%s' "$RAW" | grep -oE '"ssh_host"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1 | sed -e 's/.*:[[:space:]]*"//' -e 's/"$//' || true)"
  SSH_PORT="$(printf '%s' "$RAW" | grep -oE '"ssh_port"[[:space:]]*:[[:space:]]*[0-9]+' | head -n 1 | grep -oE '[0-9]+' || true)"

  # A host whose registry mirror cannot pull the image stays in "loading" forever while
  # its status line says [ERROR]. Waiting out the SSH deadline there is pure waste.
  case "$STATUS_MSG" in
    *"[ERROR]"*|*"not authorized"*|*"未获授权"*|*"pull access denied"*|*"manifest unknown"*|*"no such host"*)
      die "instance ${INSTANCE_ID} cannot start: ${STATUS_MSG}"
      ;;
  esac

  case "$ACTUAL" in
    exited|stopped|failed|error)
      die "instance ${INSTANCE_ID} reached actual_status=${ACTUAL} during boot; not waiting ${WAIT_SEC}s for a host that has already given up"
      ;;
  esac

  if [ -n "$SSH_HOST" ] && [ -n "$SSH_PORT" ]; then
    SSH_OUT="$(ssh -i "$SSH_KEY" -p "$SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=8 "root@${SSH_HOST}" 'echo SSH_OK' 2>/dev/null || true)"
    if printf '%s' "$SSH_OUT" | grep -q SSH_OK; then
      break
    fi
  fi
  sleep 3
done

if ! printf '%s' "$SSH_OUT" | grep -q SSH_OK; then
  die "ssh did not answer on ${SSH_HOST:-?}:${SSH_PORT:-?} after ${WAIT_SEC}s; instance ${INSTANCE_ID} is still billing - stop or destroy it"
fi

DPH_TOTAL="$(printf '%s' "$RAW" | grep -oE '"dph_total"[[:space:]]*:[[:space:]]*[0-9.]+' | head -n 1 | grep -oE '[0-9.]+' || true)"
printf 'Burn rate: %s USD/hour (dph_total)\n' "$DPH_TOTAL"

# Hand the coordinates to the next stage. Contains no secrets.
STATE_FILE="${STATE_FILE:-$HOME/.config/opencode/skills/vast-llm/.state}"
printf 'INSTANCE_ID=%s\nSSH_HOST=%s\nSSH_PORT=%s\nDPH_TOTAL=%s\n' \
  "$INSTANCE_ID" "$SSH_HOST" "$SSH_PORT" "$DPH_TOTAL" > "$STATE_FILE"
chmod 600 "$STATE_FILE"

printf 'provision: instance %s is up. Next: scripts/setup-model.sh, then scripts/wire-opencode.sh, then scripts/verify.sh.\n' "$INSTANCE_ID"
