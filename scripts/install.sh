#!/bin/sh
# Install cns from its GitHub release, checked against the release's SHA256SUMS:
#
#   curl -fsSL https://github.com/thehumanworks/capnshell/releases/latest/download/install.sh | sh
#
# With CNS_TOKEN set to a reusable token (cns mesh token --reusable), it then starts the
# daemon, which makes this machine a sandbox of the token's mesh, named CNS_NAME:
#
#   curl -fsSL .../install.sh | CNS_TOKEN="$CNS_TOKEN" CNS_NAME=sb-42 sh
#
# CNS_VERSION picks a release (2.30.0) instead of this script's own; CNS_INSTALL_DIR the
# directory (/usr/local/bin for root, else ~/.local/bin). Linux and macOS only: on Windows,
# use mise or the release's zip. A bot token (cnsbot1:) starts the daemon too.
set -eu

# The release workflow writes the tag of the release this script is attached to here.
CNS_RELEASE=""
RELEASES="${CNS_RELEASES_URL:-https://github.com/thehumanworks/capnshell/releases}"

say() { printf 'cns install: %s\n' "$*" >&2; }
fail() { say "$*"; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

if has curl; then
  fetch() { curl -fsSL --retry 3 -o "$2" "$1"; }
  latest() { curl -fsSIL --retry 3 -o /dev/null -w '%{url_effective}' "$RELEASES/latest"; }
elif has wget; then
  fetch() { wget -q -O "$2" "$1"; }
  latest() { wget -S --spider "$RELEASES/latest" 2>&1 | sed -n 's/^ *[Ll]ocation: *//p' | tail -n 1; }
else
  fail "Install curl or wget first."
fi

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) fail "This script installs cns on Linux and macOS. On Windows, run: mise use -g github:thehumanworks/capnshell, or download the zip from $RELEASES" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "There is no cns release for $(uname -m). Build it from source: https://github.com/thehumanworks/capnshell#build-and-distribute" ;;
esac
# A shell that Rosetta runs on Apple Silicon says x86_64: install the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi

if [ -n "${CNS_VERSION:-}" ]; then tag="v${CNS_VERSION#v}"
elif [ -n "$CNS_RELEASE" ]; then tag="$CNS_RELEASE"
else tag="$(latest | sed -n 's|.*/tag/\(v[0-9][0-9A-Za-z.+-]*\)[^/]*$|\1|p')"; [ -n "$tag" ] || fail "Could not find the latest release at $RELEASES/latest. Set CNS_VERSION to the version to install."
fi
case "$tag" in v[0-9]*) ;; *) fail "CNS_VERSION is $tag, not a version such as 2.30.0." ;; esac

if [ -n "${CNS_INSTALL_DIR:-}" ]; then dir="$CNS_INSTALL_DIR"
elif [ "$(id -u)" = 0 ]; then dir=/usr/local/bin
else dir="${HOME:?Set HOME or CNS_INSTALL_DIR}/.local/bin"
fi

if has sha256sum; then sum() { sha256sum "$1" | cut -d ' ' -f 1; }
elif has shasum; then sum() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
else fail "Install sha256sum (coreutils) or shasum to check the download."
fi

asset="cns-$tag-$os-$arch.tar.gz"
tmp="$(mktemp -d 2>/dev/null || mktemp -d -t cns-install)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM
say "Downloading $asset"
fetch "$RELEASES/download/$tag/$asset" "$tmp/$asset" || fail "Could not download $RELEASES/download/$tag/$asset."
fetch "$RELEASES/download/$tag/SHA256SUMS" "$tmp/SHA256SUMS" || fail "Could not download the release's SHA256SUMS."
expected="$(awk -v name="$asset" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$expected" ] || fail "SHA256SUMS of $tag does not list $asset."
[ "$(sum "$tmp/$asset")" = "$expected" ] || fail "$asset does not match its checksum in SHA256SUMS. Nothing was installed."
tar -xzf "$tmp/$asset" -C "$tmp" cns || fail "$asset does not hold cns."

mkdir -p "$dir"
# Written beside it and renamed over it, so a running cns, or one half-written, is never in its place.
cp "$tmp/cns" "$dir/.cns.$$"
chmod 755 "$dir/.cns.$$"
mv -f "$dir/.cns.$$" "$dir/cns"
if ! version="$("$dir/cns" --version 2>&1)"; then
  if ls /lib/ld-musl-* >/dev/null 2>&1; then say "This system uses musl libc (as Alpine does), and cns is built for glibc. Use a glibc-based image, such as Debian or Ubuntu."; fi
  fail "Installed $dir/cns, but it does not run: $version"
fi
say "Installed cns $version at $dir/cns"
case ":$PATH:" in *":$dir:"*) ;; *) say "$dir is not on PATH. Add it, or run $dir/cns." ;; esac

if [ -n "${CNS_TOKEN:-}" ]; then
  say "Starting the daemon with CNS_TOKEN${CNS_NAME:+ as $CNS_NAME}"
  "$dir/cns" up
fi
