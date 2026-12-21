; A private owner lets the test interrupt either process without touching an installation.
Unicode true
RequestExecutionLevel user
ManifestDPIAware true
!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!ifdef PAYLOAD_EXE
  Name "${PAYLOAD_NAME}"
  OutFile "${PAYLOAD_EXE}"
  !define TARGET_TEXT "Installer test application is running."
!else
OutFile "${OWNER_EXE}"
!define TARGET_TEXT "The restart test application is visible."
!define APP_EXECUTABLE_FILENAME "restart-target.exe"
!include "${BANNER_INCLUDE}"
LoadLanguageFile "${NSISDIR}\Contrib\Language files\English.nlf"
LangString INSTALLER_UPDATE_WAIT ${LANG_ENGLISH} "Installing the $\"update$\". It's almost ready."
LangString INSTALLER_UPDATE_STARTING ${LANG_ENGLISH} "Starting the updated application."
Var InstallerTheme
Function .onInit
  ${If} $EXEFILE != "${APP_EXECUTABLE_FILENAME}"
    SetSilent silent
  ${EndIf}
FunctionEnd

Function PrepareHiddenPrimary
  Pop $0
  ShowWindow $HWNDPARENT ${SW_HIDE}
  Call MarkPrimary
FunctionEnd
!endif

Function MarkPrimary
  System::Call 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.PrimaryWindow", p 1) i.r0'
  ${If} $0 == 0
    SetErrorLevel 5
    Quit
  ${EndIf}
FunctionEnd

; Keep the standard Cancel button (ID 2) for the installer smoke test's Dismiss helper.
Page custom TargetPage
Page instfiles
Function TargetPage
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 24u "${TARGET_TEXT}"
  Pop $0
  !ifdef PAYLOAD_EXE
    FileOpen $0 "$EXEDIR\launched.txt" w
    FileWrite $0 "launched"
    FileClose $0
    Call MarkPrimary
  !else
    ${If} ${FileExists} "$EXEDIR\hold-window"
      ${NSD_CreateButton} 0 30u 100% 18u "Prepare hidden primary"
      Pop $0
      ${NSD_OnClick} $0 PrepareHiddenPrimary
    ${Else}
      Call MarkPrimary
    ${EndIf}
  !endif
  ShowWindow $HWNDPARENT ${SW_SHOWNORMAL}
  nsDialogs::Show
  Quit
FunctionEnd

Section
!ifndef PAYLOAD_EXE
  InitPluginsDir
  File "/oname=$PLUGINSDIR\window-frame.dll" "${STATUS_DLL}"
  StrCpy $InstallerTheme "dark"
  StrCpy $INSTDIR "$EXEDIR\install-root"
  SetOutPath "$INSTDIR"
  SetErrors
  !insertmacro ShowRestartBanner
  IfErrors +3
    SetErrorLevel 3
    Quit
  StrCpy $0 0
  wait:
    IfFileExists "$EXEDIR\release-directory" 0 still_owned
    SetOutPath "$EXEDIR"
    FileOpen $1 "$EXEDIR\directory-released" w
    FileClose $1
  still_owned:
    IfFileExists "$EXEDIR\finish-owner" done
    IfFileExists "$EXEDIR\launch-target" launching
    Sleep 50
    IntOp $0 $0 + 1
    IntCmp $0 1200 timeout wait timeout
  timeout:
    SetErrorLevel 4
    Quit
  launching:
    !insertmacro RestartBannerLaunching
    !insertmacro FinishRestartBanner
  done:
    SetErrorLevel 0
!endif
SectionEnd
