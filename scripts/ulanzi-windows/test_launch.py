"""Use an isolated loopback port. Never start an app or contact a real workspace."""
import json
from pathlib import Path
import sys
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread
from unittest.mock import patch
if not Path(__file__).with_name("bridge_client.py").is_file():
    sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "ulanzi"))
import launch


class State(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200 if self.path == "/state" else 404)
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "state": self.server.snapshot}).encode())

    def log_message(self, *args):
        pass


class LaunchTests(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), State)
        self.addCleanup(self.server.server_close)
        self.port = self.server.server_port
        self.server.snapshot = {"todoControls": True}
        Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.enterContext(patch.dict("os.environ", LT_DECK_BRIDGE_PORT=str(self.port)))
        self.spawn = self.enterContext(patch.object(launch.subprocess, "Popen"))
        self.run = self.enterContext(patch.object(launch.runpy, "run_module"))

    def test_existing_task_app(self):
        launch.start()
        self.spawn.assert_not_called()
        self.run.assert_called_once_with("ulanzi_board", run_name="__main__")

    def test_older_app_stays_open(self):
        self.server.snapshot = {}
        with self.assertRaises(RuntimeError):
            launch.start()
        self.spawn.assert_not_called()
        self.run.assert_not_called()

    def test_start_and_wait(self):
        with patch.object(launch, "workspace", side_effect=["absent", "starting", "ready"]), \
                patch.object(launch.time, "sleep"), \
                patch.object(launch.subprocess, "CREATE_NEW_PROCESS_GROUP", 512, create=True):
            launch.start()
        self.spawn.assert_called_once()
        self.assertEqual(self.spawn.call_args.args[0][0], str(Path(launch.__file__).resolve().parents[1] / "app" / "legal-terminal.exe"))
        self.run.assert_called_once()


if __name__ == '__main__':
    unittest.main()
