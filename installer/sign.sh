#!/usr/bin/env bash
# Signs the installer with YOUR code-signing certificate (PFX). The certificate must be bought from a trusted CA (DigiCert, Sectigo, ...).
# Usage: PFX_PASSWORD=... ./sign.sh /path/cert.pfx   (needs osslsigncode; for an EV/HSM token use signtool.exe on Windows instead)
set -euo pipefail; cd "$(dirname "$0")"; EXE="$(ls FolioNode-Setup-*.exe)"
osslsigncode sign -pkcs12 "$1" -pass "$PFX_PASSWORD" -n "Folio Master Node" -t http://timestamp.digicert.com -h sha256 -in "$EXE" -out "signed-$EXE"
osslsigncode verify "signed-$EXE" | tail -3
