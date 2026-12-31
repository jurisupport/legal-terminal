Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!define TITLE "Legal Terminal + Ulanzi"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LegalTerminalUlanziTasks"
Name "${TITLE}"
OutFile "Legal-Terminal-Ulanzi-Tasks-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\LegalTerminal-Ulanzi-Tasks"
RequestExecutionLevel user
Icon "icon.ico"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
!define MUI_WELCOMEPAGE_TITLE "리걸터미널과 울란지 작업 탭 설치"
!define MUI_WELCOMEPAGE_TEXT "Windows 10·11 x64용입니다. 설치 전 작업을 저장하고 기존 리걸터미널과 덱 프로그램, Ulanzi Studio를 종료하세요.$\r$\n$\r$\n기존 앱과 별도 폴더에 설치됩니다. 같은 Windows 계정의 설정과 업무 자료를 사용합니다. Python을 따로 설치할 필요가 없습니다."
!define MUI_FINISHPAGE_TITLE "설치가 완료되었습니다"
!define MUI_FINISHPAGE_TEXT "D200을 USB로 연결하세요. 다음부터는 바탕 화면에서 Legal Terminal + Ulanzi를 실행하세요.$\r$\n$\r$\n11번 작업에서 0·1번으로 할 일을 선택합니다. 6번은 AI에 바로 전송하며 7번은 완료 확인입니다. 12번 보드에서 결과를 확인하세요."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "앱과 덱 함께 실행"
!define MUI_FINISHPAGE_RUN_FUNCTION StartDeck
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Korean"
Function StartDeck
    SetOutPath "$INSTDIR\deck"
    Exec '"$INSTDIR\deck\python.exe" -B "$INSTDIR\deck\launch.py"'
FunctionEnd
Section
    ${IfNot} ${RunningX64}
        MessageBox MB_ICONSTOP "Windows 64비트가 필요합니다."
        Abort
    ${EndIf}
    SetOutPath "$INSTDIR\app"
    File /r "artifacts\win-unpacked\*"
    SetOutPath "$INSTDIR\deck"
    File /r "deck\*"
    nsExec::ExecToLog '"$INSTDIR\deck\python.exe" -B "$INSTDIR\deck\ulanzi_board.py" --check-env'
    Pop $0
    StrCmp $0 "0" ready
        MessageBox MB_ICONSTOP "덱 실행 환경을 확인할 수 없습니다. 설치 상세 내역을 확인하세요."
        Abort
    ready:
    CreateShortcut "$DESKTOP\${TITLE}.lnk" "$INSTDIR\deck\python.exe" '-B "$INSTDIR\deck\launch.py"' "$INSTDIR\app\legal-terminal.exe"
    CreateShortcut "$SMPROGRAMS\${TITLE}.lnk" "$INSTDIR\deck\python.exe" '-B "$INSTDIR\deck\launch.py"' "$INSTDIR\app\legal-terminal.exe"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${TITLE}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\app\legal-terminal.exe"
SectionEnd
Section "Uninstall"
    Delete "$DESKTOP\${TITLE}.lnk"
    Delete "$SMPROGRAMS\${TITLE}.lnk"
    !include "remove-files.nsh"
    Delete "$INSTDIR\Uninstall.exe"
    RMDir "$INSTDIR"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
SectionEnd
