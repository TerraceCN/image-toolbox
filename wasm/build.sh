#!/usr/bin/env bash
# 重新构建 wasm/image_core.wasm（Rust 内核）。
# 需要：rustc/cargo（1.85+）与已安装的 wasm32-unknown-unknown target。
# 首次构建会拉取 ab_glyph 与 miniz_oxide 两个 crate（之后有本地缓存即可离线）。
# 预构建产物已随仓库提交；Vite/Docker 构建无需运行本脚本。
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
target="${CARGO_TARGET_DIR:-${TMPDIR:-/tmp}/image-toolbox-wasm-target}"
export CARGO_TARGET_DIR="$target"
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build/image-tools"
cargo build --locked --manifest-path "$here/core/Cargo.toml" --release --target wasm32-unknown-unknown "$@"
cp "$target/wasm32-unknown-unknown/release/image_core.wasm" "$here/image_core.wasm"
echo "built: $here/image_core.wasm ($(wc -c < "$here/image_core.wasm" | tr -d ' ') bytes)"
