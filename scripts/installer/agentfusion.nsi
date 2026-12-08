Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "x64.nsh"

Name "${PRODUCT}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
RequestExecutionLevel user
!ifdef FAST_COMPRESSION
SetCompressor zlib
!else
SetCompressor /SOLID lzma
!endif
SetOverwrite on
BrandingText "${PRODUCT} ${VERSION}"
Icon "${ICON}"
UninstallIcon "${ICON}"
!define REGKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\AgentFusion.exe"
!define MUI_FINISHPAGE_RUN_NOTCHECKED
!define MUI_WELCOMEPAGE_TEXT "$(WelcomeText)"
Var DataRoot
Var DataInput
Var Dialog
Var InstalledApp
Var Options

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
Page custom DataPage DataLeave
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
LangString WelcomeText ${LANG_ENGLISH} "This setup installs the Windows x64 app.$\r$\n$\r$\nAgentFusion uses a separate non-C: drive for workspace data. Choose a model API in Settings after installation. No API keys or gateway software are included."
LangString WelcomeText ${LANG_SIMPCHINESE} "安装 AgentFusion Windows x64 版。$\r$\n$\r$\n工作区数据存储在非 C 盘。安装后在设置中连接模型 API，安装包不包含 API 密钥或网关软件。"
LangString Need64 ${LANG_ENGLISH} "This installer requires 64-bit Windows."
LangString Need64 ${LANG_SIMPCHINESE} "此安装程序需要 64 位 Windows。"
LangString DataTitle ${LANG_ENGLISH} "Workspace data"
LangString DataTitle ${LANG_SIMPCHINESE} "工作区数据"
LangString DataSub ${LANG_ENGLISH} "Choose where AgentFusion stores your files and settings."
LangString DataSub ${LANG_SIMPCHINESE} "选择 AgentFusion 保存文件和设置的位置。"
LangString DataDesc ${LANG_ENGLISH} "Select a writable folder on a non-C: drive. Keep it outside the application folder. On a C:-only PC, connect a writable external drive first. Uninstall will leave this folder and its contents alone."
LangString DataDesc ${LANG_SIMPCHINESE} "请选择非 C 盘的可写文件夹，不要放在程序目录内。如果电脑只有 C 盘，请先连接可写外置盘。卸载不会删除数据。"
LangString BrowseLabel ${LANG_ENGLISH} "Browse..."
LangString BrowseLabel ${LANG_SIMPCHINESE} "浏览…"
LangString BrowseTitle ${LANG_ENGLISH} "Select workspace data folder"
LangString BrowseTitle ${LANG_SIMPCHINESE} "选择工作区数据文件夹"
LangString InvalidApp ${LANG_ENGLISH} "Choose an empty program folder or upgrade in the existing installation folder."
LangString InvalidApp ${LANG_SIMPCHINESE} "请选择空文件夹，或在现有安装位置升级。"
LangString InvalidData ${LANG_ENGLISH} "Choose a writable local data folder on a non-C: drive, separate from the program folder."
LangString InvalidData ${LANG_SIMPCHINESE} "请选择非 C 盘的本地可写文件夹，且不得与程序目录重叠。"
LangString ConfigFailed ${LANG_ENGLISH} "Could not save the installed app's data location."
LangString ConfigFailed ${LANG_SIMPCHINESE} "无法保存工作区数据路径。"
LangString InvalidUninstall ${LANG_ENGLISH} "The uninstall location does not match the registered application."
LangString InvalidUninstall ${LANG_SIMPCHINESE} "卸载位置与注册的程序位置不一致。"
LangString ProgramLabel ${LANG_ENGLISH} "${PRODUCT} program files"
LangString ProgramLabel ${LANG_SIMPCHINESE} "${PRODUCT} 程序文件"
LangString DesktopLabel ${LANG_ENGLISH} "Desktop shortcut"
LangString DesktopLabel ${LANG_SIMPCHINESE} "桌面快捷方式"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "$(Need64)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  SetShellVarContext current
  IfSilent skip_language
  !insertmacro MUI_LANGDLL_DISPLAY
  skip_language:
  ${GetParameters} $Options
  ReadRegStr $InstalledApp HKCU "${REGKEY}" "InstallLocation"
  ReadRegStr $DataRoot HKCU "${REGKEY}" "DataLocation"
  ${If} $InstalledApp != ""
    StrCpy $INSTDIR $InstalledApp
  ${ElseIf} $INSTDIR == "$LOCALAPPDATA\Programs\${PRODUCT}"
    IfFileExists "D:\*.*" 0 +2
    StrCpy $INSTDIR "D:\${PRODUCT}-App"
  ${EndIf}
  ${If} $DataRoot == ""
    StrCpy $0 "DEFGHIJKLMNOPQRSTUVWXYZ"
    StrCpy $1 0
    scan:
      StrCpy $2 $0 1 $1
      StrCmp $2 "" scan_done
      System::Call 'kernel32::GetDriveTypeW(w "$2:\") i .r3'
      IntCmp $3 3 pick
      IntOp $1 $1 + 1
      Goto scan
    pick:
      StrCpy $DataRoot "$2:\${PRODUCT}"
    scan_done:
  ${EndIf}
  ClearErrors
  ${GetOptions} $Options "/DATADIR=" $3
  IfErrors no_data_arg
  StrCpy $DataRoot $3
  no_data_arg:
