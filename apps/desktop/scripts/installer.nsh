!include "LogicLib.nsh"
!include "${__FILEDIR__}\restart-banner.nsh"
!include "FileFunc.nsh"
!define INSTALLER_SOURCE_DIR "${__FILEDIR__}\..\installer"
!ifdef APP_ARM64 & APP_64
  !error "Windows installers require exactly one target architecture"
!endif
!ifdef APP_ARM64
  !define /ifndef INSTALLER_BUILD_DIR "${__FILEDIR__}\..\.desktop-build\targets\win-arm64\installer-ui"
!else ifdef APP_64
  !define /ifndef INSTALLER_BUILD_DIR "${__FILEDIR__}\..\.desktop-build\targets\win-x64\installer-ui"
!else
  !error "Windows installers require APP_64 or APP_ARM64"
!endif

ManifestDPIAware true
!ifndef BUILD_UNINSTALLER
  Var ConfirmedRestart
  !define DSH_CUA_HELPER "resources\app.asar.unpacked\dsh\node_modules\@deepseek-ai\dsh-cua-windows\native\bin\win-x64\dsh-cua-windows.exe"
  !define MUI_CUSTOMFUNCTION_GUIINIT InstallerGuiInit
!endif

!macro customHeader
  !define /ifndef INSTALLER_STRINGS_FILE "${INSTALLER_BUILD_DIR}\strings.nsh"
  !include "${INSTALLER_STRINGS_FILE}"
  !ifdef BUILD_UNINSTALLER
    BrandingText " "
    SetFont "Segoe UI" 9
    !ifdef LANG_SIMPCHINESE
      SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
    !endif
    !include "${INSTALLER_SOURCE_DIR}\uninstall.nsh"
  !endif
  !ifndef BUILD_UNINSTALLER
    !include "${INSTALLER_SOURCE_DIR}\theme.nsh"
    !include "${INSTALLER_SOURCE_DIR}\pages.nsh"
    !include "${INSTALLER_SOURCE_DIR}\lifecycle.nsh"
    !include "${INSTALLER_SOURCE_DIR}\..\scripts\staged-update.nsh"
    Function InstallerCheckAppRunning
      !insertmacro customCheckAppRunning
    FunctionEnd
  !endif
!macroend

!macro customInit
  ${If} ${isForAllUsers}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_PER_USER)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_PER_USER)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  !insertmacro setInstallModePerUser
  StrCpy $hasPerMachineInstallation 0
  StrCpy $hasPerUserInstallation 1
  StrCpy $InstallerTheme "auto"
  ${GetParameters} $0
  ; A malformed or unsupported stage switch must never fall through to a normal update.
  System::Call 'shlwapi::StrStrIW(w r0, w "/DSH_STAGE") p.r1'
  ${If} $1 != 0
    ${GetOptions} $0 "/DSH_STAGE_V1" $1
    ${If} ${Errors}
    ${OrIfNot} ${Silent}
    ${OrIfNot} ${isUpdated}
    ${OrIfNot} ${isForceRun}
    ${OrIf} $1 != ""
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $DshStaged 1
  ${EndIf}
  !insertmacro InstallerTrimSeparator $INSTDIR
  StrCpy $InstallerPath $INSTDIR
  ${GetOptions} $0 "/THEME=" $1
  ${IfNot} ${Errors}
    ${If} $1 == "light"
    ${OrIf} $1 == "dark"
    ${OrIf} $1 == "auto"
      StrCpy $InstallerTheme $1
    ${Else}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_THEME_ERROR)" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  Call InstallerResolveTheme
  InitPluginsDir
  File "/oname=$PLUGINSDIR\brand.bmp" "${INSTALLER_BUILD_DIR}\brand.bmp"
  File "/oname=$PLUGINSDIR\brand-2x.bmp" "${INSTALLER_BUILD_DIR}\brand-2x.bmp"
  File "/oname=$PLUGINSDIR\brand-dark.bmp" "${INSTALLER_BUILD_DIR}\brand-dark.bmp"
  File "/oname=$PLUGINSDIR\brand-dark-2x.bmp" "${INSTALLER_BUILD_DIR}\brand-dark-2x.bmp"
  File "/oname=$PLUGINSDIR\window-frame.dll" "${INSTALLER_BUILD_DIR}\window-frame.dll"
  ${If} $DshStaged == 1
    Call DshRequireInstalledApp
  ${Else}
    ${If} ${Silent}
    ${AndIf} ${isUpdated}
    ${AndIf} ${isForceRun}
      StrCpy $ConfirmedRestart 1
      !insertmacro ShowRestartBanner
    ${EndIf}
    Call InstallerCheckAppRunning
  ${EndIf}
  ${If} ${Silent}
    Call InstallerPreflight
    ${If} $InstallerError != ""
      ${If} $ConfirmedRestart == 1
        !insertmacro CloseRestartBanner
        MessageBox MB_OK|MB_ICONEXCLAMATION "$InstallerError"
      ${EndIf}
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstallMode
  ; Preserve the directory selected on the custom welcome page.
  StrCpy $installMode CurrentUser
  SetShellVarContext current
  Abort
