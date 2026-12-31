#!/usr/bin/env bash
set -euo pipefail

target=${1:?expected a Rust target triple}
version=$(rustup run stable cargo metadata --no-deps --locked --format-version 1 | jq -er '.packages[0].version')
if [[ "$target" == *-musl ]]; then
  export TARGET_CC=musl-gcc
  export RUSTFLAGS='-C linker=rust-lld'
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
java tests/Fixture.java "$tmp/test.jfr" --demo

package() {
  local suffix=$1
  shift
  local archive="jfr-black-box-$version$suffix-$target.tar.gz"
  local dir="$tmp/cli$suffix"
  rustup run stable cargo build --locked --release --bin jfr-black-box --target "$target" "$@"
  tar -czf "$archive" LICENSE -C "target/$target/release" jfr-black-box
  mkdir "$dir"
  tar -xzf "$archive" -C "$dir"
  "$dir/jfr-black-box" summary "$tmp/test.jfr" > "$dir/summary"
  grep -Fx $'example.Order\t10000' "$dir/summary"
  if [[ $suffix == -full ]]; then
    "$dir/jfr-black-box" vortex "$tmp/test.jfr" "$dir/test.vx"
    test -s "$dir/test.vx/manifest.json"
  fi
}

package ''
package -full --features vortex
