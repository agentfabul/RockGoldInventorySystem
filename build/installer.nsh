; RockGold Inventory: custom NSIS steps, included through "nsis.include" in build/electron-builder.json.
;
; LAN mode (docs/adr/0004-lan-mode.md): the server PC accepts HTTPS connections from client PCs.
; The installer adds one inbound Windows Firewall rule for the installed exe, on the Private profile only
; (never Domain or Public), and the uninstaller removes it.
;
; The installer is per-user by default ("perMachine": false), so it usually runs without admin rights and
; netsh fails with "requires elevation". That is expected and must never fail the install: the result is only
; written to the install log. Without the rule, Windows shows its own firewall prompt the first time the LAN
; server starts; an administrator ticks "Private networks" only (see README, "Setting up LAN mode").
; If the user picks "Anyone who uses this computer" on the install-mode page, the installer is elevated and
; the rule is added.
;
; Data is never touched here: deleteAppDataOnUninstall stays false in electron-builder.json.

!define RG_FW_RULE "RockGold Inventory (LAN)"

!macro customInstall
  Push $0
  Push $1
  ; Delete first so reinstalling or updating (possibly to another folder) never leaves duplicate rules.
  ; Without admin rights this fails and any existing rule is simply kept.
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${RG_FW_RULE}"'
  Pop $0 ; exit code
  Pop $1 ; output
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="${RG_FW_RULE}" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" protocol=TCP localport=4500 remoteip=localsubnet profile=private enable=yes description="RockGold Inventory LAN server (Private networks only)"'
  Pop $0
  Pop $1
  ${if} $0 == 0
    DetailPrint "Windows Firewall: added inbound rule '${RG_FW_RULE}' (Private networks only)."
  ${else}
    DetailPrint "Windows Firewall rule not added (exit $0, admin rights needed). Windows will ask when the LAN server first starts."
  ${endif}
  Pop $1
  Pop $0
!macroend

!macro customUnInstall
  ; Also runs when an update replaces this version. Keep the rule then: the new version's customInstall
  ; refreshes it. Failure without admin rights is ignored.
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${RG_FW_RULE}"'
    Pop $0
    Pop $1
    Pop $1
    Pop $0
  ${endIf}
!macroend
