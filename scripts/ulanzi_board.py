"""Run the D200 controller with agent input controls and active-tab completion."""
from contextlib import ExitStack
from dataclasses import replace
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ulanzi"))
import app as deck
import dictation
import input_controls
from input_controls import _MacAX


# Reserve the middle-left key for the active tab. Case and todo slots are separate.
deck.BOARD_SLOTS = (0, 1, 5)
COMPLETE_KEY = 6


def mac_legal_frontmost():
    try:
        with ExitStack() as stack:
            window = _MacAX(stack).front_window()
        return bool(window and window.legal)
    except (OSError, AttributeError, ValueError):
        return False


class BoardController(deck.LegalTerminalDeckController):
    def _run_input(self, index, action):
        if sys.platform == "win32" and action == "dictation":
            # Win+H toggles Windows voice typing. Don't drop the second press
            # just because the background scroll worker is still busy.
            result = dictation.trigger_os_dictation()
            self._mic_feedback_kind = "ok" if result.ok else "err"
            self._mic_feedback_until = time.monotonic() + (1.4 if result.ok else 3)
            return
        if sys.platform != "darwin" or action not in ("dictation", "clear_input"):
            return super()._run_input(index, action)
        if not mac_legal_frontmost():
            if action == "dictation":
                return super()._run_input(index, action)
            self._input_feedback[index] = ("에이전트 열기", time.monotonic() + 2)
            return

        # Dispatch each press directly. The generic worker drops a second tap
        # while busy, and AXValue does not reliably update React's textarea.
        mic = action == "dictation"
        trusted = dictation._mac_is_accessibility_trusted()
        # Command + Control + Shift + M (toggle) / K (clear prompt only).
        sent = trusted and dictation._mac_post_key(46 if mic else 40, 0x160000)
        now = time.monotonic()
        if mic:
            self._mic_feedback_kind = "ok" if sent else "err" if trusted else "perm"
            self._mic_feedback_until = now + (1.4 if sent else 3)
        else:
            message = "지우기 요청" if sent else "입력 실패" if trusted else "손쉬운 사용 허용"
            self._input_feedback[index] = (message, now + 2)

    def _build_mic_key(self, tiles, bindings):
        super()._build_mic_key(tiles, bindings)
        if self._mic_feedback_kind not in ("perm", "err") or time.monotonic() >= self._mic_feedback_until:
            key = deck.MIC_KEY_INDEX
            tiles[key] = replace(tiles[key], sub="받아쓰기 시작/종료")

    def _build_scroll_keys(self, tiles, bindings, page, total):
        super()._build_scroll_keys(tiles, bindings, page, total)
        # The base controller compares the press and release bindings. A tab
        # change while holding key 2 must not wipe the newly selected prompt.
        bindings[deck.CLEAR_KEY_INDEX].update(
            window=self.state.window_id, tab=self.state.active_session_id)

    def _active_review(self):
        state = self.state
        if not state.connected or state.fallback_only or not state.unified_board or state.window_id is None:
            return None, "앱 연결 확인"
        if not state.active_session_id:
            return None, "에이전트 열기"
        # activeSessionId is the tab id, not the saved conversation id.
        matches = [card for card in state.board_items if card.get("isLive")
                   and card.get("tabId") == state.active_session_id]
        if state.active_session_status == "working" or any(c.get("lane") == "running" for c in matches):
            return None, "작업 진행 중"
        if len(matches) != 1:
            return None, "확인 항목 없음"
        card = matches[0]
        key = card.get("overrideKey")
        if key in self._pending_done:
            return None, "저장 확인 중"
        if card.get("lane") == "done":
            return None, "이미 완료"
        if not key or card.get("lane") != "review" or card.get("lastTs") is None:
            return None, "확인 항목 없음"
        return {
            "type": "board_toggle_done", "activeOnly": True, "done": True,
            "windowId": state.window_id, "overrideKey": key, "tabId": card["tabId"],
            "sessionId": card.get("sessionId"), "lastTs": card["lastTs"],
        }, card.get("title") or state.active_session_title or "현재 에이전트"

    def _build_board_page(self, tiles, bindings):
        if self.scroll_mode == "done":
            self.scroll_mode = "chat"
        super()._build_board_page(tiles, bindings)
        action, label = self._active_review()
        color = deck.ACCENT_GREEN if action else deck.FG_MUTED
        tiles[COMPLETE_KEY] = deck.KeyTile(
            header="현재 탭" if action else "현재 탭 · 잠김", title="완료 처리", sub=label,
            bg="#103029" if action else deck.BG_DIM, fg=color, header_fg=color,
            sub_fg=deck.FG_PRIMARY, border=color, border_width=4, big_center=True,
        )
        bindings[COMPLETE_KEY] = {"kind": "complete_active", "action": action}

    def _execute_binding(self, binding, is_long):
        if binding["kind"] == "scroll_mode" and not is_long:
            super()._execute_binding(binding, False)
            if self.scroll_mode == "done":
                self.scroll_mode = "chat"
            return
        if binding["kind"] != "complete_active":
            return super()._execute_binding(binding, is_long)
        if self.page != "board" or self.prompt_mode or self.scroll_mode == "done":
            return
        action, label = self._active_review()
        now = time.monotonic()
        if not action or action != binding["action"]:
            self._board_message = (label if not action else "탭 변경·다시 누르기", now + 3)
            return
        key = action["overrideKey"]
        card = next(c for c in self.state.review_cards if c.get("overrideKey") == key)
        started = int(time.time() * 1000)
        if not self.bridge.send_action(action):
            self._board_message = ("미완료·탭 확인", now + 3)
            return
        self._pending_done[key] = (card, started, now + 12, self.state.window_id)
        self._board_message = ("", 0.0)


if __name__ == "__main__":
    if sys.platform == "win32":
        # Leave the shared scrolling and document shortcuts unchanged.
        clear_script = Path(__file__).with_name("ulanzi-windows") / "clear.ps1"
        input_controls._WIN_FIELD = ("if ($action -eq 'clear_input') {\n" +
            clear_script.read_text(encoding="utf-8-sig") + "\nreturn\n}\n" + input_controls._WIN_FIELD)
    deck.LegalTerminalDeckController = BoardController
    deck.main()
