"""Run the D200 controller with the legal-terminal Mac menu and active-tab completion."""
from contextlib import ExitStack
from dataclasses import replace
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ulanzi"))
import app as deck
import dictation
from input_controls import _MacAX


# Both review lists share a page cursor, selection and next/previous navigation.
# Reserve the middle-left key for the active tab. Case and todo slots are separate.
FULL_SLOTS = deck.BOARD_SLOTS
deck.BOARD_SLOTS = (0, 1, 5)
COMPLETE_KEY = 6
NEXT_KEY = 7


def toggle_dictation():
    # The legal-terminal menu shortcut avoids walking Electron's accessibility tree.
    # Keep the existing OS shortcut/menu path for GPT and other foreground apps.
    if sys.platform == "darwin" and dictation._mac_is_accessibility_trusted():
        try:
            with ExitStack() as stack:
                window = _MacAX(stack).front_window()
            if window and window.legal:
                # kVK_ANSI_M, Command + Control + Shift
                if dictation._mac_post_key(46, (1 << 20) | (1 << 18) | (1 << 17)):
                    return dictation.DictationResult(True, "legal_terminal_mac_dictation")
        except (OSError, AttributeError, ValueError):
            pass
    return dictation.trigger_os_dictation()


class BoardController(deck.LegalTerminalDeckController):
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

    def _build_board_page(self, tiles, bindings, *, review_only=False):
        if self.scroll_mode == "done":
            # Completed cards have their own page cursor and no completion button.
            slots = deck.BOARD_SLOTS
            try:
                deck.BOARD_SLOTS = FULL_SLOTS
                return super()._build_board_page(tiles, bindings, review_only=review_only)
            finally:
                deck.BOARD_SLOTS = slots
        super()._build_board_page(tiles, bindings, review_only=review_only)
        tiles[NEXT_KEY] = replace(tiles[NEXT_KEY], title="다음 할일 ▶")
        action, label = self._active_review()
        color = deck.ACCENT_GREEN if action else deck.FG_MUTED
        tiles[COMPLETE_KEY] = deck.KeyTile(
            header="현재 탭" if action else "현재 탭 · 잠김", title="완료 처리", sub=label,
            bg="#103029" if action else deck.BG_DIM, fg=color, header_fg=color,
            sub_fg=deck.FG_PRIMARY, border=color, border_width=4, big_center=True,
        )
        bindings[COMPLETE_KEY] = {"kind": "complete_active", "action": action}

    def _execute_binding(self, binding, is_long):
        if binding["kind"] != "complete_active":
            return super()._execute_binding(binding, is_long)
        reviewing = self.page == "board" or (self.page == "tasks" and not self.show_todos)
        if not reviewing or self.prompt_mode or self.scroll_mode == "done":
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
    deck.LegalTerminalDeckController = BoardController
    deck.trigger_os_dictation = toggle_dictation
    deck.main()
