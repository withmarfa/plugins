#!/bin/sh
# The version and the repository are written in when the release is built, so
# a script fetched from releases/latest never downloads another tag's files.
# Nothing is installed until GitHub's attestation proves that this
# repository's release workflow built the archive at this version's tag,
# checked with the GitHub CLI or cosign against the bundle the release
# publishes. MARFA_CONNECTOR_HOST_RELEASE_BASE replaces the download address,
# for tests only: the archive and the bundle then both come from it.
set -eu

VERSION=@VERSION@
REPOSITORY=@REPOSITORY@
BASE="${MARFA_CONNECTOR_HOST_RELEASE_BASE:-https://github.com/${REPOSITORY}/releases/download/v${VERSION}}"

fail() {
  printf '%s\n' "marfa-connector-host: $1" >&2
  exit 1
}

if [ $# -lt 1 ] || [ -z "$1" ]; then
  fail "Give the one-time link from \`marfa hosts add\`. The command is: curl -fsSL https://github.com/${REPOSITORY}/releases/latest/download/install-host.sh | sh -s -- '<link>'"
fi
link=$1
shift

if ! command -v curl >/dev/null 2>&1; then
  fail "curl is not installed."
fi

sys=$(uname -s)
mach=$(uname -m)
case "$sys:$mach" in
  Darwin:arm64) platform=darwin-arm64 ;;
  Darwin:x86_64) platform=darwin-x64 ;;
  Linux:x86_64) platform=linux-x64 ;;
  Linux:aarch64 | Linux:arm64) platform=linux-arm64 ;;
  *) fail "This system (${sys} ${mach}) has no connector host build." ;;
esac

archive="marfa-connector-host-${VERSION}-${platform}.tar.gz"
proof=attestation.sigstore.json
tag="v${VERSION}"
issuer="https://token.actions.githubusercontent.com"
identity="https://github.com/${REPOSITORY}/.github/workflows/release.yml@refs/tags/${tag}"

# An older gh has no `attestation` command, and an older cosign cannot read GitHub's bundles.
gh_can_check() {
  command -v gh >/dev/null 2>&1 || return 1
  help=$(gh attestation verify --help 2>&1) || return 1
  for flag in --bundle --repo --cert-identity --cert-oidc-issuer --source-ref --deny-self-hosted-runners; do
    case "$help" in *"$flag"*) ;; *) return 1 ;; esac
  done
  [ -n "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ] || gh auth token >/dev/null 2>&1
}

cosign_can_check() {
  command -v cosign >/dev/null 2>&1 || return 1
  help=$(cosign verify-blob-attestation --help 2>&1) || return 1
  case "$help" in *--certificate-github-workflow-trigger*) ;; *) return 1 ;; esac
  newer=
  case "$help" in *--new-bundle-format*) newer=--new-bundle-format ;; esac
  if [ -z "$newer" ]; then
    # cosign 3 reads the new bundle format without the flag.
    major=$(cosign version 2>&1 | sed -n 's/^GitVersion:[[:space:]]*v\{0,1\}\([0-9]\{1,\}\).*/\1/p' | head -n 1)
    [ "${major:-0}" -ge 3 ] || return 1
  fi
}

tool=
if gh_can_check; then
  tool=gh
elif cosign_can_check; then
  tool=cosign
fi
if [ -z "$tool" ]; then
  fail "This machine can't check who built release ${VERSION}: it needs the GitHub CLI, 2.68 or later and signed in, or a recent cosign. Install the GitHub CLI from https://cli.github.com and run \`gh auth login\`, or install cosign from https://docs.sigstore.dev/cosign/system_config/installation/, then run this again. Nothing was installed. The link was not used."
fi

if [ -n "${MARFA_CONNECTOR_HOST_HOME:-}" ]; then
  root=$MARFA_CONNECTOR_HOST_HOME
elif [ "$sys" = Darwin ]; then
  root="$HOME/Library/Application Support/Marfa/Connector Host"
