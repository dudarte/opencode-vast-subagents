#!/usr/bin/env bash
# vast-llm: fetch the GGUF and serve it on 127.0.0.1.
#
# Prebuilt-first: the llama.cpp images from ghcr.io/ggml-org ship /app/llama-server, so
# the ~10 minute cmake build is skipped. The build remains a fallback for images without
# it.
#
# All remote work runs detached in /workspace/bootstrap.sh and reports through marker
# files. This script only polls. An SSH drop therefore costs nothing: the download keeps
# going and the next poll reconnects.
set -euo pipefail

STATE_FILE="${STATE_FILE:-$HOME/.config/opencode/skills/vast-llm/.state}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/vast_ed25519}"
# Dedicated key first; fall back to a pre-existing default key.
[ -f "$SSH_KEY" ] || { [ -f "$HOME/.ssh/id_ed25519" ] && SSH_KEY="$HOME/.ssh/id_ed25519"; }
HF_SECRET_FILE="${HF_SECRET_FILE:-$HOME/.config/flint/hf_token}"
ARCH="${ARCH:-120}"
PORT="${PORT:-8080}"
CTX="${CTX:-262144}"
NAME="${NAME:-flint}"
MODEL_REPO=""
GGUF_FILE=""
MODEL_DIR=""
SERVER_BIN=""
TIMEOUT="${TIMEOUT:-1200}"

die() { printf 'setup-model: %s\n' "$*" >&2; exit 2; }

usage() {
  printf 'Usage: setup-model.sh --model-repo <ORG/REPO> --gguf-file <FILE> [--ctx N] [--port N] [--name N] [--arch 120] [--server-bin PATH]\n'
  printf '  --model-repo   Hugging Face repo containing the GGUF (required)\n'
  printf '  --gguf-file    file name of the GGUF inside the repo (required)\n'
  printf '  --ctx          context window passed to llama-server (default 262144)\n'
  printf '  --port         port to serve on, bound to 127.0.0.1 (default 8080)\n'
  printf '  --name         model alias (default flint)\n'
  printf '  --arch         CUDA compute capability for the fallback build (default 120)\n'
  printf '  --model-dir    absolute dir on the instance for the weights (default /workspace/<org>_<repo>)\n'
  printf '  --server-bin   prebuilt llama-server path; auto-detected at /app/llama-server\n'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --model-repo) [ "$#" -ge 2 ] || die "missing value"; MODEL_REPO="$2"; shift 2 ;;
    --gguf-file)  [ "$#" -ge 2 ] || die "missing value"; GGUF_FILE="$2"; shift 2 ;;
    --ctx)        [ "$#" -ge 2 ] || die "missing value"; CTX="$2"; shift 2 ;;
    --port)       [ "$#" -ge 2 ] || die "missing value"; PORT="$2"; shift 2 ;;
    --name)       [ "$#" -ge 2 ] || die "missing value"; NAME="$2"; shift 2 ;;
    --arch)       [ "$#" -ge 2 ] || die "missing value"; ARCH="$2"; shift 2 ;;
    --model-dir)  [ "$#" -ge 2 ] || die "missing value"; MODEL_DIR="$2"; shift 2 ;;
    --server-bin) [ "$#" -ge 2 ] || die "missing value"; SERVER_BIN="$2"; shift 2 ;;
    -h|--help)    usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ -n "$MODEL_REPO" ] || die "missing required argument: --model-repo"
[ -n "$GGUF_FILE" ] || die "missing required argument: --gguf-file"
[ -f "$STATE_FILE" ] || die "no state file at $STATE_FILE; run provision.sh first"
# shellcheck disable=SC1090
. "$STATE_FILE"
: "${SSH_HOST:?state file missing SSH_HOST}"
: "${SSH_PORT:?state file missing SSH_PORT}"

