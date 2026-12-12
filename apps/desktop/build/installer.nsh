; electron-builder includes this in the Windows installer (electron-builder.yml, nsis.include).

; Uninstalling majhi (not an update, which runs the old uninstaller too) also takes away what client protection set
; up outside the app's folder: its SYSTEM service, each client workspace's Windows user, their group and their
; firewall rules. That needs an administrator, so Windows asks once, and only when protection was turned on.
!macro customUnInstall
  ; The host helper may still run for this user after the app closed: its files could not be removed.
  ReadEnvStr $R0 USERNAME
  nsExec::Exec 'taskkill.exe /f /fi "USERNAME eq $R0" /im majhi-host.exe'
  Pop $0
  ${ifNot} ${isUpdated}
    nsExec::Exec 'sc.exe query majhi-protect'
    Pop $0
    ${if} $0 == 0
      ExecShellWait "runas" "$INSTDIR\resources\majhi\bin\majhi-host.exe" "service uninstall" SW_HIDE
      nsExec::Exec 'sc.exe query majhi-protect'
      Pop $0
      ${if} $0 == 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "majhi is uninstalled, but its client protection service is still there because Windows did not get an administrator's yes. Install majhi again and uninstall it to remove the service." /SD IDOK
      ${endIf}
    ${endIf}
  ${endIf}
!macroend