FunctionEnd

Function DataPage
  !insertmacro MUI_HEADER_TEXT "$(DataTitle)" "$(DataSub)"
  nsDialogs::Create 1018
  Pop $Dialog
  ${If} $Dialog == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 40u "$(DataDesc)"
  Pop $0
  ${NSD_CreateText} 0 50u 77% 14u "$DataRoot"
  Pop $DataInput
  ${NSD_CreateButton} 79% 49u 21% 16u "$(BrowseLabel)"
  Pop $0
  ${NSD_OnClick} $0 DataBrowse
  nsDialogs::Show
FunctionEnd

Function DataBrowse
  Pop $0
  ${NSD_GetText} $DataInput $1
  nsDialogs::SelectFolderDialog "$(BrowseTitle)" "$1"
  Pop $0
  ${If} $0 != "error"
    ${NSD_SetText} $DataInput $0
  ${EndIf}
FunctionEnd

Function DataLeave
  ${NSD_GetText} $DataInput $DataRoot
  Call Validate
  IfErrors 0 +2
  Abort
FunctionEnd

!macro ValidatePath PREFIX
Function ${PREFIX}CheckPath
  Exch $0
  Push $1
  Push $2
  loop:
    StrCmp $0 "" allowed
    System::Call 'kernel32::GetFileAttributesW(w r0) i .r1'
    IntCmp $1 -1 parent
    IntOp $2 $1 & 0x400
    IntCmp $2 0 parent
    Pop $2
    Pop $1
    Pop $0
    SetErrors
    Return
  parent:
    ${GetParent} $0 $1
    StrCmp $1 $0 allowed
    StrCpy $0 $1
    Goto loop
  allowed:
    Pop $2
    Pop $1
    Pop $0
    ClearErrors
FunctionEnd
!macroend
!insertmacro ValidatePath ""
!insertmacro ValidatePath "un."

