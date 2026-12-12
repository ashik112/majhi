; electron-builder includes this in the Windows installer (electron-builder.yml, nsis.include).

; Uninstalling majhi (not an update, which runs the old uninstaller too) also takes away what client protection set
; up outside the app's folder: its SYSTEM service, each client workspace's Windows user, their group, its network
; filters and its deny entries on majhi's folders. That needs an administrator, so Windows asks once, and only when protection was turned on.
!macro customUnInstall
  ; The host helper may still run for this user after the app closed: its files could not be removed.
  ReadEnvStr $R0 USERNAME
  nsExec::Exec 'taskkill.exe /f /fi "USERNAME eq $R0" /im majhi-host.exe'
  Pop $0
  ${ifNot} ${isUpdated}
    nsExec::Exec 'sc.exe query majhi-protect'
    Pop $0
    ${if} $0 == 0
      ; The helper writes one line: "ok", or what is still there.
      Delete "$TEMP\majhi-uninstall.txt"
      ExecShellWait "runas" "$INSTDIR\resources\majhi\bin\majhi-host.exe" 'service uninstall --result "$TEMP\majhi-uninstall.txt"' SW_HIDE
      ClearErrors
      FileOpen $1 "$TEMP\majhi-uninstall.txt" r
      ${if} ${Errors}
        MessageBox MB_OK|MB_ICONEXCLAMATION "majhi is uninstalled, but its client protection service is still there because Windows did not get an administrator's yes. Install majhi again and uninstall it to remove the service." /SD IDOK
      ${else}
        FileRead $1 $2
        FileClose $1
        Delete "$TEMP\majhi-uninstall.txt"
        ${if} $2 != "ok$\r$\n"
          MessageBox MB_OK|MB_ICONEXCLAMATION "majhi is uninstalled, but some of its client protection is still on this computer: $2" /SD IDOK
        ${endIf}
      ${endIf}
    ${endIf}
  ${endIf}
!macroend
