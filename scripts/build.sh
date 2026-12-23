#!/bin/sh
# Build the plugin as an installable npm package folder in out/.
#
#   build.sh                 for this computer: macOS arm64 or Linux x64
#   build.sh linux-archive   cross-compile out/linux-x64.a on a Mac
#   build.sh link-linux      turn out/linux-x64.a into out/linux-x64 on Linux (needs gcc and Node)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=$root/out
mkdir -p "$out"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
PATH="${BLOOD_HOME:-$root/.toolchain}/bin:$PATH"
if [ "$(uname -s)" = Darwin ] && command -v brew >/dev/null; then
    PATH="$(brew --prefix llvm)/bin:$PATH"
fi
export PATH

# Uses a fresh copy, because the compiler's cache changes the binary.
compile() {
    command -v blood >/dev/null || { echo 'Install Blood 0.0.19 before building.' >&2; exit 1; }
    mkdir "$tmp/src"
    cp "$root"/src/*.blood "$tmp/src/"
    (cd "$tmp/src" && blood build --release --emit staticlib --emit-header "$tmp/api.h" -o "$tmp/native.a" "$@")
}
compile_linux() {
    # Without this, Blood needs an Intel Haswell or AMD Zen CPU. A Celeron N5105 is neither.
    export BLOOD_CC="${BLOOD_CC:-clang}" BLOOD_CPU=generic
    compile --target x86_64-unknown-linux-gnu
}
link_linux() {
    echo '{ global: napi_register_module_v1; local: *; };' > "$tmp/exports.map"
    gcc -shared -s -Wl,-z,relro,-z,now,-z,noexecstack -Wl,--version-script="$tmp/exports.map" \
        -Wl,--whole-archive "$1" -Wl,--no-whole-archive -lm -pthread -ldl -o "$tmp/controld.node"
    package linux-x64
}
package() {
    mkdir -p "$tmp/package/licenses"
    mv "$tmp/controld.node" "$tmp/package/"
    cp "$root/config.schema.json" "$root/README.md" "$root/LICENSE" "$tmp/package/"
    cp -R "$root/licenses/blood" "$tmp/package/licenses/"
    node - "$root/package.json" "$1" > "$tmp/package/package.json" <<'JS'
const { scripts, devDependencies, ...pkg } = require(process.argv[2]);
const [os, cpu] = process.argv[3].split('-');
const libc = os === 'linux' ? { libc: ['glibc'] } : {};
if (os === 'linux') delete pkg.private; // the one that goes to npm
console.log(JSON.stringify({ ...pkg, os: [os], cpu: [cpu], ...libc }, null, 2));
JS
    node -e 'if (typeof require(process.argv[1]) !== "function") throw Error("The addon does not export a function")' "$tmp/package"
    if [ -e "$out/$1" ]; then mv "$out/$1" "$tmp/previous"; fi
    mv "$tmp/package" "$out/$1"
    echo "Built $out/$1"
}

case "${1:-$(uname -s)-$(uname -m)}" in
  Darwin-arm64)
    SDKROOT=$(xcrun --sdk macosx --show-sdk-path) BLOOD_CC=/usr/bin/clang
    export SDKROOT BLOOD_CC
    compile
    /usr/bin/clang -bundle -Wl,-force_load,"$tmp/native.a" -Wl,-exported_symbol,_napi_register_module_v1 \
        -undefined dynamic_lookup -o "$tmp/controld.node"
    strip -x "$tmp/controld.node"
    codesign -s - -f "$tmp/controld.node"
    package darwin-arm64 ;;
  Linux-x86_64) compile_linux; link_linux "$tmp/native.a" ;;
  linux-archive) compile_linux; mv "$tmp/native.a" "$out/linux-x64.a"; echo "Built $out/linux-x64.a" ;;
  link-linux) link_linux "$out/linux-x64.a" ;;
  *) echo 'Supported build targets are macOS arm64 and Linux x64.' >&2; exit 1 ;;
esac
