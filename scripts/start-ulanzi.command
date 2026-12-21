#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
app="$PWD/dist/mac-dictation/mac-arm64/legal-terminal.app"
runner="$PWD/scripts/ulanzi_board.py"
deck="$(cd "$PWD/../ulanzi" && pwd)/.venv/bin/python"
if [[ ! -x "$deck" ]]; then echo "울란지 실행 파일을 찾을 수 없습니다. $deck"; exit 1; fi
port="${LT_DECK_BRIDGE_PORT:-17420}"
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]]; then echo "잘못된 포트 번호"; exit 1; fi
if [[ ! -x "$app/Contents/MacOS/legal-terminal" ]]; then
  echo "수정 앱을 찾을 수 없습니다. $app"; exit 1
fi
listener() { /usr/sbin/lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -1 || true; }
pid="$(listener)"
if [[ -z "$pid" ]]; then
  open -n "$app"
  for ((n=0; n<80; n++)); do
    sleep .5
    pid="$(listener)"
    [[ -n "$pid" ]] && break
  done
fi
if [[ -z "$pid" ]]; then echo "앱 연결 대기 시간 초과. 앱 실행 상태를 확인하세요."; exit 1; fi
if ! /usr/sbin/lsof -a -p "$pid" -d txt -Fn 2>/dev/null | grep -Fx "n$app/Contents/MacOS/legal-terminal" >/dev/null; then
  echo "기존 앱이 포트 $port 사용 중입니다. 작업을 저장하고 기존 legal-terminal을 ⌘Q로 종료한 뒤 다시 실행하세요."
  exit 1
fi
echo "legal-terminal 보드 6번 완료 처리 · 7번 다음 할일 · Mac 받아쓰기 연결 · 이 창에서 Ctrl+C를 누르면 덱이 종료됩니다."
exec "$deck" -B "$runner" "$@"