else
  data=${XDG_DATA_HOME:-}
  case $data in
    /*) root="$data/marfa/connector-host" ;;
    *) root="$HOME/.local/share/marfa/connector-host" ;;
  esac
fi

work=$(mktemp -d)
stage=
trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT

status=$(curl -sSL -o "$work/$proof" -w '%{http_code}' "$BASE/$proof" 2>"$work/proof.log") ||
  fail "Could not download ${proof}, the proof of who built release ${VERSION}: $(tr '\n' ' ' <"$work/proof.log")Nothing was installed. The link was not used."
case "$status" in
  200) ;;
  # curl reports 000 for the file:// address the script's tests use.
  000) case "$BASE" in file://*) ;; *) fail "GitHub answered ${status} when asked for ${proof}. Nothing was installed. The link was not used." ;; esac ;;
  404) fail "Release ${VERSION} has no proof of who built it (${proof}). Nothing was installed. The link was not used." ;;
  *) fail "GitHub answered ${status} when asked for ${proof}. Nothing was installed. The link was not used." ;;
esac
[ -s "$work/$proof" ] || fail "${proof} of release ${VERSION} is empty. Nothing was installed. The link was not used."

if ! curl -fsSL "$BASE/$archive" -o "$work/$archive"; then
  fail "Could not download ${archive}. Nothing was installed."
fi

case $tool in
  gh)
    gh attestation verify "$work/$archive" --bundle "$work/$proof" --repo "$REPOSITORY" \
      --cert-identity "$identity" --cert-oidc-issuer "$issuer" \
      --source-ref "refs/tags/$tag" --deny-self-hosted-runners >"$work/proof.log" 2>&1 ||
      checked=no
    ;;
  cosign)
    # shellcheck disable=SC2086
    cosign verify-blob-attestation --bundle "$work/$proof" $newer \
      --type slsaprovenance1 \
      --certificate-oidc-issuer "$issuer" \
      --certificate-identity "$identity" \
      --certificate-github-workflow-repository "$REPOSITORY" \
      --certificate-github-workflow-trigger push \
      "$work/$archive" >"$work/proof.log" 2>&1 ||
      checked=no
    ;;
esac
if [ "${checked:-}" = no ]; then
  fail "GitHub's proof that ${REPOSITORY}'s release workflow built ${archive} does not hold, checked with ${tool}: $(tail -n 3 "$work/proof.log" | tr '\n' ' ')Nothing was installed. The link was not used."
fi

# The copy is unpacked into a folder of its own, and the host it holds puts
# itself in place under the update lock, so this never meets another update.
mkdir -p "$root/versions"
stage=$(mktemp -d "$root/versions/.stage-$$-XXXXXX")
if ! tar -xzf "$work/$archive" -C "$stage" --strip-components=1; then
  fail "Could not unpack ${archive}. Nothing was installed."
fi
for part in bin/marfa-connector-host lib/node lib/host.mjs; do
  if [ ! -f "$stage/$part" ]; then
    fail "${archive} has no ${part}. Nothing was installed."
  fi
done
if [ "$(uname -s)" = Linux ] && [ ! -f "$stage/lib/sandbox" ]; then
  fail "${archive} has no lib/sandbox. Nothing was installed."
fi
# The Node the archive carries links system libraries that minimal images lack.
if ! "$stage/lib/node" --version >/dev/null 2>"$work/node.err"; then
  library=$(sed -n 's/.*error while loading shared libraries: \([^:]*\):.*/\1/p' "$work/node.err")
  if [ -z "$library" ]; then
    fail "The Node in ${archive} cannot start here: $(cat "$work/node.err") Nothing was installed. The link was not used."
  fi
  case $library in
    libatomic.so.1) hint=" On Debian and Ubuntu: apt-get install libatomic1" ;;
    libstdc++.so.6) hint=" On Debian and Ubuntu: apt-get install libstdc++6" ;;
    libgcc_s.so.1) hint=" On Debian and Ubuntu: apt-get install libgcc-s1" ;;
    *) hint="" ;;
  esac
  fail "The Node in ${archive} needs the system library ${library}.${hint} Install it, then run this again. Nothing was installed. The link was not used."
fi
if ! "$stage/bin/marfa-connector-host" activate "$VERSION"; then
  fail "Could not put ${VERSION} in place."
fi
mkdir -p "$HOME/.local/bin"
ln -sfn "$root/current/bin/marfa-connector-host" "$HOME/.local/bin/marfa-connector-host"

rm -rf "$work"
trap - EXIT
exec "$HOME/.local/bin/marfa-connector-host" install "$link" "$@"
