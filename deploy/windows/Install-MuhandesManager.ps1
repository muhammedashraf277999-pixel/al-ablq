# Muhandes Manager OFFICE SERVER installer for Windows 10/11 (Pro/Enterprise/Education, or Home with WSL2). Run through Setup.cmd (it asks for administrator rights).
# One computer in the company runs Muhandes Manager; the other computers open https://<this-computer> in a browser. Data never leaves the company.
# Safe to run again: existing passwords/data are kept (.env.office is never overwritten). Add -Update after copying a newer package over the old one.
param([string]$InstallDir = 'C:\MuhandesManager', [string]$ExtraHost = '', [switch]$NoFirewall, [switch]$NoBackupTask)
$ErrorActionPreference = 'Continue'
function Say($m) { Write-Host "`n== $m" -ForegroundColor Cyan }
function Fail($m) { Write-Host "`nSTOPPED: $m" -ForegroundColor Red; Read-Host 'Press Enter to close'; exit 1 }
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Fail 'Run this through Setup.cmd (right-click > Run as administrator).' }
if ([Environment]::OSVersion.Version.Build -lt 19041) { Fail 'Windows 10 version 2004 (build 19041) or newer is required.' }
$pkg = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

Say 'Step 1/7: Docker'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) { Write-Host 'Installing Docker Desktop (a few minutes)...'; winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements }
  else { Fail 'Docker Desktop is not installed. Install it from https://www.docker.com/products/docker-desktop, restart Windows, start Docker Desktop once, then run Setup.cmd again.' }
  Fail 'Docker Desktop was just installed. RESTART Windows, open Docker Desktop once and accept its terms, then run Setup.cmd again.'
}
$ok = $false; for ($i = 0; $i -lt 40; $i++) { docker info *> $null; if ($LASTEXITCODE -eq 0) { $ok = $true; break }; if ($i -eq 0) { Start-Process "$env:ProgramFiles\Docker\Docker\Docker Desktop.exe" -ErrorAction SilentlyContinue; Write-Host 'Waiting for Docker to start...' }; Start-Sleep 5 }
if (-not $ok) { Fail 'Docker is installed but not running. Open Docker Desktop, wait until it says "running", then run Setup.cmd again.' }

Say ('Step 2/7: copying files to ' + $InstallDir)
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
if ($pkg -ne (Resolve-Path $InstallDir).Path) { robocopy $pkg $InstallDir /E /XD node_modules shots .git android dist /XF .env.office *.tar.gz /NFL /NDL /NJH /NJS /NP | Out-Null }   # robocopy exit codes 0-7 are success
$dep = Join-Path $InstallDir 'deploy'; Set-Location $dep; $envf = '.env.office'

Say 'Step 3/7: names and addresses of this computer'
$ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Docker' } | ForEach-Object { $_.IPAddress })
$name = $env:COMPUTERNAME.ToLower(); $hosts = @($name, "$name.local") + $ips; if ($ExtraHost) { $hosts += $ExtraHost.Split(',') | ForEach-Object { $_.Trim() } }
$hosts = $hosts | Where-Object { $_ } | Select-Object -Unique; Write-Host ('This computer will answer on: ' + ($hosts -join ', '))
Write-Host 'Tip: give this computer a fixed IP address in your router, or other computers should use the name, not the number.'

Say 'Step 4/7: secrets and settings'
if (-not (Test-Path $envf)) {
  docker run --rm -v "${dep}:/w" -w /w node:22-slim node gen-env.mjs $envf $name
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path $envf)) { Fail 'Could not create the settings file.' }
  Add-Content $envf ("APP_URL=https://$name`nALLOWED_ORIGINS=" + (($hosts | ForEach-Object { "https://$_" }) -join ',') + "`nLAN_HOSTS=" + ($hosts -join ', '))
  $kb = New-Object byte[] 48; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($kb); [System.IO.File]::WriteAllText((Join-Path $dep 'backup.key'), [Convert]::ToBase64String($kb))
  icacls $envf /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" | Out-Null; icacls (Join-Path $dep 'backup.key') /inheritance:r /grant:r "Administrators:F" "SYSTEM:F" | Out-Null
} else { Write-Host 'Existing settings kept.' }
$c = @('compose', '-p', 'folio-office', '-f', 'docker-compose.office.yml', '--env-file', $envf)

