; Folio Master Node installer (Windows 10 / Server 2016 or newer, 64-bit). Built on Linux with makensis.
Unicode true
!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!define APP "Alablaq Master Node"
!define VER "0.1.0"
Name "${APP}"
OutFile "FolioNode-Setup-${VER}.exe"
InstallDir "$PROGRAMFILES64\FolioNode"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
!define DATA "$APPDATA\FolioNode"

Var CloudUrl
Var Code
Var CompName
Var hUrl
Var hCode
Var hName

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
Page custom EnrollPage EnrollLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Arabic"

Function EnrollPage
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 24u "Connect this computer to your company's Alablaq account. The account owner creates a one-hour code in Settings > Master Node."
  Pop $0
  ${NSD_CreateLabel} 0 32u 100% 10u "Server address (https://...)"
  Pop $0
  ${NSD_CreateText} 0 44u 100% 12u "https://"
  Pop $hUrl
  ${NSD_CreateLabel} 0 62u 100% 10u "Enrolment code"
  Pop $0
  ${NSD_CreateText} 0 74u 100% 12u ""
  Pop $hCode
  ${NSD_CreateLabel} 0 92u 100% 10u "Name for this computer"
  Pop $0
  ${NSD_CreateText} 0 104u 100% 12u "Office server"
  Pop $hName
  ${NSD_CreateLabel} 0 124u 100% 24u "A one-way fingerprint of this computer is sent so the owner can recognise it when approving. Nothing else about the machine is collected."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function EnrollLeave
  ${NSD_GetText} $hUrl $CloudUrl
  ${NSD_GetText} $hCode $Code
  ${NSD_GetText} $hName $CompName
  ${If} $CloudUrl == "https://"
  ${OrIf} $Code == ""
    MessageBox MB_ICONEXCLAMATION "Enter the server address and the enrolment code."
    Abort
  ${EndIf}
FunctionEnd

Section "Install"
  SetShellVarContext all
  SetOutPath "$INSTDIR"
  File "stage\node.exe"
  File /r "stage\app"
  CreateDirectory "${DATA}"
  ; data folder (keys + encrypted replica): only SYSTEM and Administrators
  nsExec::ExecToLog 'icacls "${DATA}" /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F"'
  System::Call 'Kernel32::SetEnvironmentVariable(t "FOLIO_NODE_DIR", t "${DATA}")'
  nsExec::ExecToLog '"$INSTDIR\node.exe" "$INSTDIR\app\folio-node.mjs" enroll "$CloudUrl" "$Code" "$CompName"'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "Enrolment failed (code, address or expired code). Nothing was installed as a service."
    Abort
  ${EndIf}
  ; runs at boot as SYSTEM, restarts on failure; LAN port opened for the private network profile only
  FileOpen $1 "$INSTDIR\run.cmd" w
  FileWrite $1 '@echo off$\r$\nset FOLIO_NODE_DIR=${DATA}$\r$\n:loop$\r$\n"$INSTDIR\node.exe" "$INSTDIR\app\folio-node.mjs" run >> "${DATA}\node.log" 2>&1$\r$\nping -n 16 127.0.0.1 >nul$\r$\ngoto loop$\r$\n'
  FileClose $1
  nsExec::ExecToLog 'schtasks /Create /F /TN "FolioNode" /SC ONSTART /RU SYSTEM /RL HIGHEST /TR "\"$INSTDIR\run.cmd\""'
  nsExec::ExecToLog 'schtasks /Run /TN "FolioNode"'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Folio Node LAN" dir=in action=allow protocol=TCP localport=8443 profile=private,domain'
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\FolioNode" "DisplayName" "${APP}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\FolioNode" "DisplayVersion" "${VER}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\FolioNode" "UninstallString" "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  nsExec::ExecToLog 'schtasks /End /TN "FolioNode"'
  nsExec::ExecToLog 'schtasks /Delete /F /TN "FolioNode"'
  nsExec::ExecToLog 'taskkill /F /IM node.exe /FI "WINDOWTITLE eq FolioNode*"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Folio Node LAN"'
  RMDir /r "$INSTDIR"
  ; the encrypted replica and keys are deliberately kept: remove ${DATA} by hand only after the owner revokes this node
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\FolioNode"
SectionEnd
