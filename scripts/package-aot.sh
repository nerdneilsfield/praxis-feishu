#!/bin/sh
set -eu

# Cross-compile praxis-bridge (Feishu + Telegram) into standalone Bun AOT executables.
# Usage:
#   ./scripts/package-aot.sh                 # package current host target
#   ./scripts/package-aot.sh --bin-only      # compile local dist-aot/praxis-bridge only
#   ./scripts/package-aot.sh <bun-target>    # package one target (e.g. bun-linux-x64)
#   ./scripts/package-aot.sh all             # package all 4 Unix release targets

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(bun -e "console.log(require('./package.json').version)")"
OUT_ROOT="$ROOT/dist-aot"
mkdir -p "$OUT_ROOT"

host_target() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os:$arch" in
    Darwin:arm64) echo "bun-darwin-arm64" ;;
    Darwin:x86_64) echo "bun-darwin-x64" ;;
    Linux:x86_64) echo "bun-linux-x64" ;;
    Linux:aarch64|Linux:arm64) echo "bun-linux-arm64" ;;
    *)
      echo "unsupported host: $os $arch" >&2
      exit 1
      ;;
  esac
}

if [ "${1:-}" = "--bin-only" ]; then
  bun build --compile --minify \
    --define "__CLI_VERSION__=\"$VERSION\"" \
    bridge-cli.ts \
    --outfile "$OUT_ROOT/praxis-bridge"
  chmod +x "$OUT_ROOT/praxis-bridge"
  if [ "$(uname -s)" = "Darwin" ]; then
    codesign --force --sign - "$OUT_ROOT/praxis-bridge"
  fi
  printf '%s\n' "$OUT_ROOT/praxis-bridge"
  exit 0
fi

write_unix_wrapper() {
  dest="$1"
  subcmd="$2"
  cat > "$dest" <<EOF
#!/bin/sh
self="\$0"
case "\$self" in
  */*) ;;
  *) self="\$(command -v -- "\$self" 2>/dev/null || printf '%s' "\$self")" ;;
esac
while [ -L "\$self" ]; do
  link="\$(readlink "\$self")"
  case "\$link" in
    /*) self="\$link" ;;
    *)  self="\$(dirname -- "\$self")/\$link" ;;
  esac
done
dir="\$(CDPATH= cd -- "\$(dirname -- "\$self")" && pwd)"
if [ -x "\$dir/praxis-bridge" ]; then
  exec "\$dir/praxis-bridge" $subcmd "\$@"
fi
exec praxis-bridge $subcmd "\$@"
EOF
  chmod 755 "$dest"
}

package_one() {
  case "$1" in
    linux-x64|bun-linux-x64)       target=bun-linux-x64; os=linux; arch=x86_64 ;;
    linux-arm64|bun-linux-arm64)   target=bun-linux-arm64; os=linux; arch=aarch64 ;;
    darwin-x64|bun-darwin-x64)     target=bun-darwin-x64; os=macos; arch=x86_64 ;;
    darwin-arm64|bun-darwin-arm64) target=bun-darwin-arm64; os=macos; arch=aarch64 ;;
    *)
      echo "unsupported target: $1" >&2
      exit 1
      ;;
  esac

  inner_dir="praxis-bridge-${VERSION}"
  stage_root="$OUT_ROOT/stage/${os}-${arch}"
  stage_dir="$stage_root/$inner_dir"
  rm -rf "$stage_root"
  mkdir -p "$stage_dir"

  bun build --compile --minify \
    --target="$target" \
    --define "__CLI_VERSION__=\"$VERSION\"" \
    bridge-cli.ts \
    --outfile "$stage_dir/praxis-bridge"

  chmod 755 "$stage_dir/praxis-bridge"
  if [ "$(uname -s)" = "Darwin" ] && [ "$os" = "macos" ]; then
    codesign --force --sign - "$stage_dir/praxis-bridge"
  fi
  write_unix_wrapper "$stage_dir/praxis-feishu" "feishu"
  write_unix_wrapper "$stage_dir/praxis-telegram" "telegram"
  cp LICENSE README.md "$stage_dir/"

  archive="$OUT_ROOT/praxis-bridge-${VERSION}-${os}-${arch}.tar.gz"
  rm -f "$archive"
  tar -C "$stage_root" -czf "$archive" "$inner_dir"
  printf '%s\n' "$archive"
}

mode="${1:-$(host_target)}"
if [ "$mode" = "all" ]; then
  for t in bun-linux-x64 bun-linux-arm64 bun-darwin-arm64 bun-darwin-x64; do
    package_one "$t"
  done
else
  package_one "$mode"
fi
