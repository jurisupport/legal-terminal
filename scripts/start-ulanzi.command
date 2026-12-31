#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"
app="$PWD/dist/mac-ulanzi/mac-arm64/legal-terminal.app"
# Keep an already-open app intact while the local navigation update is staged.
if [[ -x "$PWD/dist/mac-ulanzi-page/mac-arm64/legal-terminal.app/Contents/MacOS/legal-terminal" ]]; then
  app="$PWD/dist/mac-ulanzi-page/mac-arm64/legal-terminal.app"
elif [[ -x "$PWD/dist/mac-ulanzi-open/mac-arm64/legal-terminal.app/Contents/MacOS/legal-terminal" ]]; then
  app="$PWD/dist/mac-ulanzi-open/mac-arm64/legal-terminal.app"
fi
runner="$PWD/scripts/ulanzi_board.py"
deck="$(cd "$PWD/../ulanzi" && pwd)/.venv/bin/python"
if [[ ! -x "$deck" ]]; then echo "울란지 실행 파일을 찾을 수 없습니다. $deck"; exit 1; fi
port="${LT_DECK_BRIDGE_PORT:-17420}"
if [[ ! "$port" =~ ^[0-9]{1,5}$ ]] || (( 10#$port < 1 || 10#$port > 65535 )); then
  echo "잘못된 포트 번호"; exit 1
fi
listener() { /usr/sbin/lsof -nP -t -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | head -1 || true; }
pid="$(listener)"
if [[ -z "$pid" ]]; then
  # Use the installed release when available, keeping the local build as a fallback.
  installed="/Applications/legal-terminal.app"
  if [[ -x "$installed/Contents/MacOS/legal-terminal" ]] && "$deck" -I -B - "$installed" <<'PYVER'
import plistlib, sys
with open(sys.argv[1] + "/Contents/Info.plist", "rb") as f:
    info = plistlib.load(f)
v = info.get("CFBundleShortVersionString", "").split(".")
sys.exit(not (info.get("CFBundleIdentifier") == "kr.lawpid.legalterminal"
              and len(v) == 3 and all(x.isdigit() for x in v) and tuple(map(int, v)) >= (0, 1, 425)))
PYVER
  then
    app="$installed"
  fi
  if [[ ! -x "$app/Contents/MacOS/legal-terminal" ]]; then
    echo "리걸터미널을 먼저 실행한 뒤 다시 시도하세요."; exit 1
  fi
  open "$app"
  for ((n=0; n<80; n++)); do
    sleep .5
    pid="$(listener)"
    [[ -n "$pid" ]] && break
  done
fi
if [[ -z "$pid" ]]; then echo "앱 연결 대기 시간 초과. 앱 실행 상태를 확인하세요."; exit 1; fi
# A compatible app may already be running from Applications or another build folder.
exe="$(/bin/ps -p "$pid" -o comm= || true)"
"$deck" -I -B - "$port" "$exe" "$app" <<'PYCHECK'
import json, plistlib, re, sys
from http.client import HTTPConnection, HTTPException
from pathlib import Path
port, exe, local = int(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
try:
    if exe.parts[-3:] != ("Contents", "MacOS", "legal-terminal"):
        raise ValueError
    with (exe.parent.parent / "Info.plist").open("rb") as f:
        if plistlib.load(f).get("CFBundleIdentifier") != "kr.lawpid.legalterminal":
            raise ValueError
    conn = HTTPConnection("127.0.0.1", port, timeout=3)
    conn.request("GET", "/health")
    response = conn.getresponse()
    info = json.loads(response.read(8192))
    conn.close()
    if response.status != 200 or not isinstance(info, dict) or not info.get("ok") or info.get("app") != "legal-terminal" or info.get("port") != port:
        raise ValueError
except (OSError, ValueError, HTTPException, plistlib.InvalidFileException):
    sys.exit(f"포트 {port}에서 리걸터미널을 확인할 수 없습니다. 앱 연결 상태를 확인하세요.")
version = str(info.get("version", ""))
match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", version)
if exe.parents[2] != local and (not match or tuple(map(int, match.groups())) < (0, 1, 425)):
    sys.exit(f"실행 중인 리걸터미널 v{version}을 v0.1.425 이상으로 업데이트하세요.")
print(f"리걸터미널 v{version} 연결 확인 (포트 {port})")
PYCHECK
echo "legal-terminal 2번 길게 전체 지우기 · 4번 받아쓰기 시작/종료 · 11번 작업 · 0·1번 짧게 열기, 길게 선택 · 6번 AI 실행, 7번 할 일 완료 · 12번 보드에서 세션 확인 · 이 창에서 Ctrl+C를 누르면 덱이 종료됩니다."
exec "$deck" -B "$runner" "$@"
