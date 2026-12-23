#!/bin/sh
# Builds a copy of the plugin with bugs planted in it, and checks what is left standing.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$root"
cp -R src scripts licenses LICENSE README.md package.json config.schema.json "$tmp/"
BLOOD_HOME=${BLOOD_HOME:-$root/.toolchain}
export BLOOD_HOME
cat >> "$tmp/src/rules.blood" <<'BLOOD'

pub fn planted(name: str, bug: str) {
    if name.contains(bug) { let none: Vec<u64> = []; let i = name.len(); if none[i] == 1 { return } }
}
BLOOD
# plant FUNCTION EXPRESSION BUG: the function traps when the name contains BUG.
plant() {
    sed -E -i.bak "s/^(pub |priv )?fn $1\(.*\{\$/&\\
    planted($2, \"$3\")/" "$tmp/src/platform.blood"
    grep -q "\"$3\"" "$tmp/src/platform.blood"
}
plant judge 'profiles.stringify()' bug-refresh
plant write 's.get(c"accessory").get(c"displayName").text()' bug-write
plant begin 'r.get(c"switch").get(c"accessory").get(c"displayName").text()' bug-begin
plant written 'r.get(c"switch").get(c"accessory").get(c"displayName").text()' bug-written
rm "$tmp"/src/*.bak
sh "$tmp/scripts/build.sh" > "$tmp/log" 2>&1 || { cat "$tmp/log"; exit 1; }
CONTROLD_PLUGIN=$(ls "$tmp"/out/*/controld.node) node --test --test-timeout=15000 test/crash/crash.js
