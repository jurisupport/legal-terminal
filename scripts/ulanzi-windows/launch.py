"""Start the task-enabled Windows workspace and its D200 controller together."""
import ctypes
import json
from http.client import HTTPConnection, HTTPException
from pathlib import Path
import runpy
import subprocess
import time

from bridge_client import LegalTerminalBridge


def workspace(port):
    connection = HTTPConnection("127.0.0.1", port, timeout=1)
    try:
        connection.request("GET", "/state")
        response = connection.getresponse()
        if response.status == 503:
            return "starting"
        payload = json.loads(response.read())
        if response.status == 200 and payload.get("ok") and payload["state"].get("todoControls") is True:
            return "ready"
    except ConnectionRefusedError:
        return "absent"
    except (HTTPException, OSError, ValueError, KeyError, AttributeError):
        pass
    finally:
        connection.close()
    return "incompatible"


def start():
    port = LegalTerminalBridge().port
    status = workspace(port)
    if status == "absent":
        app = Path(__file__).resolve().parents[1] / "app" / "legal-terminal.exe"
        subprocess.Popen([str(app)], cwd=app.parent, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
    deadline = time.monotonic() + 60
    while status in ("absent", "starting") and time.monotonic() < deadline:
        time.sleep(0.5)
        status = workspace(port)
    if status != "ready":
        raise RuntimeError(f"작업 탭을 지원하는 앱에 연결할 수 없습니다. (포트 {port})\n"
                           "작업을 저장하고 기존 리걸터미널을 종료한 뒤 Legal Terminal + Ulanzi를 다시 실행하세요.")
    print("11번 작업  |  6번 AI 실행  |  7번 완료  |  12번 보드  |  Ctrl+C 덱 종료", flush=True)
    runpy.run_module("ulanzi_board", run_name="__main__")


if __name__ == "__main__":
    try:
        start()
    except Exception as error:
        ctypes.windll.user32.MessageBoxW(None, str(error), "Legal Terminal + Ulanzi", 0x10)
        raise