printf '%s' "$MODEL_REPO" | grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || die "invalid --model-repo"
printf '%s' "$GGUF_FILE"  | grep -qE '^[A-Za-z0-9_.-]+\.gguf$'                 || die "invalid --gguf-file"
printf '%s' "$NAME"       | grep -qE '^[A-Za-z0-9_-]+$'                        || die "invalid --name"
case "$CTX$PORT$ARCH" in ''|*[!0-9]*) die "ctx/port/arch must be numeric" ;; esac
if [ -n "$SERVER_BIN" ]; then
  case "$SERVER_BIN" in /*) : ;; *) die "--server-bin must be an absolute path" ;; esac
fi
[ -s "$HF_SECRET_FILE" ] || die "missing HF token file: $HF_SECRET_FILE"
[ -n "$MODEL_DIR" ] || MODEL_DIR="/workspace/$(printf '%s' "$MODEL_REPO" | tr '/' '_')"
case "$MODEL_DIR" in /workspace/*) : ;; *) die "--model-dir must be an absolute path under /workspace" ;; esac

# A dropped connection must not fail the run. Keep the connection alive and retry the
# poll instead of propagating ssh's exit status.
SSH_OPTS=(-i "$SSH_KEY" -p "$SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no
          -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10
          -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o TCPKeepAlive=yes)

remote() {
  local script="$1"
  local attempt
  for attempt in 1 2 3; do
    if ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" "$script"; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# For uploads. Deliberately single-shot: a retry would resend an already-consumed
# stdin and write an empty file, which looks like success.
remote_upload() {
  ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" "$1"
}

printf 'setup-model: sending token to the instance (value never printed)\n'
remote_upload 'umask 077; cat > /root/.hf_token' < "$HF_SECRET_FILE" || die "could not copy the token to the instance"

# Parameters for the remote bootstrap. %q keeps values quoted, so nothing is re-split.
remote 'mkdir -p /workspace && cat > /workspace/bootstrap.env' <<ENV
MODEL_REPO=$(printf '%q' "$MODEL_REPO")
MODEL_DIR=$(printf '%q' "$MODEL_DIR")
GGUF_FILE=$(printf '%q' "$GGUF_FILE")
ARCH=$(printf '%q' "$ARCH")
CTX=$(printf '%q' "$CTX")
PORT=$(printf '%q' "$PORT")
NAME=$(printf '%q' "$NAME")
SERVER_BIN=$(printf '%q' "$SERVER_BIN")
ENV

# An env file that did not arrive would fail later with a confusing message; check now.
remote '[ -s /workspace/bootstrap.env ]' || die "bootstrap.env did not arrive on the instance"

remote 'cat > /workspace/bootstrap.sh' <<'BOOTSTRAP'
#!/bin/bash
# Detached worker: no session, no tty, progress reported through marker files.
set -uo pipefail
# shellcheck disable=SC1091
. /workspace/bootstrap.env

exec >> /workspace/setup.log 2>&1
rm -f /workspace/.serving /workspace/.failed

fail() {
  echo "FAILED: $*"
  printf '%s\n' "$*" > /workspace/.failed
  exit 1
}

# GGML_BACKEND_DL builds load their impl libraries from /app, which is not on the
# default search path. Without this the prebuilt binary dies on libllama-server-impl.so.
export LD_LIBRARY_PATH="/app:${LD_LIBRARY_PATH:-}"

mkdir -p /workspace "$MODEL_DIR"

BIN="$SERVER_BIN"
if [ -z "$BIN" ] && [ -x /app/llama-server ]; then
  BIN=/app/llama-server
fi
if [ -z "$BIN" ]; then
  echo "server: no prebuilt llama-server; compiling (about 10 minutes)"
  BIN=/workspace/llama.cpp/build/bin/llama-server
  if [ ! -x "$BIN" ]; then
    [ -d /workspace/llama.cpp ] || git clone --depth 1 https://github.com/ggml-org/llama.cpp /workspace/llama.cpp \
      || fail "git clone failed"
    cmake -B /workspace/llama.cpp/build -S /workspace/llama.cpp \
      -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$ARCH" -DLLAMA_CURL=OFF \
      || fail "cmake configure failed"
    cmake --build /workspace/llama.cpp/build -j "$(nproc)" --target llama-server \
      || fail "cmake build failed"
  fi
else
  echo "server: using prebuilt $BIN"
fi

# Verify the binary can actually start before spending time on 23 GB of weights.
# --help as a second probe: not every build accepts --version.
if ! "$BIN" --version >/dev/null 2>&1 && ! "$BIN" --help >/dev/null 2>&1; then
  fail "server cannot start: $("$BIN" --version 2>&1 | head -2 | tr '\n' ' ')"
fi

if [ ! -s "$MODEL_DIR/$GGUF_FILE" ]; then
  URL="https://huggingface.co/$MODEL_REPO/resolve/main/$GGUF_FILE"
  PART="$MODEL_DIR/$GGUF_FILE.part"
  # Header in a private curl config, not on the command line: keeps the token out of ps.
  AUTH=""
  if [ -s /root/.hf_token ]; then
    umask 077
    printf 'header = "Authorization: Bearer %s"\n' "$(cat /root/.hf_token)" > /root/.hf_curl.conf
    AUTH="-K /root/.hf_curl.conf"
  fi
  echo "download: $URL"
  curl -fL --retry 5 --retry-delay 2 -C - $AUTH -o "$PART" "$URL" || fail "weight download failed"
  mv "$PART" "$MODEL_DIR/$GGUF_FILE"
fi
[ -s "$MODEL_DIR/$GGUF_FILE" ] || fail "weights missing after download"

pkill -f llama-server 2>/dev/null
sleep 2
nohup "$BIN" \
  -m "$MODEL_DIR/$GGUF_FILE" --alias "$NAME" \
  -ngl all -c "$CTX" -np 1 -fa on -ctk f16 -ctv f16 --jinja \
  --temp 1 --top-p 0.95 --top-k 20 --min-p 0 \
  --host 127.0.0.1 --port "$PORT" > /workspace/server.log 2>&1 &
echo "server: pid $!"

for _ in $(seq 1 300); do
  if curl -sf "http://127.0.0.1:$PORT/v1/models" >/dev/null 2>&1; then
    nvidia-smi --query-gpu=memory.used --format=csv,noheader
    touch /workspace/.serving
    exit 0
  fi
  sleep 2
done
fail "server did not answer on :$PORT"
BOOTSTRAP

printf 'setup-model: starting detached worker\n'
remote 'chmod +x /workspace/bootstrap.sh; rm -f /workspace/setup.log; setsid nohup /workspace/bootstrap.sh </dev/null >/dev/null 2>&1 & echo started' \
  || die "could not start the worker on the instance"

DEADLINE=$(( $(date +%s) + TIMEOUT ))
STATE="running"
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  STATE=$(ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" \
    'if [ -f /workspace/.serving ]; then echo serving; elif [ -f /workspace/.failed ]; then echo failed; else echo running; fi' \
    2>/dev/null || echo unreachable)
  case "$STATE" in
    serving|failed) break ;;
  esac
  sleep 5
done

case "$STATE" in
  serving)
    printf 'setup-model: serving on 127.0.0.1:%s\n' "$PORT"
    ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" 'nvidia-smi --query-gpu=memory.used --format=csv,noheader' 2>/dev/null || true
    exit 0
    ;;
  failed)
    {
      printf 'setup-model: remote worker failed\n'
      ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" 'tail -20 /workspace/setup.log' 2>/dev/null || true
    } >&2
    exit 1
    ;;
  *)
    printf 'setup-model: timed out after %ss (last poll: %s)\n' "$TIMEOUT" "$STATE" >&2
    ssh "${SSH_OPTS[@]}" "root@${SSH_HOST}" 'tail -20 /workspace/setup.log' 2>&1 || true
    exit 1
    ;;
esac
