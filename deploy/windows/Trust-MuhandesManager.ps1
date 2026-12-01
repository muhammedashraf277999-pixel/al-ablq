# Run ONCE on every other office computer (as administrator), with muhandes-root.crt next to this file: makes the browser trust the office server's certificate (no warning pages).
# For many computers, deploy the same certificate with Group Policy instead (Computer Configuration > Windows Settings > Security Settings > Public Key Policies > Trusted Root Certification Authorities).
param([string]$Cert = (Join-Path $PSScriptRoot 'muhandes-root.crt'))
if (-not (Test-Path $Cert)) { Write-Host 'muhandes-root.crt not found next to this script.'; exit 1 }
certutil -addstore -f Root $Cert; if ($LASTEXITCODE -eq 0) { Write-Host 'Done. Restart the browser.' } else { Write-Host 'Failed: run PowerShell as administrator.' }
