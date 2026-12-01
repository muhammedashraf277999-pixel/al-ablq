# Removes the program. Your data (database, documents, backups) is KEPT unless you add -RemoveData and type the confirmation.
param([switch]$RemoveData)
$dep = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path; Set-Location $dep; $c = @('compose', '-p', 'folio-office', '-f', 'docker-compose.office.yml', '--env-file', '.env.office')
Unregister-ScheduledTask -TaskName 'Muhandes Manager start' -Confirm:$false -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName 'Muhandes Manager daily backup' -Confirm:$false -ErrorAction SilentlyContinue; Remove-NetFirewallRule -DisplayName 'Muhandes Manager HTTPS' -ErrorAction SilentlyContinue
if ($RemoveData) { if ((Read-Host 'This DELETES the database and documents. Type DELETE-ALL-DATA') -ceq 'DELETE-ALL-DATA') { docker @c down -v } else { Write-Host 'Cancelled.'; exit 0 } } else { docker @c down; Write-Host 'Stopped. Data kept in Docker volumes and in the backups folder.' }
