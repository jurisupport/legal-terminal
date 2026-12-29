"""Run with ../ulanzi/.venv/bin/python -B scripts/verify-ulanzi-board.py."""
import unittest
from unittest.mock import Mock, call, patch
from ulanzi_board import BoardController, deck, dictation


def card(tab, lane="review"):
    return dict(tabId=tab, isLive=True, title="대화 " + tab, overrideKey="tab:" + tab,
                sessionId="chat:" + tab, lastTs=90, lane=lane)


class BoardTests(unittest.TestCase):
    def setUp(self):
        self.bridge = Mock()
        self.d = BoardController(self.bridge)
        self.d.page = "board"
        self.d.state = deck.BridgeState(connected=True, unified_board=True, window_id=3,
            active_session_id="6", board_items=[card(str(i)) for i in range(8)])
        self.d.selected_review_key = "tab:1"

    def render(self):
        tiles, self.d._key_bindings, _ = self.d.build_screen()
        return tiles[6], self.d._key_bindings.get(6)

    def test_active_not_last_selected_or_first_page(self):
        tile, binding = self.render()
        self.assertEqual((tile.title, tile.sub), ("완료 처리", "대화 6"))
        self.d._execute_binding(binding, False)
        self.d._execute_binding(binding, False)
        self.bridge.send_action.assert_called_once_with(dict(type="board_toggle_done",
            activeOnly=True, windowId=3, overrideKey="tab:6", tabId="6",
            sessionId="chat:6", lastTs=90, done=True))
        self.assertIn("tab:6", self.d._pending_done)
        self.assertEqual(self.render()[0].sub, "저장 확인 중")
        with patch("app.completion_saved", return_value=True):
            self.d.state.board_items[6]["lane"] = "done"
            self.d._check_completions(self.d.state)
        self.assertEqual(self.d._board_message[0], "완료 저장됨")
        self.assertEqual(self.render()[0].sub, "이미 완료")

    def test_stale_press_or_no_target(self):
        for changes in [dict(active_session_id=None),dict(active_session_id="2"),
                        dict(window_id=4),dict(active_session_status="working"),
                        dict(connected=False),dict(fallback_only=True),
                        dict(board_items=[card("6", "running")]),
                        dict(board_items=[card("6", "done")]),
                        dict(board_items=[card("6"),card("6")]),
                        dict(board_items=[dict(card("6"),lastTs=91)])]:
            with self.subTest(changes=changes):
                _, binding = self.render()
                self.d.handle_input(deck.InputEvent(6,"button","press",0))
                with patch.multiple(self.d.state, **changes):
                    self.d._execute_binding(binding, False)
                    self.render()
                    self.d.handle_input(deck.InputEvent(6,"button","release",0))
                self.bridge.send_action.assert_not_called()

    def test_navigation_and_send_failure(self):
        self.bridge.send_action.return_value = False
        self.d._execute_binding(self.render()[1], False)
        self.assertFalse(self.d._pending_done)
        self.d._execute_binding(self.d._key_bindings[7], True)
        self.assertEqual(self.bridge.send_action.call_args.args[0]["type"], "focus_session")
        self.d.page = "tasks"
        self.assertIsNone(self.render()[1])
        self.assertNotIn(7, self.d._key_bindings)
        self.d.page = "board"
        self.d.state.board_items.extend(card(str(i), "done") for i in range(10, 14))
        self.d.scroll_mode = "done"
        self.assertEqual(self.render()[1]["kind"], "complete_active")
        self.assertEqual(self.d.scroll_mode, "chat")
        self.assertEqual(self.d._key_bindings[7]["kind"], "next_attention")
        self.assertEqual(deck.BOARD_SLOTS, (0,1,5))

    def test_side_by_side_and_pagination(self):
        visible = []
        for page in range(3):
            self.d.board_page_idx = page
            tiles, bindings, _ = self.d.build_screen()
            self.assertEqual(tiles[6].title, "완료 처리")
            self.assertEqual(tiles[7].title, "다음 확인 ▶")
            self.assertEqual(bindings[7]["kind"], "next_attention")
            visible += [bindings[slot]["card"]["tabId"] for slot in (0,1,5) if slot in bindings]
        self.assertEqual(visible, list("01234567"))
        self.d.selected_review_key = "tab:2"
        for backwards, target, page in [(False,"3",1),(True,"2",0)]:
            self.d._execute_binding(bindings[7], backwards)
            self.assertEqual(self.bridge.send_action.call_args.args[0]["tabId"], target)
            self.assertEqual(self.d.board_page_idx, page)

    def test_switch_skips_completed_cards(self):
        self.d.state.board_items.append(card("9", "done"))
        for page in ("board", "cases", "tasks"):
            self.d.page = page
            for mode in ("document", "list", "chat"):
                self.render()
                self.d._execute_binding(self.d._key_bindings[2], False)
                tiles, bindings, _ = self.d.build_screen()
                self.assertEqual(self.d.scroll_mode, mode)
                self.assertNotEqual(tiles[2].title, "완료 목록")
                self.assertNotEqual(bindings[3]["list"], "done")
                if page == "board":
                    self.assertEqual(bindings[6]["kind"], "complete_active")
                    self.assertEqual(bindings[7]["kind"], "next_attention")

    @patch("ulanzi_board.sys.platform", "win32")
    @patch.object(dictation, "_windows_shortcut")
    def test_windows_mic_and_clear(self, send):
        self.render()
        self.d._input_busy = True
        for _ in range(2):
            self.d._execute_binding(self.d._key_bindings[4], False)
        self.assertEqual(send.call_args_list, [call("win+h", 0x5B, 0x48)] * 2)
        with patch.object(deck.LegalTerminalDeckController, "_run_input") as worker:
            self.d._execute_binding(self.d._key_bindings[2], True)
            worker.assert_called_once_with(2, "clear_input")

    @patch("ulanzi_board.sys.platform", "darwin")
    @patch("ulanzi_board._MacAX")
    @patch.object(dictation, "_mac_is_accessibility_trusted", return_value=True)
    @patch.object(dictation, "_mac_post_key", return_value=True)
    @patch.object(deck.LegalTerminalDeckController, "_run_input")
    def test_mac_shortcuts(self, original, post, trusted, ax):
        ax.return_value.front_window.return_value.legal = True
        self.render()
        def press(key, seconds):
            with patch("time.monotonic", return_value=10):
                self.d.handle_input(deck.InputEvent(key, "button", "press", 0))
            with patch("time.monotonic", return_value=10 + seconds):
                self.d.handle_input(deck.InputEvent(key, "button", "release", 0))
        press(2, 0.7)
        post.assert_not_called()
        self.assertEqual(self.d.scroll_mode, "document")
        press(2, 0.9)
        self.assertEqual(self.d.scroll_mode, "document")
        post.assert_called_once_with(40, 0x160000)
        with patch("time.monotonic", return_value=10):
            self.d.handle_input(deck.InputEvent(2, "button", "press", 0))
        self.d.state.active_session_id = "5"
        self.render()
        with patch("time.monotonic", return_value=11):
            self.d.handle_input(deck.InputEvent(2, "button", "release", 0))
        self.assertEqual(post.call_count, 1)
        self.d._input_busy = True
        press(4, 0.1)
        press(4, 0.1)
        self.assertEqual(post.call_args_list[1:], [call(46, 0x160000)] * 2)
        original.assert_not_called()
        trusted.return_value = False
        press(2, 1)
        self.assertIn("허용", self.d._input_feedback[2][0])
        ax.return_value.front_window.return_value.legal = False
        press(2, 1)
        self.assertEqual(post.call_count, 3)
        press(4, 0.1)
        original.assert_called_once_with(4, "dictation")


if __name__ == "__main__":
    unittest.main()
