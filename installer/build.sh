#!/usr/bin/env bash
# Builds the Windows installer on Linux.  Needs: node 22, npm, makensis, unzip, internet (nodejs.org + GitHub prebuilds).
set -euo pipefail
cd "$(dirname "$0")"; NV="v22.23.5"; S=stage; W="$(mktemp -d)"
(cd ../node && npm ci --no-audit --no-fund && node build.mjs)
rm -rf "$S"; mkdir -p "$S/app/node_modules"
curl -fsSL "https://nodejs.org/dist/$NV/node-$NV-win-x64.zip" -o "$W/node.zip"
unzip -q -j "$W/node.zip" "node-$NV-win-x64/node.exe" -d "$S"
cp ../node/dist/folio-node.mjs "$S/app/"; echo '{"type":"module"}' > "$S/app/package.json"
M=better-sqlite3-multiple-ciphers
mkdir -p "$S/app/node_modules/$M"; cp -r ../node/node_modules/$M/{lib,package.json,LICENSE} "$S/app/node_modules/$M/"
mkdir -p "$W/pkg"; cp -r ../node/node_modules/$M/. "$W/pkg/"; rm -rf "$W/pkg/build"
(cd "$W/pkg" && npx --yes prebuild-install --platform win32 --arch x64 --runtime node --target "${NV#v}" >/dev/null)
mkdir -p "$S/app/node_modules/$M/build/Release"; cp "$W/pkg/build/Release/better_sqlite3.node" "$S/app/node_modules/$M/build/Release/"
for d in bindings file-uri-to-path; do cp -r ../node/node_modules/$d "$S/app/node_modules/"; done
file "$S/app/node_modules/$M/build/Release/better_sqlite3.node" | grep -q "MS Windows"
makensis -V2 folio-node.nsi
sha256sum FolioNode-Setup-*.exe | tee SHA256SUMS.txt
