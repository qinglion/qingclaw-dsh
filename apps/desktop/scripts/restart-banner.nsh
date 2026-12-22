!ifndef BUILD_UNINSTALLER
Var RestartStatusOwner
!endif

!macro RestartBannerLaunching
  ${If} $RestartStatusOwner != ""
  ${AndIf} $RestartStatusOwner != 0
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerRestartLaunching(p $RestartStatusOwner) v ?c'
  ${EndIf}
!macroend

!macro ReleaseRestartBanner Finish
  ${If} $RestartStatusOwner != ""
  ${AndIf} $RestartStatusOwner != 0
    System::Call '$PLUGINSDIR\window-frame.dll::InstallerCloseRestartStatus(p $RestartStatusOwner, i ${Finish}) v ?c'
    StrCpy $RestartStatusOwner 0
  ${EndIf}
!macroend

!macro CloseRestartBanner
  !insertmacro ReleaseRestartBanner 0
!macroend

!macro FinishRestartBanner
  !insertmacro ReleaseRestartBanner 1
!macroend

!macro ShowRestartBanner
  Push $0
  ${If} ${Errors}
    StrCpy $0 1
  ${Else}
    StrCpy $0 0
  ${EndIf}
  Push $1
  Push $2
  StrCpy $1 0
  StrCpy $2 "$(INSTALLER_UPDATE_WAIT)|$(INSTALLER_UPDATE_STARTING)"
  System::Call '$PLUGINSDIR\window-frame.dll::InstallerStartRestartStatus(w "$EXEPATH", w "$INSTDIR\${APP_EXECUTABLE_FILENAME}", w "$InstallerTheme", i $LANGUAGE, w r2) p.r1 ?c'
  StrCpy $RestartStatusOwner $1
  Pop $2
  Pop $1
  ${If} $0 == 1
    SetErrors
  ${Else}
    ClearErrors
  ${EndIf}
  Pop $0
!macroend
