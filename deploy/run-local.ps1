# Windows PowerShell.  Needs only Docker Desktop.  Builds and starts Muhandes Manager on http://localhost:3000
# ErrorAction stays "Continue": Windows PowerShell 5 turns ANY docker stderr line (even a harmless "not ready yet") into a fatal error under "Stop".
$ErrorActionPreference = 'Continue'; Set-Location $PSScriptRoot
docker run --rm -v "${PWD}:/w" -w /w node:22-slim node gen-env.mjs .env.local localhost
if ($LASTEXITCODE -ne 0) { Write-Host 'Could not generate .env.local'; exit 1 }
$c = @('compose','-f','docker-compose.local.yml','--env-file','.env.local')
docker @c up -d --build
if ($LASTEXITCODE -ne 0) { Write-Host 'docker compose up failed'; exit 1 }
$probe = "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
Write-Host 'waiting for the app (first start can take a minute)...'
$ok = $false
for ($i = 0; $i -lt 60; $i++) { docker @c exec -T app node -e $probe 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { $ok = $true; break }; Start-Sleep 3 }
if (-not $ok) { Write-Host "`n=== The app did not become healthy. Send these lines to support: ==="; docker @c ps -a; docker @c logs --tail 60 app db; exit 1 }
if (-not (Test-Path .platform-admin-created)) {
  $pw = (docker run --rm node:22-slim node -e "console.log(require('crypto').randomBytes(12).toString('base64url')+'Aa1!')").Trim()
  docker @c exec -T -e PLATFORM_ADMIN_EMAIL=admin@localhost.test -e "PLATFORM_ADMIN_PASSWORD=$pw" app node --import tsx scripts/seed-platform-admin.ts
  if ($LASTEXITCODE -eq 0) {
    New-Item .platform-admin-created -ItemType File | Out-Null
    Write-Host "`nPlatform admin: admin@localhost.test   password: $pw"; Write-Host 'Add the TOTP URI above to an authenticator app now (shown once).'
  } else { Write-Host 'Admin creation failed (see message above).' }
}
Write-Host 'Open http://localhost:3000   (Licence Studio: http://localhost:3443  or run .\open-studio.ps1 -Shortcut once)'
