# Opens the Muhandes Manager Licence Studio (http://localhost:3443). It exists only on this computer and is hidden on the customer port.
# Run once with -Shortcut to put an "Muhandes Manager Licence Studio" icon on your desktop.
param([switch]$Shortcut)
$url = 'http://localhost:3443'
if ($Shortcut) {
  $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Muhandes Manager Licence Studio.url'
  Set-Content -Path $lnk -Value "[InternetShortcut]`r`nURL=$url"
  Write-Host "Shortcut created: $lnk"
} else { Start-Process $url }
