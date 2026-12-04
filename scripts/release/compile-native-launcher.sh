#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
sh "$root/scripts/release/rust-toolchain.sh"
# shellcheck disable=SC1091
. "$HOME/.cargo/env"
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  echo "CARGO_TARGET_DIR is not set" >&2
  exit 1
fi
# Cargo reads the linker from the .cargo folder here.
cd "$root/host/sandbox"
cargo build --locked --release --target "$(uname -m)-unknown-linux-musl"
