; Inno Setup script (build on a Windows PC with Inno Setup 6: open this file, press Compile). Produces MuhandesManager-Setup.exe that unpacks the package and runs the installer.
; Not compiled or tested on the machine that wrote it.
[Setup]
AppName=Muhandes Manager Office Server
AppVersion=58
DefaultDirName={autopf}\Muhandes Manager Package
PrivilegesRequired=admin
OutputBaseFilename=MuhandesManager-Setup
Compression=lzma2
[Files]
Source: "..\..\..\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs; Excludes: "node_modules,shots,.git,android,*.tar.gz,dist,.env.office"
[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\deploy\windows\Install-MuhandesManager.ps1"""; Flags: runascurrentuser
