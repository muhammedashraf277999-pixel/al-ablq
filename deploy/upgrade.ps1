# Windows PowerShell. Run from the NEW folio\deploy folder after copying your old .env.local into it.
# Rebuilds the image from scratch (no cache) and restarts, so the browser shows the new version.
$ErrorActionPreference = 'Continue'; Set-Location $PSScriptRoot
if (-not (Test-Path .env.local)) { Write-Host 'Copy your old .env.local into this folder first (it holds the database passwords).'; exit 1 }
$c = @('compose','-f','docker-compose.local.yml','--env-file','.env.local')
docker @c down
docker @c build --no-cache app
docker @c up -d
Write-Host 'Done. Open http://localhost:3000 and press Ctrl+Shift+R. The version is printed at the bottom of the sidebar. Licence Studio: http://localhost:3443'
