#!/bin/sh
# launcher. A later step adds cargo to PATH.
set -eu
if ! command -v rustc >/dev/null 2>&1 || ! rustc --version | grep -q ' 1.98.1 '; then
  curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain 1.98.1 --profile minimal
fi
# shellcheck disable=SC1091
. "$HOME/.cargo/env"
rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
rustc --version