!macroend

!macro customWelcomePage
  Page custom InstallerWelcome InstallerWelcomeLeave
!macroend

!macro customUnInstall
  Call un.BeginCleanup
  Call un.CleanRegistration
  Call un.CleanData
!macroend

!macro customPageAfterChangeDir
  !define MUI_PAGE_CUSTOMFUNCTION_PRE InstallerBeforeInstall
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW InstallerProgressShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE InstallerProgressLeave
!macroend

!macro customFinishPage
  ; The final instfiles page keeps its controls until the user dismisses it.
!macroend

; Installation work publishes stage changes without disturbing the NSIS caller.
!macro InstallerPublishStage Stage
  ; Extraction owns the stack and error flag across these callbacks.
  Push $0
  StrCpy $0 0
  ${If} ${Errors}
    StrCpy $0 1
  ${EndIf}
  System::Store /NOUNLOAD "S"
  System::Call /NOUNLOAD 'user32::SetPropW(p $HWNDPARENT, w "HarnessInstaller.Stage", p ${Stage})'
  System::Store "L"
  ${If} $0 == 1
    SetErrors
  ${Else}
    ClearErrors
  ${EndIf}
  Pop $0
!macroend

!macro InstallerRunExtractor Entry Archive
  System::Call /NOUNLOAD '$PLUGINSDIR\window-frame.dll::${Entry}(p $HWNDPARENT, w "$PLUGINSDIR\dsh-7za.exe", w "${Archive}", w "$INSTDIR", w "$PLUGINSDIR\extract.log") i.s ?c'
!macroend

!macro customInstallerExtract Archive
  !insertmacro InstallerPublishStage 1
  System::Store /NOUNLOAD "S"
  !ifdef DSH_STAGE_ENABLED
    ${If} $DshStaged == 1
      !insertmacro InstallerRunExtractor InstallerExtractStaged "${Archive}"
    ${Else}
      !insertmacro InstallerRunExtractor InstallerExtract "${Archive}"
    ${EndIf}
  !else
    !insertmacro InstallerRunExtractor InstallerExtract "${Archive}"
  !endif
  System::Store "L"
  Pop $R0
  !ifdef DSH_STAGE_ENABLED
    ; A cancelled stage has no extraction failure to report.
    ${If} $DshStaged == 1
    ${AndIf} $R0 == -1223
      Call DshCancelStage
    ${EndIf}
  !endif
  ; The failure report owns 7-Zip's UTF-8 output; the details view only needs the result code.
  StrCpy $R1 "$R0"
!macroend