Say 'Step 5/7: building and starting (first time takes several minutes)'
docker @c up -d --build
if ($LASTEXITCODE -ne 0) { Fail 'docker compose failed. Send the text above to support.' }
$probe = "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; $up = $false
for ($i = 0; $i -lt 60; $i++) { docker @c exec -T app node -e $probe 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { $up = $true; break }; Start-Sleep 3 }
if (-not $up) { docker @c ps -a; docker @c logs --tail 60 app db; Fail 'The application did not become healthy. Send these lines to support.' }
if (-not (Test-Path (Join-Path $dep '.platform-admin-created'))) {
  $pw = (docker run --rm node:22-slim node -e "console.log(require('crypto').randomBytes(12).toString('base64url')+'Aa1!')").Trim()
  docker @c exec -T -e PLATFORM_ADMIN_EMAIL=admin@localhost.test -e "PLATFORM_ADMIN_PASSWORD=$pw" app node --import tsx scripts/seed-platform-admin.ts
  if ($LASTEXITCODE -eq 0) { New-Item (Join-Path $dep '.platform-admin-created') -ItemType File | Out-Null; Write-Host "`nLicence Studio sign-in:  admin@localhost.test   password: $pw" -ForegroundColor Yellow; Write-Host 'Add the TOTP link shown above to an authenticator app NOW. It is shown once. Write the password down.' -ForegroundColor Yellow }
}

Say 'Step 6/7: office network access'
$root = Join-Path $InstallDir 'muhandes-root.crt'
for ($i = 0; $i -lt 20 -and -not (Test-Path $root); $i++) { docker @c cp caddy:/data/caddy/pki/authorities/local/root.crt $root 2>$null | Out-Null; if (-not (Test-Path $root)) { Start-Sleep 3 } }
if (Test-Path $root) { certutil -addstore -f Root $root | Out-Null; Write-Host "Office certificate saved: $root  (trusted on this computer; run Trust-MuhandesManager.ps1 on each other computer)" } else { Write-Host 'The office certificate is not ready yet; run:  .\MuhandesManager.ps1 certificate' -ForegroundColor Yellow }
if (-not $NoFirewall) { Remove-NetFirewallRule -DisplayName 'Muhandes Manager HTTPS' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Muhandes Manager HTTPS' -Direction Inbound -Protocol TCP -LocalPort 443 -Action Allow -Profile Private,Domain | Out-Null; Write-Host 'Firewall: port 443 open for private/domain networks only (not for public Wi-Fi).' }

Say 'Step 7/7: automatic start, daily backup, shortcuts'
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
Unregister-ScheduledTask -TaskName 'Muhandes Manager start' -Confirm:$false -ErrorAction SilentlyContinue
Register-ScheduledTask -TaskName 'Muhandes Manager start' -Trigger (New-ScheduledTaskTrigger -AtLogOn) -Action (New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$dep\windows\MuhandesManager.ps1`" start") -RunLevel Highest -Force | Out-Null
if (-not $NoBackupTask) { Unregister-ScheduledTask -TaskName 'Muhandes Manager daily backup' -Confirm:$false -ErrorAction SilentlyContinue
  Register-ScheduledTask -TaskName 'Muhandes Manager daily backup' -Trigger (New-ScheduledTaskTrigger -Daily -At 2:15am) -Action (New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$dep\windows\MuhandesManager.ps1`" backup") -RunLevel Highest -Force | Out-Null; Write-Host 'Daily encrypted backup at 02:15 (needs this computer on at that time).' }
$desk = [Environment]::GetFolderPath('CommonDesktopDirectory')
Set-Content (Join-Path $desk 'Muhandes Manager.url') "[InternetShortcut]`r`nURL=https://$name"
Set-Content (Join-Path $desk 'Muhandes Manager Licence Studio.url') "[InternetShortcut]`r`nURL=http://localhost:3443"
Write-Host "`nDONE.  Open https://$name   (other computers: first run Trust-MuhandesManager.ps1 with muhandes-root.crt)" -ForegroundColor Green
Write-Host 'IMPORTANT: copy backup.key from' $dep 'to a safe place that is NOT this computer. A backup without the key cannot be opened.' -ForegroundColor Yellow
Read-Host 'Press Enter to close'
