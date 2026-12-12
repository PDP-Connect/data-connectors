#!/usr/bin/env bash
# One command for the data-connectors conformance kit.
#   conformance/run.sh --suite <pdpp checkout>/packages/conformance-suite --out <new empty dir> [--only <connector>]...
# Reads the published declarations by digest, runs the file-input connectors on synthetic input through the
# Collection Profile run protocol, runs the suite's checks and counts. No live account, no real data.
#
# The suite's one run command (`pdpp-conformance run --launcher --target`, block B1) cannot take this kit yet (it has
# no member for published documents or connector runs, and it refuses a target with no Core role). Until it can, this
# calls a shim that stands in for it, named by CONNECTORS_KIT_SHIM (default ~/.tmp/after-vana/connectors/shim). See
# MEASURED.md, "Contract gaps".
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
shim=${CONNECTORS_KIT_SHIM:-$HOME/.tmp/after-vana/connectors/shim}
[[ -x "$shim/run-kit.sh" ]] || { echo "no shim at $shim (set CONNECTORS_KIT_SHIM)" >&2; exit 70; }
exec "$shim/run-kit.sh" --kit "$here" "$@"