; The report outlives $PLUGINSDIR so a user can send it; unattended installs keep only the file. The updater cache
; directory is never an installation target and leaves with the application on uninstall.
; The directory smoke fixture predefines DSH_INSTALLER_LOG_DIR to keep reports inside its scratch tree.
!ifndef DSH_INSTALLER_LOG_DIR
  !define DSH_INSTALLER_LOG_DIR "$LOCALAPPDATA\${DSH_UPDATER_CACHE_NAME}\installer-logs"
!endif

!macro InstallerReportVisibility Result
  StrCpy ${Result} 1
  ${If} $ConfirmedRestart == 1
    !insertmacro CloseRestartBanner
  ${ElseIf} ${Silent}
    StrCpy ${Result} 0
  ${EndIf}
!macroend

!macro customInstallerExtractFailed Archive
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  ; GetTime yields zero-padded day, month, year, weekday, hour, minute, second.
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
  StrCpy $0 "${DSH_INSTALLER_LOG_DIR}\extract-failure-$2$1$0-$4$5$6.log"
  !insertmacro InstallerReportVisibility $1
  System::Call '$PLUGINSDIR\window-frame.dll::InstallerReportExtractFailure(p $HWNDPARENT, i R0, w "${Archive}", w "$dshNewDirectory", w "$PLUGINSDIR\extract.log", w r0, i r1, w "$(^SetupCaption)", w "$(INSTALLER_EXTRACT_FAILED)", w "$(INSTALLER_EXTRACT_HINT)", w "$(INSTALLER_EXTRACT_COPY)", w "$(INSTALLER_EXTRACT_EXPAND)", w "$(INSTALLER_EXTRACT_COLLAPSE)", w "$(INSTALLER_EXTRACT_SAVED)", w "$(INSTALLER_EXTRACT_UNSAVED)", w "$(INSTALLER_EXTRACT_COPIED)") i.r2 ?c'
  ${If} $2 == 1
    DetailPrint $0
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro InstallerProcessNotice Icon Text
  !ifndef BUILD_UNINSTALLER
    Call DshReleaseStage
    Call dshCleanupDirectories
    ${If} $ConfirmedRestart == 1
      !insertmacro CloseRestartBanner
      MessageBox MB_OK|${Icon} "${Text}"
    ${Else}
  !endif
    MessageBox MB_OK|${Icon} "${Text}" /SD IDOK
  !ifndef BUILD_UNINSTALLER
    ${EndIf}
  !endif
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    ; Manual uninstall reports deletion errors with retry and a saveable report.
    ${If} ${isUpdated}
  !endif
  !ifdef BUILD_UNINSTALLER
    InitPluginsDir
    File "/oname=$PLUGINSDIR\window-frame.dll" "${INSTALLER_BUILD_DIR}\window-frame.dll"
  !endif
  System::Call '$PLUGINSDIR\window-frame.dll::InstallerFindProcess(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}") i.R0 ?c'
  ${If} $R0 == 0
    ${If} ${isUpdated}
      StrCpy $R1 0
      ${DoWhile} $R0 == 0
        Sleep 250
        System::Call '$PLUGINSDIR\window-frame.dll::InstallerFindProcess(w "$INSTDIR\${APP_EXECUTABLE_FILENAME}") i.R0 ?c'
        IntOp $R1 $R1 + 1
        ${If} $R1 >= 40
          ${ExitDo}
        ${EndIf}
      ${Loop}
    ${EndIf}
    ${If} $R0 == 0
      !insertmacro InstallerProcessNotice MB_ICONINFORMATION "$(INSTALLER_RUNNING)"
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
  ${If} $R0 < 0
    !insertmacro InstallerProcessNotice MB_ICONEXCLAMATION "$(INSTALLER_UI_ERROR)"
    SetErrorLevel 2
    Quit
  ${EndIf}
  !ifdef BUILD_UNINSTALLER
    ${EndIf}
  !endif
!macroend

