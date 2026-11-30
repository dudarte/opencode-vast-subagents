#!/usr/bin/env bash
# vast-llm: build llama.cpp, download the GGUF, and serve it on 127.0.0.1.
# Reads SSH coordinates from .state (written by provision.sh).
set -euo pipefail

STATE_FILE="${STATE_FILE:-$HOME/.config/opencode/skills/vast-llm/.state}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
HF_SECRET_FILE="${HF_SECRET_FILE:-$HOME/.config/flint/hf_token}"
ARCH="${ARCH:-120}"
PORT="${PORT:-8080}"
CTX="${CTX:-262144}"
NAME="${NAME:-flint}"
MODEL_REPO=""
GGUF_FILE=""
MODEL_DIR=""

die() { printf 'setup-model: %s\n' "$*" >&2; exit 2; }

usage() {
  printf 'Usage: setup-model.sh --model-repo <ORG/REPO> --gguf-file <FILE> [--ctx N] [--port N] [--name N] [--arch 120]\n'
  printf '  --model-repo   Hugging Face repo containing the GGUF (required)\n'
  printf '  --gguf-file    file name of the GGUF inside the repo (required)\n'
  printf '  --ctx          context window passed to llama-server (default 262144)\n'
  printf '  --port         port to serve on, bound to 127.0.0.1 (default 8080)\n'
  printf '  --name         model alias (default flint)\n'
  printf '  --arch         CUDA compute capability for the build (default 120 = Blackwell)\n'
  printf '  --model-dir    absolute dir on the instance for the weights (default /workspace/<org>_<repo>)\n'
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

# Values are interpolated into a remote script: validate them first.
printf '%s' "$MODEL_REPO" | grep -qE '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' || die "invalid --model-repo"
printf '%s' "$GGUF_FILE"  | grep -qE '^[A-Za-z0-9_.-]+\.gguf$'                 || die "invalid --gguf-file"
printf '%s' "$NAME"       | grep -qE '^[A-Za-z0-9_-]+$'                        || die "invalid --name"
case "$CTX$PORT$ARCH" in ''|*[!0-9]*) die "ctx/port/arch must be numeric" ;; esac
[ -s "$HF_SECRET_FILE" ] || die "missing HF token file: $HF_SECRET_FILE"

SSH=(ssh -i "$SSH_KEY" -p "$SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=no
     -o UserKnownHostsFile=/dev/null "root@${SSH_HOST}")
[ -n "$MODEL_DIR" ] || MODEL_DIR="/workspace/$(printf '%s' "$MODEL_REPO" | tr '/' '_')"
case "$MODEL_DIR" in /workspace/*) : ;; *) die "--model-dir must be an absolute path under /workspace" ;; esac

printf 'setup-model: sending token to the instance (value never printed)\n'
"${SSH[@]}" 'umask 077; cat > /root/.hf_token' < "$HF_SECRET_FILE"

printf 'setup-model: building llama.cpp and downloading weights in parallel (~10-20 min)\n'
"${SSH[@]}" "MODEL_REPO='$MODEL_REPO' MODEL_DIR='$MODEL_DIR' GGUF_FILE='$GGUF_FILE' ARCH='$ARCH' CTX='$CTX' PORT='$PORT' NAME='$NAME' bash -s" <<'REMOTE'
set -euo pipefail
mkdir -p /workspace

command -v hf >/dev/null 2>&1 || command -v huggingface-cli >/dev/null 2>&1 || \
  { pip install -q -U huggingface_hub 2>/dev/null || pip install --break-system-packages -q -U huggingface_hub; }

[ -d /workspace/llama.cpp ] || git clone --depth 1 https://github.com/ggml-org/llama.cpp /workspace/llama.cpp

if [ ! -x /workspace/llama.cpp/build/bin/llama-server ]; then
  ( cmake -B /workspace/llama.cpp/build -S /workspace/llama.cpp \
      -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES="$ARCH" -DLLAMA_CURL=OFF \
    && cmake --build /workspace/llama.cpp/build -j "$(nproc)" --target llama-server \
  ) > /workspace/build.log 2>&1 &
  BUILD_PID=$!
else
  BUILD_PID=""
fi

if [ ! -f "$MODEL_DIR/$GGUF_FILE" ]; then
  if command -v hf >/dev/null 2>&1; then CLI=hf; else CLI=huggingface-cli; fi
  ( HF_TOKEN="$(cat /root/.hf_token)" "$CLI" download "$MODEL_REPO" --local-dir "$MODEL_DIR" ) \
    > /workspace/dl.log 2>&1 &
  DL_PID=$!
else
  DL_PID=""
fi

for p in $BUILD_PID $DL_PID; do [ -n "$p" ] && wait "$p"; done

[ -x /workspace/llama.cpp/build/bin/llama-server ] || { echo "build failed; see /workspace/build.log" >&2; exit 1; }
[ -f "$MODEL_DIR/$GGUF_FILE" ] || { echo "download failed; see /workspace/dl.log" >&2; exit 1; }

cat > /workspace/serve.sh <<SERVE
#!/bin/bash
pkill -f llama-server 2>/dev/null; sleep 2
nohup /workspace/llama.cpp/build/bin/llama-server \\
  -m '$MODEL_DIR/$GGUF_FILE' --alias '$NAME' \\
  -ngl all -c '$CTX' -np 1 -fa on -ctk f16 -ctv f16 --jinja \\
  --temp 1 --top-p 0.95 --top-k 20 --min-p 0 \\
  --host 127.0.0.1 --port '$PORT' > /workspace/server.log 2>&1 &
SERVE
chmod +x /workspace/serve.sh
/workspace/serve.sh

for _ in $(seq 1 300); do
  if curl -sf "http://127.0.0.1:$PORT/v1/models" >/dev/null 2>&1; then
    echo "setup-model: serving on 127.0.0.1:$PORT"
    nvidia-smi --query-gpu=memory.used --format=csv,noheader
    exit 0
  fi
  sleep 2
done
echo "server did not answer on :$PORT; see /workspace/server.log" >&2
exit 1
REMOTE
