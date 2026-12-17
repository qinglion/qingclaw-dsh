; Only installers advertising this version key can be started while the app runs.
VIAddVersionKey /LANG=1033 "DSHStageProtocol" "dsh-stage-stdio-v1"
!define DSH_STAGE_ENABLED
Var DshStaged
Var DshStageDirectoryHandle
Var DshStageChanges

Function DshReleaseStage
  ${If} $DshStageChanges != ""
  ${AndIf} $DshStageChanges != -1
    System::Call 'kernel32::FindCloseChangeNotification(p $DshStageChanges)'
    StrCpy $DshStageChanges ""
  ${EndIf}
  ${If} $DshStageDirectoryHandle != ""
  ${AndIf} $DshStageDirectoryHandle != -1
    System::Call 'kernel32::CloseHandle(p $DshStageDirectoryHandle)'
    StrCpy $DshStageDirectoryHandle ""
  ${EndIf}
FunctionEnd

Function DshCancelStage
  Call DshReleaseStage
  Call dshCleanupDirectories
  ${If} $ConfirmedRestart == 1
    !insertmacro CloseRestartBanner
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(INSTALLER_FAILED)"
  ${EndIf}
  SetErrorLevel 2
  Quit
FunctionEnd

; Mask FILE_ATTRIBUTE_DIRECTORY and FILE_ATTRIBUTE_REPARSE_POINT. Missing files return -1.
!macro DshRequireAttributes Path Expected
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i.r0'
  IntOp $0 $0 & 0x410
  ${If} $0 != ${Expected}
    Call DshCancelStage
  ${EndIf}
!macroend

Function DshRequireInstalledApp
  Call InstallerValidatePath
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro InstallerTrimSeparator $0
  ${If} $InstallerError != ""
  ${OrIf} $InstallerPath != $INSTDIR
  ${OrIf} $0 != $INSTDIR
    Call DshCancelStage
  ${EndIf}
  !insertmacro DshRequireAttributes "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0
FunctionEnd

Function DshCheckStage
  Call DshRequireInstalledApp
  !insertmacro DshRequireAttributes "$dshNewDirectory" 16
  !insertmacro DshRequireAttributes "$dshNewDirectory\${APP_EXECUTABLE_FILENAME}" 0
  !insertmacro DshRequireAttributes "$dshNewDirectory\${UNINSTALL_FILENAME}" 0
  System::Call 'kernel32::WaitForSingleObject(p $DshStageChanges, i 0) i.r0'
  ${If} $0 != 258
    Call DshCancelStage
  ${EndIf}
FunctionEnd

!macro DshStageReply Byte
  System::Call 'kernel32::WriteFile(p r9, *i ${Byte}, i 1, *i .r2, p 0) i.r3'
  ${If} $3 == 0
  ${OrIf} $2 != 1
    Call DshCancelStage
  ${EndIf}
!macroend

Function DshAwaitStageCommit
  ${If} $DshStaged != 1
    Return
  ${EndIf}
  ; Hold the directory without FILE_SHARE_DELETE and watch all descendants while idle.
  System::Call 'kernel32::CreateFileW(w "$dshNewDirectory", i 1, i 3, p 0, i 3, i 0x02200000, p 0) p.r0'
  StrCpy $DshStageDirectoryHandle $0
  ${If} $0 == -1
    Call DshCancelStage
  ${EndIf}
  System::Call 'kernel32::FindFirstChangeNotificationW(w "$dshNewDirectory", i 1, i 0x11f) p.r0'
  StrCpy $DshStageChanges $0
  ${If} $0 == -1
    Call DshCancelStage
  ${EndIf}
  Call DshCheckStage
  System::Call 'kernel32::GetStdHandle(i -10) p.r8'
  System::Call 'kernel32::GetStdHandle(i -11) p.r9'
  System::Call 'kernel32::GetFileType(p r8) i.r0'
  System::Call 'kernel32::GetFileType(p r9) i.r1'
  ${If} $0 != 3
  ${OrIf} $1 != 3
    Call DshCancelStage
  ${EndIf}
  ; R = ready. Only C = commit can request shutdown. EOF cancels even after a long wait.
  !insertmacro DshStageReply 82
  System::Call 'kernel32::ReadFile(p r8, *i .r4, i 1, *i .r2, p 0) i.r3'
  IntOp $4 $4 & 0xff
  ${If} $3 == 0
  ${OrIf} $2 != 1
  ${OrIf} $4 != 67
    Call DshCancelStage
  ${EndIf}
  Call DshCheckStage
  ; K = commit accepted. The parent begins quitting only after receiving this byte.
  !insertmacro DshStageReply 75
  StrCpy $ConfirmedRestart 1
  !insertmacro ShowRestartBanner
  ClearErrors
FunctionEnd
