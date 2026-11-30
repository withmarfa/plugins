#!/bin/sh
# Compiles the Linux launcher for this machine. The tests, the proof and the
# bundles job call this. The release compiles both Linux architectures itself.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
sh "$root/scripts/release/rust-toolchain.sh"
# shellcheck disable=SC1091
. "$HOME/.cargo/env"
if [ -z "${CARGO_TARGET_DIR:-}" ]; then
  echo "CARGO_TARGET_DIR is not set" >&2
  exit 1
fi
cargo build --locked --release --manifest-path "$root/host/sandbox/Cargo.toml"
