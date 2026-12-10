; RockGold Inventory: custom NSIS steps, included through "nsis.include" in build/electron-builder.json.
;
; LAN mode (docs/adr/0004-lan-mode.md, docs/adr/0005-easy-lan-pairing.md): the server PC accepts HTTPS
; connections from client PCs on TCP 4500 and answers "is there a server here?" discovery queries on UDP 4501.
; The installer adds two inbound Windows Firewall rules for the installed exe, on the Private profile and the
; local subnet only (never Domain or Public), and the uninstaller removes both:
;   "RockGold Inventory (LAN)"            TCP 4500  the LAN server
;   "RockGold Inventory (LAN discovery)"  UDP 4501  discovery (no secrets; replies only while the server runs)
;
; The installer is per-user by default ("perMachine": false), so it usually runs without admin rights and
; netsh fails with "requires elevation". That is expected and must never fail the install: the result is only
; written to the install log. Without the rules, Windows shows its own firewall prompt the first time the LAN
; server starts; an administrator ticks "Private networks" only (see README, "Setting up LAN mode").
; If the user picks "Anyone who uses this computer" on the install-mode page, the installer is elevated and
; the rules are added.
;
; A real uninstall (not an update) also removes the "Start with Windows" entry if it starts this installed exe.
;
; Data is never touched here: deleteAppDataOnUninstall stays false in electron-builder.json.

!define RG_FW_RULE "RockGold Inventory (LAN)"
!define RG_FW_RULE_UDP "RockGold Inventory (LAN discovery)"
; Start with Windows: value name written by app.setLoginItemSettings (LOGIN_ITEM_NAME in electron/server-pc.js).
!define RG_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define RG_LOGIN_ITEM "RockGold Inventory"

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
  ; Discovery (1.4.0+): same pattern, UDP 4501.
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${RG_FW_RULE_UDP}"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="${RG_FW_RULE_UDP}" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" protocol=UDP localport=4501 remoteip=localsubnet profile=private enable=yes description="RockGold Inventory LAN server discovery (Private networks only)"'
  Pop $0
  Pop $1
  ${if} $0 == 0
    DetailPrint "Windows Firewall: added inbound rule '${RG_FW_RULE_UDP}' (Private networks only)."
  ${else}
    DetailPrint "Windows Firewall rule '${RG_FW_RULE_UDP}' not added (exit $0, admin rights needed). Client PCs can still connect by typing the server's address."
  ${endif}
  Pop $1
  Pop $0
!macroend

!macro customUnInstall
  ; Also runs when an update replaces this version. Keep the rules then: the new version's customInstall
  ; refreshes them. Failure without admin rights is ignored.
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${RG_FW_RULE}"'
    Pop $0
    Pop $1
    nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="${RG_FW_RULE_UDP}"'
    Pop $0
    Pop $1
    ; "Start with Windows" (electron/server-pc.js): remove the login entry only if it starts this installed exe,
    ; so a portable copy's entry is left alone.
    ReadRegStr $0 HKCU "${RG_RUN_KEY}" "${RG_LOGIN_ITEM}"
    ${if} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --hidden'
      DeleteRegValue HKCU "${RG_RUN_KEY}" "${RG_LOGIN_ITEM}"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${RG_LOGIN_ITEM}"
    ${endif}
    Pop $1
    Pop $0
  ${endIf}
!macroend
