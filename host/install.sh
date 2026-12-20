#!/bin/sh
# Installs the connector host and links this machine to a Marfa:
#
#   curl -fsSL https://raw.githubusercontent.com/withmarfa/plugins/main/host/install.sh | sh -s -- '<link>'
#
# With --update in place of the link, it updates the host installed here and
# keeps its link, keys and service.
#
#   MARFA_CONNECTOR_HOST_VERSION           a release such as 0.0.42; the newest when not set
#   MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256  the SHA-256 of the release's checksums.txt, from
#                                          a caller that checked the release's attestation itself
#
# The script is served from the default branch for curl | sh, and published
# with each release as install-host.sh, where the release's attestation names
# it, for an app that checks the attestation itself. Nothing is installed until
# GitHub's attestation proves that this repository's release workflow built the
# archive at the release's tag, checked with the GitHub CLI or cosign against
# the release's attestation.sigstore.json; or, with
# MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256, until the release's checksums.txt has
# that SHA-256 and lists the archive's.
# MARFA_CONNECTOR_HOST_ORIGIN replaces https://github.com, for tests only.
set -eu

REPOSITORY=withmarfa/plugins
ORIGIN="${MARFA_CONNECTOR_HOST_ORIGIN:-https://github.com}"
SCRIPT="curl -fsSL https://raw.githubusercontent.com/${REPOSITORY}/main/host/install.sh"

fail() {
  printf '%s\n' "marfa-connector-host: $1" >&2
  exit 1
}

if [ "${1:-}" = --update ]; then
  mode=update
  shift
  nothing="Nothing was changed."
  [ $# -eq 0 ] || fail "--update takes nothing after it. ${nothing}"
elif [ $# -lt 1 ] || [ -z "$1" ]; then
  fail "Give the one-time link from \`marfa hosts add\`. The command is: ${SCRIPT} | sh -s -- '<link>'. To update the host installed here and keep its link, run: ${SCRIPT} | sh -s -- --update"
else
  mode=install
  link=$1
  shift
  nothing="Nothing was installed. The link was not used."
fi

is_sha256() {
  case $1 in *[!0123456789abcdef]*) return 1 ;; esac
  [ ${#1} -eq 64 ]
}

vouched=${MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256:-}
if [ -n "$vouched" ] && ! is_sha256 "$vouched"; then
  fail "MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256 must be the SHA-256 of the release's checksums.txt, 64 lowercase hexadecimal digits. ${nothing}"
fi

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

if [ "$mode" = update ] && [ ! -L "$root/current" ]; then
  fail "No connector host is installed in ${root}. Install one with the one-time link from \`marfa hosts add\`: ${SCRIPT} | sh -s -- '<link>'. ${nothing}"
fi

gh_flags="--bundle --repo --cert-identity --cert-oidc-issuer --source-ref --deny-self-hosted-runners"
unusable=

# An older gh has no `attestation` command or lacks a flag the check needs; with --bundle it needs no sign-in.
gh_can_check() {
  command -v gh >/dev/null 2>&1 || return 1
  found=$(gh --version 2>/dev/null | sed -n 's/^gh version \([0-9][0-9.]*\).*/\1/p' | head -n 1)
  found="gh ${found:-of an unknown version}"
  if ! help=$(gh attestation verify --help 2>&1); then
    unusable="${unusable} The GitHub CLI here, ${found}, has no \`gh attestation verify\`; the check needs 2.68 or later."
    return 1
  fi
  for flag in $gh_flags; do
    case "$help" in
      *"$flag"*) ;;
      *)
        unusable="${unusable} The GitHub CLI here, ${found}, has no ${flag} for \`gh attestation verify\`; the check needs 2.68 or later."
        return 1
        ;;
    esac
  done
}

# cosign reads GitHub's bundles from 2.4.0, with --new-bundle-format before 3.
cosign_can_check() {
  command -v cosign >/dev/null 2>&1 || return 1
  found=$(cosign version 2>&1 | sed -n 's/^GitVersion:[[:space:]]*\([^[:space:]]*\).*/\1/p' | head -n 1)
  too_old="${unusable} cosign here, ${found:-of an unknown version}, can't read GitHub's bundles; the check needs 2.4.0 or later."
  help=$(cosign verify-blob-attestation --help 2>&1) || {
    unusable=$too_old
    return 1
  }
  case "$help" in
    *--certificate-github-workflow-trigger*) ;;
    *)
      unusable=$too_old
      return 1
      ;;
  esac
  newer=
  case "$help" in *--new-bundle-format*) newer=--new-bundle-format ;; esac
  if [ -z "$newer" ]; then
    major=$(printf '%s\n' "$found" | sed -n 's/^v\{0,1\}\([0-9]\{1,\}\).*/\1/p')
    [ "${major:-0}" -ge 3 ] || {
      unusable=$too_old
      return 1
    }
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum <"$1" | cut -d' ' -f1
  else
    shasum -a 256 <"$1" | cut -d' ' -f1
  fi
}

if [ -n "$vouched" ]; then
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 ||
    fail "Neither sha256sum nor shasum is installed, so the release's checksums can't be checked. ${nothing}"
elif gh_can_check; then
  tool=gh
elif cosign_can_check; then
  tool=cosign
else
  fail "This machine can't check who built the connector host's releases.${unusable} Install the GitHub CLI, 2.68 or later, from https://cli.github.com, or cosign, 2.4.0 or later, from https://docs.sigstore.dev/cosign/system_config/installation/, then run this again. ${nothing}"
fi

