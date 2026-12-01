# Daily control for the office server. Usage:  .\MuhandesManager.ps1 status | start | stop | restart | logs | backup | certificate | open | studio
param([Parameter(Position = 0)][ValidateSet('status', 'start', 'stop', 'restart', 'logs', 'backup', 'certificate', 'open', 'studio')][string]$Do = 'status')
$ErrorActionPreference = 'Continue'; $dep = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path; Set-Location $dep
$c = @('compose', '-p', 'folio-office', '-f', 'docker-compose.office.yml', '--env-file', '.env.office'); $name = $env:COMPUTERNAME.ToLower()
switch ($Do) {
  'status' { docker @c ps; docker @c exec -T app node -e "fetch('http://127.0.0.1:3000/health/ready').then(async r=>console.log('ready:',r.status,await r.text()))" }
  'start' { for ($i = 0; $i -lt 60; $i++) { docker info *> $null; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 5 }; docker @c up -d }
  'stop' { docker @c stop }
  'restart' { docker @c restart app }
  'logs' { docker @c logs --tail 200 app }
  'certificate' { docker @c cp caddy:/data/caddy/pki/authorities/local/root.crt (Join-Path (Split-Path $dep) 'muhandes-root.crt'); Write-Host 'Saved muhandes-root.crt next to the deploy folder.' }
  'open' { Start-Process "https://$name" }
  'studio' { Start-Process 'http://localhost:3443' }
  'backup' {
    $dir = Join-Path (Split-Path $dep) 'backups'; New-Item -ItemType Directory -Force -Path $dir | Out-Null; $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'; $raw = Join-Path $dir "db-$stamp.dump"; $enc = Join-Path $dir "muhandes-$stamp.db.enc"
    docker @c ps -q db | Out-Null; if ($LASTEXITCODE -ne 0) { Write-Host 'Docker is not running: no backup made.'; exit 1 }
    # cmd /c keeps the dump binary (PowerShell 5 would re-encode a redirected stream and corrupt it)
    cmd /c "docker compose -p folio-office -f docker-compose.office.yml --env-file .env.office exec -T db pg_dump -U postgres -Fc folio > `"$raw`""
    if ($LASTEXITCODE -ne 0 -or (Get-Item $raw).Length -lt 1000) { Remove-Item $raw -ErrorAction SilentlyContinue; Write-Host 'The database dump failed: no backup made.'; exit 1 }
    docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs enc "/b/db-$stamp.dump" "/b/muhandes-$stamp.db.enc" /k/backup.key
    if ($LASTEXITCODE -eq 0) { docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b:ro" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs verify "/b/muhandes-$stamp.db.enc" - /k/backup.key }
    Remove-Item $raw -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { Remove-Item $enc -ErrorAction SilentlyContinue; Write-Host 'Encryption/verification failed: no backup made.'; exit 1 }
    # one database per company: each company database gets its own encrypted, verified copy (so one company can be restored alone)
    $sql = 'select datname from pg_database where datname ~ ''^t_[0-9a-f]{32}$'''
    $names = @((docker @c exec -T db psql -U postgres -d postgres -Atc $sql) -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^t_[0-9a-f]{32}$' })
    $bad = 0
    foreach ($n in $names) {
      $raw2 = Join-Path $dir "$n-$stamp.dump"; $enc2 = Join-Path $dir "company-$n-$stamp.db.enc"
      cmd /c "docker compose -p folio-office -f docker-compose.office.yml --env-file .env.office exec -T db pg_dump -U postgres -Fc $n > `"$raw2`""
      if ($LASTEXITCODE -eq 0 -and (Get-Item $raw2).Length -gt 1000) {
        docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs enc "/b/$n-$stamp.dump" "/b/company-$n-$stamp.db.enc" /k/backup.key
        if ($LASTEXITCODE -eq 0) { docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b:ro" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs verify "/b/company-$n-$stamp.db.enc" - /k/backup.key }
      }
      if ($LASTEXITCODE -ne 0) { $bad++; Remove-Item $enc2 -ErrorAction SilentlyContinue }
      Remove-Item $raw2 -ErrorAction SilentlyContinue
    }
    if ($bad -gt 0) { Write-Host "$bad company database(s) could not be backed up."; exit 1 }
    Write-Host "Company databases backed up: $($names.Count)"
    docker run --rm -v folio-office_files:/data:ro -v "${dir}:/b" alpine sh -c "tar czf /b/files-$stamp.tgz -C /data . "          # uploaded documents (already encrypted by the application)
    Get-ChildItem $dir -Filter 'muhandes-*.db.enc' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 14 | Remove-Item -ErrorAction SilentlyContinue   # keep the newest 14
    Get-ChildItem $dir -Filter 'company-*.db.enc' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 700 | Remove-Item -ErrorAction SilentlyContinue   # newest 700 company copies (about 14 days of 50 companies)
    Get-ChildItem $dir -Filter 'files-*.tgz' | Sort-Object LastWriteTime -Descending | Select-Object -Skip 14 | Remove-Item -ErrorAction SilentlyContinue
    $off = (Get-Content .env.office | Where-Object { $_ -like 'OFFSITE_DIR=*' } | ForEach-Object { $_.Substring(11) } | Select-Object -First 1)
    if ($off -and (Test-Path $off)) { Copy-Item $enc, (Join-Path $dir "files-$stamp.tgz") $off -ErrorAction SilentlyContinue; Write-Host "Copied to $off" }
    Write-Host "Backup OK and verified: $enc"
  }
}
