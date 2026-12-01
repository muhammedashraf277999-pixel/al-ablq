#!/usr/bin/env bash
# Builds MuhandesManager.exe for Windows (64-bit) from Linux/macOS/Windows with Go installed. No Windows machine is needed.
#   ./build.sh                                  the exe asks for the server address the first time it runs
#   SERVER=https://app.example.com ./build.sh   the address is built in (customers just double-click)
set -euo pipefail; cd "$(dirname "$0")"
(cd ../web && npm run build >/dev/null)                       # the app that is built into the exe, used when the server cannot be reached
rm -rf web && mkdir web && cp -r ../web/dist/. web/
mkdir -p dist
python3 tools/mksyso.py app.ico rsrc_windows_amd64.syso   # the program icon, linked into the exe
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w -H=windowsgui -X main.defaultServer=${SERVER:-}" -o dist/MuhandesManager.exe .
(cd dist && sha256sum MuhandesManager.exe | tee MuhandesManager.exe.sha256); file dist/MuhandesManager.exe
makensis -V1 installer.nsi && (cd dist && sha256sum MuhandesManager-Setup.exe | tee MuhandesManager-Setup.exe.sha256)   # one Setup.exe: icon, shortcuts, uninstaller, Edge/Chrome check