work=$(mktemp -d)
stage=
trap 'rm -rf "$work" ${stage:+"$stage"}' EXIT

version=${MARFA_CONNECTOR_HOST_VERSION:-}
if [ -z "$version" ]; then
  newest=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$ORIGIN/$REPOSITORY/releases/latest" 2>"$work/latest.log") ||
    fail "Could not ask GitHub for the newest release: $(tr '\n' ' ' <"$work/latest.log")${nothing}"
  version=${newest##*/releases/tag/v}
fi
if ! printf '%s\n' "$version" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+'; then
  fail "'${version}' is not a release such as 0.0.42. ${nothing}"
fi

base="$ORIGIN/$REPOSITORY/releases/download/v${version}"
archive="marfa-connector-host-${version}-${platform}.tar.gz"
proof=attestation.sigstore.json
tag="v${version}"
issuer="https://token.actions.githubusercontent.com"
identity="https://github.com/${REPOSITORY}/.github/workflows/release.yml@refs/tags/${tag}"

if [ -n "$vouched" ]; then
  sums=checksums.txt
  curl -fsSL "$base/$sums" -o "$work/$sums" 2>"$work/sums.log" ||
    fail "Could not download ${sums} of release ${version}: $(tr '\n' ' ' <"$work/sums.log")${nothing}"
  [ "$(sha256_of "$work/$sums")" = "$vouched" ] ||
    fail "${sums} of release ${version} doesn't have the SHA-256 that MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256 names. ${nothing}"
  case $(awk -v name="$archive" '$2 == name { n++ } END { print n + 0 }' "$work/$sums") in
    1) ;;
    0) fail "${sums} of release ${version} has no line for ${archive}. ${nothing}" ;;
    *) fail "${sums} of release ${version} lists ${archive} more than once. ${nothing}" ;;
  esac
  listed=$(awk -v name="$archive" '$2 == name { print $1 }' "$work/$sums")
  curl -fsSL "$base/$archive" -o "$work/$archive" ||
    fail "Could not download ${archive}. ${nothing}"
  [ "$(sha256_of "$work/$archive")" = "$listed" ] ||
    fail "${archive} doesn't have the SHA-256 that ${sums} of release ${version} lists. ${nothing}"
else
  status=$(curl -sSL -o "$work/$proof" -w '%{http_code}' "$base/$proof" 2>"$work/proof.log") ||
    fail "Could not download ${proof}, the proof of who built release ${version}: $(tr '\n' ' ' <"$work/proof.log")${nothing}"
  case "$status" in
    200) ;;
    404) fail "Release ${version} has no proof of who built it (${proof}). ${nothing}" ;;
    *) fail "GitHub answered ${status} when asked for ${proof}. ${nothing}" ;;
  esac
  [ -s "$work/$proof" ] || fail "${proof} of release ${version} is empty. ${nothing}"

  if ! curl -fsSL "$base/$archive" -o "$work/$archive"; then
    fail "Could not download ${archive}. ${nothing}"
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
    fail "GitHub's proof that ${REPOSITORY}'s release workflow built ${archive} does not hold, checked with ${tool}: $(tail -n 3 "$work/proof.log" | tr '\n' ' ')${nothing}"
  fi
  printf '%s\n' "GitHub's proof holds: the ${REPOSITORY} release workflow built ${archive} at ${tag}"
fi

# The copy is unpacked into a folder of its own, and the host it holds puts
# itself in place under the update lock, so this never meets another update.
mkdir -p "$root/versions"
stage=$(mktemp -d "$root/versions/.stage-$$-XXXXXX")
if ! tar -xzf "$work/$archive" -C "$stage" --strip-components=1; then
  fail "Could not unpack ${archive}. ${nothing}"
fi
for part in bin/marfa-connector-host lib/node lib/host.mjs; do
  if [ ! -f "$stage/$part" ]; then
    fail "${archive} has no ${part}. ${nothing}"
  fi
done
if [ "$sys" = Linux ] && [ ! -f "$stage/lib/sandbox" ]; then
  fail "${archive} has no lib/sandbox. ${nothing}"
fi
# The Node the archive carries links system libraries that minimal images lack.
if ! "$stage/lib/node" --version >/dev/null 2>"$work/node.err"; then
  library=$(sed -n 's/.*error while loading shared libraries: \([^:]*\):.*/\1/p' "$work/node.err")
  if [ -z "$library" ]; then
    fail "The Node in ${archive} cannot start here: $(cat "$work/node.err") ${nothing}"
  fi
  case $library in
    libatomic.so.1) hint=" On Debian and Ubuntu: apt-get install libatomic1" ;;
    libstdc++.so.6) hint=" On Debian and Ubuntu: apt-get install libstdc++6" ;;
    libgcc_s.so.1) hint=" On Debian and Ubuntu: apt-get install libgcc-s1" ;;
    *) hint="" ;;
  esac
  fail "The Node in ${archive} needs the system library ${library}.${hint} Install it, then run this again. ${nothing}"
fi
if ! "$stage/bin/marfa-connector-host" activate "$version"; then
  fail "Could not put ${version} in place. ${nothing}"
fi

rm -rf "$work"
trap - EXIT

if [ "$mode" = update ]; then
  printf '%s\n' "Updated the connector host in ${root} to ${version}. It keeps its link, keys and service; a running host stops for the new release, and its service starts it."
  exit 0
fi
mkdir -p "$HOME/.local/bin"
ln -sfn "$root/current/bin/marfa-connector-host" "$HOME/.local/bin/marfa-connector-host"
exec "$HOME/.local/bin/marfa-connector-host" install "$link" "$@"