Function Validate
  StrCpy $0 $DataRoot 2 1
  StrCmp $0 ":\" 0 invalid_data
  System::Call 'kernel32::GetFullPathNameW(w "$DataRoot",i 1024,w .r3,p 0)i .r4'
  IntCmp $4 0 invalid_data
  IntCmp $4 1024 invalid_data +1 invalid_data
  StrCpy $DataRoot $3
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR",i 1024,w .r3,p 0)i .r4'
  IntCmp $4 0 invalid_app
  IntCmp $4 1024 invalid_app +1 invalid_app
  StrCpy $INSTDIR $3
  StrCpy $0 $DataRoot 3
  StrCmp $0 "C:\" invalid_data
  StrCmp $DataRoot $0 invalid_data
  System::Call 'kernel32::GetDriveTypeW(w r0) i .r1'
  StrCmp $1 2 local_volume
  StrCmp $1 3 0 invalid_data
  local_volume:
  StrCpy $2 $INSTDIR 3
  StrCmp $INSTDIR $2 invalid_app
  ${If} $InstalledApp != ""
  ${AndIf} $INSTDIR != $InstalledApp
    Goto invalid_app
  ${EndIf}
  StrLen $0 "$INSTDIR\"
  StrCpy $1 "$DataRoot\" $0
  StrCmp $1 "$INSTDIR\" invalid_data
  StrLen $0 "$DataRoot\"
  StrCpy $1 "$INSTDIR\" $0
  StrCmp $1 "$DataRoot\" invalid_data
  IfFileExists "$INSTDIR\*.*" 0 writable
  StrCmp $InstalledApp $INSTDIR 0 invalid_app
  IfFileExists "$INSTDIR\Uninstall.exe" writable invalid_app
  writable:
  Push "$DataRoot"
  Call CheckPath
  IfErrors invalid_data
  Push "$INSTDIR"
  Call CheckPath
  IfErrors invalid_app
  ClearErrors
  CreateDirectory "$DataRoot"
  IfErrors invalid_data
  GetTempFileName $0 "$DataRoot"
  IfErrors invalid_data
  Delete "$0"
  ClearErrors
  Return
  invalid_app:
    MessageBox MB_ICONSTOP "$(InvalidApp)" /SD IDOK
    SetErrors
    Return
  invalid_data:
    MessageBox MB_ICONSTOP "$(InvalidData)" /SD IDOK
    SetErrors
FunctionEnd

Section "$(ProgramLabel)" Program
  SectionIn RO
  Call Validate
  IfErrors 0 +3
  SetErrorLevel 1
  Quit
  SetOutPath "$INSTDIR"
  !include "${PREFLIGHT}"
  File /r "${PAYLOAD}\*"
  ClearErrors
  FileOpen $0 "$INSTDIR\agentfusion-data-root.txt" w
  IfErrors write_failed
  FileWriteUTF16LE /BOM $0 "$DataRoot$\r$\n"
  FileClose $0
  IfErrors write_failed
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\${PRODUCT}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk" "$INSTDIR\AgentFusion.exe"
  WriteRegStr HKCU "${REGKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${REGKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${REGKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${REGKEY}" "DataLocation" "$DataRoot"
  WriteRegStr HKCU "${REGKEY}" "DisplayIcon" "$INSTDIR\AgentFusion.exe"
  WriteRegStr HKCU "${REGKEY}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "${REGKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${REGKEY}" "NoRepair" 1
  Goto program_done
  write_failed:
    MessageBox MB_ICONSTOP "$(ConfigFailed)" /SD IDOK
    SetErrorLevel 1
    Quit
  program_done:
SectionEnd

Section /o "$(DesktopLabel)" Desktop
  SetOutPath "$INSTDIR"
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\AgentFusion.exe"
SectionEnd

Function un.onInit
  SetShellVarContext current
  ReadRegStr $0 HKCU "${REGKEY}" "InstallLocation"
  StrCmp $0 $INSTDIR allowed
  MessageBox MB_ICONSTOP "$(InvalidUninstall)" /SD IDOK
  SetErrorLevel 1
  Quit
  allowed:
FunctionEnd

Section "Uninstall"
  !include "${CLEANUP}"
  Delete "$INSTDIR\agentfusion-data-root.txt"
  Delete "$SMPROGRAMS\${PRODUCT}\${PRODUCT}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT}"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  DeleteRegKey HKCU "${REGKEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
