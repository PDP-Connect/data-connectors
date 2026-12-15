#!/usr/bin/env bash
# conformance/run.sh --suite <pdpp checkout>/packages/conformance-suite --out <empty dir> [--only <connector>...]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
pin=540ebfcb4a891626907f98826dfe90ea73a12a21
if [[ ${1:-} != --suite || $# -lt 2 ]]; then
  echo "Usage: conformance/run.sh --suite <pdpp checkout>/packages/conformance-suite --out <empty dir> [--only <connector> ...]" >&2
  exit 64
fi
suite=$(cd "$2" && pwd -P)
shift 2
root=$(git -C "$suite" rev-parse --show-toplevel)
actual=$(git -C "$suite" rev-parse HEAD)
if [[ "$suite" != "$root/packages/conformance-suite" || "$actual" != "$pin" ]]; then
  echo "Use packages/conformance-suite from PDP-Connect/pdpp at $pin (found $actual)" >&2
  exit 65
fi
if ! git -C "$root" diff --quiet HEAD --; then
  echo "The pinned suite checkout has local changes" >&2
  exit 65
fi
exec "$suite/scripts/connectors-intake/run.sh" "$@" --kit "$here"