!macro customInstallerDirectoryFailed
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6
  StrCpy $0 "$dshDirectoryLogDirectory\directory-failure-$2$1$0-$4$5$6.log"
  !insertmacro InstallerReportVisibility $1
  StrCpy $3 "$(INSTALLER_DIRECTORY_HINT)"
  ${If} $dshRestoreError != 0
    StrCpy $3 "$(INSTALLER_DIRECTORY_RESTORE_HINT)"
  ${ElseIf} $ConfirmedRestart == 1
  ${AndIf} $dshDirectorySource == $dshFinalDirectory
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerFindProcess(w "$dshFinalDirectory\${DSH_CUA_HELPER}") i.r2 ?c'
    ${If} $2 == 0
      StrCpy $3 "$(INSTALLER_HELPER_BUSY)"
    ${EndIf}
  ${EndIf}
  System::Call '$PLUGINSDIR\window-frame.dll::InstallerReportDirectoryFailure(p $HWNDPARENT, i $dshDirectoryError, w "$dshDirectorySource", w "$dshDirectoryDestination", i $dshRestoreError, w "$dshOldDirectory", w "$PLUGINSDIR\directory-operations.log", w r0, i r1, w "$(^SetupCaption)", w "$(INSTALLER_DIRECTORY_FAILED)", w r3, w "$(INSTALLER_EXTRACT_COPY)", w "$(INSTALLER_EXTRACT_EXPAND)", w "$(INSTALLER_EXTRACT_COLLAPSE)", w "$(INSTALLER_EXTRACT_SAVED)", w "$(INSTALLER_EXTRACT_UNSAVED)", w "$(INSTALLER_EXTRACT_COPIED)") i.r2 ?c'
  ${If} $2 == 1
    DetailPrint $0
  ${EndIf}
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!ifndef BUILD_UNINSTALLER
  !macro RecoverBackupLock
    ${If} $ConfirmedRestart == 1
    ${AndIf} ${FileExists} "$dshNewDirectory\${DSH_CUA_HELPER}"
      System::Call '$PLUGINSDIR\window-frame.dll::InstallerFindProcess(w "$dshFinalDirectory\${DSH_CUA_HELPER}") i.r1 ?c'
      ${If} $1 == 0
        ; Only the staged helper verifies its predecessor. The next rename decides whether backup is possible.
        ; The staging GUID can take .NET Framework assembly paths past MAX_PATH.
        ClearErrors
        GetFullPathName /SHORT $2 "$dshNewDirectory\${DSH_CUA_HELPER}"
        ${If} ${Errors}
        ${OrIf} $2 == ""
          StrCpy $2 "$dshNewDirectory\${DSH_CUA_HELPER}"
        ${EndIf}
        nsExec::ExecToStack /TIMEOUT=4000 '"$2" --retire-idle-server "$dshFinalDirectory\${DSH_CUA_HELPER}"'
        Pop $1
        Pop $2
        ${If} $1 == 0
          ${Continue}
        ${EndIf}
        ClearErrors
        FileOpen $2 "$PLUGINSDIR\directory-operations.log" a
        ${IfNot} ${Errors}
          FileSeek $2 0 END
          FileWrite $2 "retire-idle-server: $1$\r$\n"
          FileClose $2
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend

  !include "${__FILEDIR__}\installer-directories.nsh"
!endif

!macro customInstall
  Push $0
  StrCpy $0 0
  ${If} ${Errors}
    StrCpy $0 1
  ${EndIf}
  !insertmacro InstallerPublishStage 4
  ; Standard uninstall-entry metadata read by inventory tools; the upstream template records it only under its private key.
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" InstallLocation "$INSTDIR"
  !insertmacro dshCommitDirectories
  ${If} $ConfirmedRestart != 1
    Call dshRemoveCommittedBackup
  ${EndIf}
  ${If} $0 == 1
    SetErrors
  ${Else}
    ClearErrors
  ${EndIf}
  Pop $0
!macroend
