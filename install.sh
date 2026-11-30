#!/usr/bin/env bash
# Install the plugin: dependencies, then register it with OpenCode.
#
#   ./install.sh                                  # deps only + instructions
#   ./install.sh git+https://github.com/o/r.git   # deps + register from git
#   ./install.sh /abs/path/to/repo                # local dev: patch config plugins[]
set -euo pipefail
cd "$(dirname "$0")"

npm install --silent
echo "deps installed (@opencode/plugin@2.3.2)"

OC=""
for cand in opencode2 opencode; do
  if command -v "$cand" >/dev/null 2>&1; then
    if "$cand" --version 2>/dev/null | grep -qE 'v?2\.'; then OC="$cand"; break; fi
  fi
done

if [ -z "$OC" ]; then
  echo "No OpenCode v2 binary found on PATH; set OC or install opencode 2.x." >&2
  exit 1
fi

TARGET="${1:-}"
case "$TARGET" in
  "")
    echo "Register with one of:"
    echo "  $OC plugin add git+https://github.com/<owner>/<repo>.git"
    echo "  or add \"$(pwd)\" to the \"plugins\" array in ~/.config/opencode/opencode.jsonc"
    ;;
  git+*|git@*|github:*|http*)
    "$OC" plugin add "$TARGET"
    ;;
  *)
    # Local development path: patch the plugins array in the global config.
    CFG="${OPENCODE_CONFIG:-$HOME/.config/opencode/opencode.jsonc}"
    [ -f "$CFG" ] || { echo "config not found: $CFG" >&2; exit 1; }
    cp -n "$CFG" "$CFG.bak" 2>/dev/null || true
    python3 - "$CFG" "$TARGET" <<'PY'
import json, re, sys
path, target = sys.argv[1], sys.argv[2]
raw = open(path).read()
# Minimal JSONC tolerance: strip // line comments that are not inside strings.
out, i, n, in_str, esc = [], 0, len(raw), False, False
while i < n:
    ch = raw[i]
    if in_str:
        out.append(ch)
        if esc: esc = False
        elif ch == "\\": esc = True
        elif ch == '"': in_str = False
        i += 1; continue
    if ch == '"':
        in_str = True; out.append(ch); i += 1; continue
    if ch == "/" and i + 1 < n and raw[i+1] == "/":
        while i < n and raw[i] != "\n": i += 1
        continue
    out.append(ch); i += 1
data = json.loads("".join(out))
plugins = data.setdefault("plugins", [])
if target not in plugins:
    plugins.append(target)
    open(path, "w").write(json.dumps(data, indent=2) + "\n")
    print("added", target, "to plugins[]")
else:
    print("already present")
PY
    ;;
esac

echo
echo "Next: start a session and select the 'architect' agent."
echo "It calls vast_rent before delegating to 'coder'."
