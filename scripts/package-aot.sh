#!/bin/sh
set -eu

# Cross-compile praxis-bridge (Feishu + Telegram) into standalone Bun AOT executables.
# Usage:
#   ./scripts/package-aot.sh                 # package current host target
#   ./scripts/package-aot.sh --bin-only      # compile local dist/aot/praxis-bridge only
#   ./scripts/package-aot.sh <bun-target>    # package one target (e.g. bun-linux-x64)
#   ./scripts/package-aot.sh all             # package all 5 release targets

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

VERSION="$(node -p "require('./package.json').version")"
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
  printf '%s\n' "$OUT_ROOT/praxis-bridge"
  exit 0
fi

write_unix_wrapper() {
  dest="$1"
  subcmd="$2"
  cat > "$dest" <<EOF
#!/bin/sh
dir="\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)"
if [ -x "\$dir/praxis-bridge" ]; then
  exec "\$dir/praxis-bridge" $subcmd "\$@"
fi
exec praxis-bridge $subcmd "\$@"
EOF
  chmod 755 "$dest"
}

write_win_wrapper() {
  dest="$1"
  subcmd="$2"
  printf '@"%%~dp0praxis-bridge.exe" %s %%*\r\n' "$subcmd" > "$dest"
}

package_one() {
  target="$1"
  case "$target" in
    bun-linux-x64)     os=linux;   arch=x86_64;  ext="" ;;
    bun-linux-arm64)   os=linux;   arch=aarch64; ext="" ;;
    bun-darwin-x64)    os=macos;   arch=x86_64;  ext="" ;;
    bun-darwin-arm64)  os=macos;   arch=aarch64; ext="" ;;
    bun-windows-x64)   os=windows; arch=x86_64;  ext=".exe" ;;
    *)
      echo "unsupported target: $target" >&2
      exit 1
      ;;
  esac

  bundle="praxis-bridge-${VERSION}-${os}-${arch}"
  stage_dir="$OUT_ROOT/stage/$bundle"
  rm -rf "$stage_dir"
  mkdir -p "$stage_dir"

  bun build --compile --minify \
    --target="$target" \
    --define "__CLI_VERSION__=\"$VERSION\"" \
    bridge-cli.ts \
    --outfile "$stage_dir/praxis-bridge${ext}"

  cp LICENSE README.md "$stage_dir/"

  if [ "$os" = "windows" ]; then
    write_win_wrapper "$stage_dir/praxis-feishu.cmd" "feishu"
    write_win_wrapper "$stage_dir/praxis-telegram.cmd" "telegram"
    archive="$OUT_ROOT/${bundle}.zip"
    rm -f "$archive"
    (cd "$OUT_ROOT/stage" && zip -qr "$archive" "$bundle")
    printf '%s\n' "$archive"
  else
    chmod 755 "$stage_dir/praxis-bridge"
    write_unix_wrapper "$stage_dir/praxis-feishu" "feishu"
    write_unix_wrapper "$stage_dir/praxis-telegram" "telegram"
    archive="$OUT_ROOT/${bundle}.tar.gz"
    rm -f "$archive"
    tar -C "$OUT_ROOT/stage" -czf "$archive" "$bundle"
    printf '%s\n' "$archive"
  fi
}

mode="${1:-$(host_target)}"
if [ "$mode" = "all" ]; then
  for t in bun-linux-x64 bun-linux-arm64 bun-darwin-arm64 bun-darwin-x64 bun-windows-x64; do
    package_one "$t"
  done
else
  package_one "$mode"
fi
