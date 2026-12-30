"""Synthetic button events only. Run with ../ulanzi/.venv/bin/python -B."""
import unittest
from unittest.mock import Mock
from ulanzi_board import BoardController, deck


class TaskKeys(unittest.TestCase):
    def setUp(self):
        self.bridge = Mock()
        self.d = BoardController(self.bridge)
        self.d.state = deck.LegalTerminalBridge._parse_live_state({
            "windowId": 4, "todoControls": True,
            "board": {"items": [{"lane": "review", "title": "결과", "tabId": "t"}]},
            "todos": {"counts": {"total": 5, "today": 1, "overdue": 1, "priority": 4},
                      "items": [
                          dict(id="a", title="준비서면 작성", isOverdue=True, dueDate="2026-12-27"),
                          dict(id="b", title="의뢰인 전화", isToday=True, isCurrentCase=True),
                          dict(id="c", title="상담", status="in_progress"),
                          dict(id="d", title="기록 검토", isImportant=True),
                          dict(id="e", title="기타"),
                      ]},
        })

    def render(self):
        tiles, self.d._key_bindings, _ = self.d.build_screen()
        self.assertEqual(set(tiles), set(range(13)))
        return tiles

    def press(self, key, long=False):
        self.render()
        self.d.handle_input(deck.InputEvent(key, "button", "press", 0))
        if long:
            start, binding = self.d._press_times[key]
            self.d._press_times[key] = start - 1, binding
        self.d.handle_input(deck.InputEvent(key, "button", "release", 0))
        return self.render()

    def sent(self, action, target=None):
        payload = self.bridge.send_action.call_args.args[0]
        self.assertEqual((payload["type"], payload.get("todoId"), payload["windowId"]), (action, target, 4))
        self.bridge.send_action.reset_mock()
        return payload

    def test_navigation_and_priority(self):
        self.press(12)
        tiles = self.press(11)
        self.assertEqual(tiles[0].title, "준비서면 작성")
        self.assertIn("오늘 1", tiles[11].sub)
        self.assertEqual(tiles[6].title, "AI 실행")
        self.press(8, True)
        self.assertEqual(self.d.todo_page_idx, 1)
        self.press(11)
        self.assertEqual(self.d.todo_page_idx, 0)
        self.assertEqual({t["id"] for t in self.d._filtered_todos()}, set("abcd"))
        for expected in ("a","b","b","c","abcde","abcd"):
            self.press(5)
            self.assertEqual({t["id"] for t in self.d._filtered_todos()}, set(expected))
        self.bridge.send_action.assert_not_called()
        for page in (11, 10, 12):
            self.press(page)
            self.press(11, True)
            self.assertEqual(self.sent("open_todos")["filter"], "open")

    def test_selection_and_board_alerts(self):
        self.d.state.pending_permissions = [dict(sessionId="s", requestId="r")]
        tiles = self.press(11)
        self.assertIn("응답", tiles[12].sub)
        self.press(1, True)
        self.assertEqual(self.d.selected_todo_id, "b")
        self.bridge.send_action.assert_not_called()
        self.press(13, True)
        self.sent("todo_manual_next", "b")
        self.press(13)
        self.sent("todo_start", "b")
        self.press(0)
        self.sent("todo_start", "a")
        self.press(5, True)
        self.sent("todo_create")
        self.press(12)
        self.assertTrue(self.d.prompt_mode)
        self.press(11)
        self.assertFalse(self.d.prompt_mode)

    def test_short_opens_long_only_selects_for_both_slots(self):
        self.press(11)
        for key, target in [(1, "b"), (0, "a")]:
            self.press(key)
            self.sent("todo_start", target)
            self.assertEqual(self.d.selected_todo_id, target)
        for key, target in [(1, "b"), (0, "a")]:
            self.press(key, True)
            self.assertEqual(self.d.selected_todo_id, target)
            self.bridge.send_action.assert_not_called()

    def test_timeout_allows_navigation_but_not_mutation(self):
        self.d.state.todos_error = "timeout"
        self.press(11)
        self.press(1)
        self.sent("todo_start", "b")
        self.press(6)
        self.press(6, True)
        self.press(7, True)
        self.bridge.send_action.assert_not_called()
        self.d.state.todos_has_token = False
        self.press(0)
        self.bridge.send_action.assert_not_called()

    def test_card_refresh_accepts_same_id_but_not_a_replacement(self):
        self.press(11)
        for change in ({"isCurrentCase": True}, {"id": "x"}):
            self.d.handle_input(deck.InputEvent(1, "button", "press", 0))
            self.d.state.todo_items[1] = {**self.d.state.todo_items[1], **change}
            self.render()
            self.d.handle_input(deck.InputEvent(1, "button", "release", 0))
        self.bridge.send_action.assert_called_once()
        self.sent("todo_start", "b")

    def test_35_priority_pages_and_repeated_case(self):
        self.d.state.todo_items = [
            dict(id=str(i), title=f"검토 {i}", isToday=i < 70,
                 caseId="same" if i in (1, 9) else f"case-{i}") for i in range(118)
        ]
        self.press(11)
        self.press(2)
        self.press(2)
        for page in range(35):
            self.assertEqual(self.d.todo_page_idx, page)
            for key in (0, 1):
                target = str(page * 2 + key)
                self.press(key, True)
                self.bridge.send_action.assert_not_called()
                self.press(key)
                self.sent("todo_start", target)
            self.press(8)
        self.assertEqual(self.d.todo_page_idx, 0)
        self.press(3)
        self.assertEqual(self.d.todo_page_idx, 34)

    def test_run_toggle_and_confirm(self):
        self.press(11)
        self.press(6)
        self.sent("todo_run_ai", "a")
        self.press(6, True)
        self.assertEqual(self.sent("todo_set_status", "a")["status"], "in_progress")
        self.assertEqual(self.press(7)[6].title, "취소")
        self.press(6)
        self.press(7)
        self.bridge.send_action.assert_not_called()
        self.press(7)
        self.assertEqual(self.sent("todo_set_status", "a")["status"], "completed")
        self.press(1, True)
        self.press(7, True)
        self.assertEqual(self.sent("todo_set_status", "b")["status"], "completed")

    def test_stale_confirmation_and_hold(self):
        self.press(11)
        self.press(7)
        self.d.state.todo_items.pop(0)
        self.press(7)
        self.d.handle_input(deck.InputEvent(7, "button", "press", 0))
        self.d.state.window_id = 5
        self.render()
        self.d.handle_input(deck.InputEvent(7, "button", "release", 0))
        self.bridge.send_action.assert_not_called()

    def test_wide_hold_and_background_board_do_not_retarget(self):
        self.press(11)
        self.d.handle_input(deck.InputEvent(13, "button", "press", 0))
        start, binding = self.d._press_times[13]
        self.d._press_times[13] = start - 1, binding
        self.d.state.todo_items.pop(0)
        self.render()
        self.d.handle_input(deck.InputEvent(13, "button", "release", 0))
        self.bridge.send_action.assert_not_called()
        self.d.state.board_open = True
        self.bridge.fetch_state.return_value = self.d.state
        self.d._sync_state()
        self.assertEqual(self.d.page, "tasks")

    def test_toggle_back_and_reject_offline_completion(self):
        self.press(11)
        self.press(8, True)
        self.press(6, True)
        self.assertEqual(self.sent("todo_set_status", "c")["status"], "pending")
        self.d.state.connected = False
        self.press(7, True)
        self.bridge.send_action.assert_not_called()

    def test_empty_and_legacy(self):
        self.d.state.todo_controls = False
        self.press(11)
        self.press(6)
        self.press(5, True)
        self.d.state.todo_items = []
        tiles = self.press(11)
        self.assertNotIn(6, self.d._key_bindings)
        self.assertNotIn(7, self.d._key_bindings)
        self.assertNotIn("확인 필요", tiles[0].title)
        self.bridge.send_action.assert_not_called()


if __name__ == "__main__":
    unittest.main()
