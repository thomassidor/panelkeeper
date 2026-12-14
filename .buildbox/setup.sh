#!/usr/bin/env bash
# Setup on a build box (Linux x64 without root's apt at hand, e.g. a container): everything the
# checks in AGENTS.md need that isn't there already, downloaded once into $PANELKEEPER_TOOLS
# (default ~/.local/panelkeeper), shared by every checkout on the box and kept outside the repo:
#   - node/        Node.js from .nvmrc, with corepack's pnpm
#   - python/      Python 3.12 (as on Ubuntu 24.04) with PyYAML, for installer-linux's tests
#   - ffmpeg/      a static ffmpeg, for the camera and person-detection tests
#   - shellcheck/  for the shell scripts, as ci.yml checks them: 0.9.0, as on Ubuntu 24.04
#   - jdk/         a JDK 17 (Temurin), for Gradle
#   - android-sdk/ the Android SDK: the platform and build tools CI installs
# Then it points this checkout's Claude Code sessions at them (PATH, JAVA_HOME, ANDROID_HOME in the
# gitignored .claude/settings.local.json) and installs the dependencies. Re-running is cheap.
#   .buildbox/setup.sh
# Not here: Docker (the controller image) and KVM (installer-linux/test-vm.sh).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tools="${PANELKEEPER_TOOLS:-$HOME/.local/panelkeeper}"
mkdir -p "$tools"
[ "$(uname -m)" = x86_64 ] || { echo "only for Linux x64" >&2; exit 1; }

fetch() { curl -fsSL --retry 3 "$@"; }
# The download URL of the newest release's asset of a GitHub repo whose name matches a regex.
asset() {
  fetch "https://api.github.com/repos/$1/releases/latest" | python3 -c '
import json, re, sys
print(next(a["browser_download_url"] for a in json.load(sys.stdin)["assets"] if re.fullmatch(sys.argv[1], a["name"])))' "$2"
}

# Node.js: the newest release of the major version in .nvmrc.
major="$(tr -dc 0-9 < "$root/.nvmrc")"
if ! "$tools/node/bin/node" -v 2>/dev/null | grep -q "^v$major\."; then
  version="$(fetch https://nodejs.org/dist/index.json |
    python3 -c 'import json, sys; print(next(r["version"] for r in json.load(sys.stdin) if r["version"].startswith("v" + sys.argv[1] + ".")))' "$major")"
  echo "installing Node.js $version"
  rm -rf "$tools/node" "$tools/node.tmp" && mkdir "$tools/node.tmp"
  fetch "https://nodejs.org/dist/$version/node-$version-linux-x64.tar.xz" | tar -xJ --strip-components=1 -C "$tools/node.tmp"
  mv "$tools/node.tmp" "$tools/node"
fi
export PATH="$tools/node/bin:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
corepack enable # pnpm, at the version package.json names, next to node

if ! "$tools/python/bin/python3" -c 'import yaml' 2>/dev/null; then
  echo "installing Python 3.12"
  rm -rf "$tools/python" "$tools/python.tmp" && mkdir "$tools/python.tmp"
  fetch "$(asset astral-sh/python-build-standalone 'cpython-3\.12\.[0-9]+\+[0-9]+-x86_64-unknown-linux-gnu-install_only\.tar\.gz')" |
    tar -xz --strip-components=1 -C "$tools/python.tmp"
  "$tools/python.tmp/bin/python3" -m pip install -q --disable-pip-version-check pyyaml
  ln -s python3 "$tools/python.tmp/bin/python" 2>/dev/null || true
  mv "$tools/python.tmp" "$tools/python"
fi

shellcheck=0.9.0
if ! "$tools/shellcheck/shellcheck" -V 2>/dev/null | grep -qx "version: $shellcheck"; then
  echo "installing shellcheck $shellcheck"
  rm -rf "$tools/shellcheck" "$tools/shellcheck.tmp" && mkdir "$tools/shellcheck.tmp"
  fetch "https://github.com/koalaman/shellcheck/releases/download/v$shellcheck/shellcheck-v$shellcheck.linux.x86_64.tar.xz" |
    tar -xJ --strip-components=1 -C "$tools/shellcheck.tmp" --wildcards '*/shellcheck'
  mv "$tools/shellcheck.tmp" "$tools/shellcheck"
