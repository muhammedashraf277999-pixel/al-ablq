; Muhandes Manager - Windows client installer. Built on Linux with makensis:  makensis installer.nsi
Unicode true
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!define APP "Muhandes Manager"
!define VER "1.1.0"
!define PUB "Muhandes Manager"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\MuhandesManager"
Name "${APP}"
OutFile "dist\MuhandesManager-Setup.exe"
InstallDir "$PROGRAMFILES64\MuhandesManager"
InstallDirRegKey HKLM "Software\MuhandesManager" "dir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "${APP} ${VER}"
VIProductVersion "1.1.0.0"
VIAddVersionKey "ProductName" "${APP}"
VIAddVersionKey "FileDescription" "${APP} Setup"
VIAddVersionKey "FileVersion" "${VER}"
VIAddVersionKey "LegalCopyright" "${PUB}"

!define MUI_ICON "app.ico"
!define MUI_UNICON "app.ico"
!define MUI_WELCOMEFINISHPAGE_BITMAP "installer-welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "installer-welcome.bmp"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "installer-header.bmp"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\MuhandesManager.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Muhandes Manager / تشغيل مهندس مانجر"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Arabic"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  !insertmacro MUI_LANGDLL_DISPLAY
  ; 64-bit Windows 10 or newer is required (the app needs Microsoft Edge/WebView components that ship with it)
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "64-bit Windows is required. / يتطلب ويندوز 64 بت."
    Abort
  ${EndIf}
FunctionEnd

Section "Install"
  SetOutPath "$INSTDIR"
  ; stop a running copy so the file can be replaced
  nsExec::Exec 'taskkill /F /IM MuhandesManager.exe'
  File "dist\MuhandesManager.exe"
  File "app.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; the window uses Microsoft Edge (part of Windows 10/11) or Google Chrome; if neither exists, open Microsoft's download page
  StrCpy $0 ""
  ${If} ${FileExists} "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe"
  ${OrIf} ${FileExists} "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe"
  ${OrIf} ${FileExists} "$PROGRAMFILES64\Google\Chrome\Application\chrome.exe"
  ${OrIf} ${FileExists} "$PROGRAMFILES32\Google\Chrome\Application\chrome.exe"
    StrCpy $0 "ok"
  ${EndIf}
  ${If} $0 == ""
    MessageBox MB_YESNO|MB_ICONINFORMATION "Microsoft Edge was not found; it is needed to show the app window. Open the download page now? / لم يُعثر على Microsoft Edge وهو مطلوب لعرض نافذة البرنامج. هل تفتح صفحة التحميل الآن؟" IDNO +2
    ExecShell "open" "https://www.microsoft.com/edge"
  ${EndIf}

  CreateDirectory "$SMPROGRAMS\${APP}"
  CreateShortcut "$SMPROGRAMS\${APP}\${APP}.lnk" "$INSTDIR\MuhandesManager.exe" "" "$INSTDIR\app.ico"
  CreateShortcut "$SMPROGRAMS\${APP}\Uninstall.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\MuhandesManager.exe" "" "$INSTDIR\app.ico"

  WriteRegStr HKLM "Software\MuhandesManager" "dir" "$INSTDIR"
  WriteRegStr HKLM "${UNKEY}" "DisplayName" "${APP}"
  WriteRegStr HKLM "${UNKEY}" "DisplayVersion" "${VER}"
  WriteRegStr HKLM "${UNKEY}" "Publisher" "${PUB}"
  WriteRegStr HKLM "${UNKEY}" "DisplayIcon" "$INSTDIR\app.ico"
  WriteRegStr HKLM "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKLM "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /F /IM MuhandesManager.exe'
  Delete "$INSTDIR\MuhandesManager.exe"
  Delete "$INSTDIR\app.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\${APP}\*.lnk"
  RMDir "$SMPROGRAMS\${APP}"
  Delete "$DESKTOP\${APP}.lnk"
  DeleteRegKey HKLM "${UNKEY}"
  DeleteRegKey HKLM "Software\MuhandesManager"
  ; the company's local data (%APPDATA%\MuhandesManager) is kept on purpose: it may hold work not yet synced
SectionEnd
