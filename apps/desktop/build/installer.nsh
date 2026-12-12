; electron-builder includes this in the Windows installer (electron-builder.yml, nsis.include).

!include "FileFunc.nsh"

; A new install offers client protection, default yes: the host helper asks Windows for an administrator's yes
; (one prompt) and sets up the service, which then closes the owner's folders to client workspaces in the
; background. No, or No to Windows, still installs majhi; the owner can turn protection on later in majhi. A silent
; install (/S) sets it up only when asked with /protect. An update never asks here: majhi offers the new service in
; the app, with the same one prompt, and the service never copies a new version of itself.
!macro customInstall
  ${ifNot} ${isUpdated}
    StrCpy $R3 "yes"
    ${if} ${Silent}
      ${GetParameters} $R1
      ClearErrors
      ${GetOptions} $R1 "/protect" $R2
      ${if} ${Errors}
        StrCpy $R3 "no"
      ${endIf}
    ${else}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 "Protect client workspaces (recommended)?$\r$\n$\r$\nWindows will ask once so majhi can give each client workspace its own private Windows user. Client agents then cannot see your files or each other's." IDYES +2
      StrCpy $R3 "no"
    ${endIf}
    ${if} $R3 == "yes"
      ExecShellWait "" "$INSTDIR\resources\majhi\bin\majhi-host.exe" "protection on" SW_HIDE
    ${endIf}
  ${endIf}
!macroend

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
