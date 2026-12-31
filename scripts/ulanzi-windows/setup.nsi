Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
Name "Ulanzi Deck · legal-terminal"
OutFile "Ulanzi-Deck-Setup-413-x64.exe"
InstallDir "$LOCALAPPDATA\Programs\Ulanzi-Deck-413-${BUILD_ID}"
RequestExecutionLevel user
Icon "icon.ico"
SetCompressor zlib
ShowInstDetails show
!define MUI_WELCOMEPAGE_TITLE "울란지 D200 제어 프로그램 설치"
!define MUI_WELCOMEPAGE_TEXT "Windows 10·11 x64용입니다. 기존 legal-terminal 앱과 사건 자료는 그대로 유지됩니다.$\r$\n$\r$\n기존 덱 프로그램과 Ulanzi Studio를 종료하세요. 설치 중 Python과 USB·화면 표시 모듈을 내려받으므로 인터넷 연결이 필요합니다."
!define MUI_FINISHPAGE_TITLE "울란지 덱 설치 완료"
!define MUI_FINISHPAGE_TEXT "legal-terminal을 열고 D200을 USB로 연결하세요. 다시 실행할 때는 바탕 화면의 Ulanzi Deck 413을 사용하세요.$\r$\n$\r$\n2번은 짧게 모드 전환, 0.8초 길게 입력 지우기입니다. 4번은 Windows 음성 입력 시작과 종료입니다. 11번 작업에서 6번은 AI 실행, 7번은 할 일 완료입니다. 12번 보드에서 AI 결과를 확인합니다."
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "울란지 덱 실행"
!define MUI_FINISHPAGE_RUN_FUNCTION StartDeck
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_LANGUAGE "Korean"
Function StartDeck
    SetOutPath "$INSTDIR"
    Exec '"$INSTDIR\python.exe" -B "$INSTDIR\ulanzi_board.py"'
FunctionEnd
Section
    ${IfNot} ${RunningX64}
        MessageBox MB_ICONSTOP "Windows 64비트가 필요합니다."
        SetErrorLevel 1
        Abort
    ${EndIf}
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "runtime.json"
    File "install.ps1"
    File "controller.zip"
    DetailPrint "필수 구성 요소 다운로드 및 검증 중..."
    ${DisableX64FSRedirection}
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\install.ps1" -Destination "$INSTDIR"'
    Pop $0
    ${EnableX64FSRedirection}
    StrCmp $0 "0" success
        MessageBox MB_ICONSTOP "설치하지 못했습니다. 인터넷 연결과 설치 상세 내역을 확인하세요."
        SetErrorLevel 1
        Abort
    success:
    SetOutPath "$INSTDIR"
    CreateShortcut "$DESKTOP\Ulanzi Deck 413.lnk" "$INSTDIR\python.exe" '-B "$INSTDIR\ulanzi_board.py"' "$INSTDIR\icon.ico"
    CreateShortcut "$SMPROGRAMS\Ulanzi Deck 413.lnk" "$INSTDIR\python.exe" '-B "$INSTDIR\ulanzi_board.py"' "$INSTDIR\icon.ico"
SectionEnd
