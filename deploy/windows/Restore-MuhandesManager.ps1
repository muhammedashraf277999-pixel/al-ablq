# Restores the database from an encrypted backup made by MuhandesManager.ps1 backup. REPLACES ALL CURRENT DATA. Usage: .\Restore-MuhandesManager.ps1 -File C:\MuhandesManager\backups\muhandes-20260101-021500.db.enc
param([Parameter(Mandatory)][string]$File, [string]$Database = 'folio')   # -Database t_<32 hex> restores ONE company's own database; the default restores the main database
$ErrorActionPreference = 'Stop'; $dep = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path; Set-Location $dep
$c = @('compose', '-p', 'folio-office', '-f', 'docker-compose.office.yml', '--env-file', '.env.office'); $File = (Resolve-Path $File).Path; $dir = Split-Path $File; $leaf = Split-Path $File -Leaf
Write-Host "This REPLACES everything in Muhandes Manager with the contents of $leaf." -ForegroundColor Red; if ((Read-Host 'Type RESTORE to continue') -cne 'RESTORE') { Write-Host 'Cancelled.'; exit 0 }
docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b:ro" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs verify "/b/$leaf" - /k/backup.key; if ($LASTEXITCODE -ne 0) { throw 'The backup is damaged or the key is wrong. Nothing was changed.' }
$tmp = Join-Path $dir 'restore.tmp.dump'; docker run --rm -v "${dep}:/k:ro" -v "${dir}:/b" -v "${PSScriptRoot}:/s:ro" node:22-slim node /s/crypt.mjs dec "/b/$leaf" /b/restore.tmp.dump /k/backup.key
docker @c stop app
cmd /c "docker compose -p folio-office -f docker-compose.office.yml --env-file .env.office exec -T db pg_restore -U postgres -d $Database --clean --if-exists --no-owner < `"$tmp`""
Remove-Item $tmp -ErrorAction SilentlyContinue; docker @c start app; Write-Host 'Restore finished. Open Muhandes Manager and check your data. (Warnings about "does not exist" during --clean are normal.)'