fi

if [ ! -x "$tools/ffmpeg/ffmpeg" ]; then
  echo "installing ffmpeg"
  rm -rf "$tools/ffmpeg" "$tools/ffmpeg.tmp" && mkdir "$tools/ffmpeg.tmp"
  fetch https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz |
    tar -xJ --strip-components=1 -C "$tools/ffmpeg.tmp" --wildcards '*/ffmpeg' '*/ffprobe'
  mv "$tools/ffmpeg.tmp" "$tools/ffmpeg"
fi

if [ ! -x "$tools/jdk/bin/java" ]; then
  echo "installing JDK 17"
  rm -rf "$tools/jdk" "$tools/jdk.tmp" && mkdir "$tools/jdk.tmp"
  fetch https://api.adoptium.net/v3/binary/latest/17/ga/linux/x64/jdk/hotspot/normal/eclipse |
    tar -xz --strip-components=1 -C "$tools/jdk.tmp"
  mv "$tools/jdk.tmp" "$tools/jdk"
fi
export JAVA_HOME="$tools/jdk"

# The Android SDK: its command-line tools, then the packages CI has sdkmanager install
# (.github/actions/android-sdk).
sdk="$tools/android-sdk"
sdkmanager="$sdk/cmdline-tools/latest/bin/sdkmanager"
if [ ! -x "$sdkmanager" ]; then
  zip="$(fetch https://dl.google.com/android/repository/repository2-3.xml |
    grep -o 'commandlinetools-linux-[0-9]*_latest\.zip' | sort -t- -k3 -n | tail -1)"
  echo "installing the Android command-line tools ($zip)"
  rm -rf "$sdk/cmdline-tools" && mkdir -p "$sdk/cmdline-tools"
  fetch "https://dl.google.com/android/repository/$zip" -o "$sdk/cmdline-tools/tools.zip"
  unzip -q "$sdk/cmdline-tools/tools.zip" -d "$sdk/cmdline-tools"
  rm "$sdk/cmdline-tools/tools.zip"
  mv "$sdk/cmdline-tools/cmdline-tools" "$sdk/cmdline-tools/latest"
fi
export ANDROID_HOME="$sdk"
mapfile -t packages < <(grep -o '"\(platforms\|build-tools\);[^"]*"' "$root/.github/actions/android-sdk/action.yml" | tr -d '"')
[ "${#packages[@]}" -gt 0 ] || { echo "no Android packages found in .github/actions/android-sdk" >&2; exit 1; }
missing=()
for p in "${packages[@]}"; do [ -d "$sdk/${p//;//}" ] || missing+=("$p"); done
if [ "${#missing[@]}" -gt 0 ]; then
  yes | "$sdkmanager" --licenses >/dev/null || true
  "$sdkmanager" "${missing[@]}"
fi

# This checkout's Claude Code sessions: the tools above first on the PATH.
path="$tools/node/bin:$tools/python/bin:$tools/ffmpeg:$tools/shellcheck:$JAVA_HOME/bin:$sdk/platform-tools:$sdk/cmdline-tools/latest/bin"
path="$path:$(tr ':' '\n' <<<"$PATH" | grep -vF "$tools/" | paste -sd:)"
mkdir -p "$root/.claude"
node - "$root/.claude/settings.local.json" "$path" "$JAVA_HOME" "$ANDROID_HOME" <<'JS'
const fs = require('node:fs');
const [file, PATH, JAVA_HOME, ANDROID_HOME] = process.argv.slice(2);
let settings = {};
try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
settings.env = { ...settings.env, PATH, JAVA_HOME, ANDROID_HOME, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' };
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
JS

export PATH="$path"
cd "$root"
pnpm install --frozen-lockfile
node -v; pnpm -v; python3 -V; shellcheck -V | grep ^version; ffmpeg -version | head -1; java -version 2>&1 | head -1
