"""Offline regression tests for stop/window-close propagation and input cleanup isolation."""
from __future__ import annotations

from types import SimpleNamespace
import unittest
from unittest import mock

from maapetit.agent import task_control
from maapetit.agent.action import daily_tasks
from maapetit.agent.navigation.models import GameWindowClosed


class _WeakAdapter:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.released = 0

    def release(self) -> None:
        self.released += 1
        if self.fail:
            raise RuntimeError("release failure")


class TestDailyStopAndSessionCleanup(unittest.TestCase):
    def test_daily_routine_propagates_task_stopped_and_window_closed_without_corrupting_state(self) -> None:
        for exc_cls in (task_control.TaskStopped, GameWindowClosed):
            with self.subTest(exc=exc_cls.__name__):
                called_second = []

                def _runner_one(_rt, _params):
                    raise exc_cls("interrupted")

                def _runner_two(_rt, _params):
                    called_second.append(True)
                    return SimpleNamespace(status="done", label="two", summary="ok")

                rt = SimpleNamespace(
                    stopped=False,
                    capture=mock.Mock(return_value=None),
                    ui=SimpleNamespace(ensure_main_hud=mock.Mock(return_value=True)),
                    log=mock.Mock(),
                    diagnostic=mock.Mock(),
                )
                registry = {
                    "vip_card": ("模块一", _runner_one),
                    "activity_center": ("模块二", _runner_two),
                }
                argv = SimpleNamespace(
                    node_name="MaaPetit_DailyRoutine",
                    custom_action_param='{"modules": ["vip_card", "activity_center"], "check_main_ui": false}',
                )
                ctx = SimpleNamespace(
                    tasker=SimpleNamespace(stopping=False, post_stop=mock.Mock(), _handle=7009),
                    get_node_data=lambda _name: {},
                )
                action = daily_tasks.DailyRoutineAction()

                with (
                    mock.patch.object(daily_tasks, "Executors", return_value=rt),
                    mock.patch.object(daily_tasks, "MODULE_REGISTRY", registry),
                    mock.patch.object(daily_tasks, "record_module_result") as rec_mock,
                    mock.patch.object(daily_tasks, "emit_event"),
                    mock.patch.object(daily_tasks, "record_task_metrics"),
                    mock.patch("maapetit.agent.registration.traceback.print_exc"),
                ):
                    with self.assertRaises(exc_cls):
                        action.run.__wrapped__(action, ctx, argv)
                    # Decorated @agent_action wrapper must report failure/stop (False) rather than continuing.
                    self.assertFalse(action.run(ctx, argv))

                self.assertEqual(called_second, [])
                rt.diagnostic.assert_not_called()
                rec_mock.assert_not_called()

    def test_window_closed_releases_all_adapters_and_calls_post_stop_when_one_fails(self) -> None:
        post_stop = mock.Mock()
        run_task = mock.Mock()
        tasker = SimpleNamespace(stopping=False, post_stop=post_stop, _handle=7001)
        context = SimpleNamespace(tasker=tasker, run_task=run_task, get_node_data=lambda _name: {})
        session = task_control.ForegroundSession(context)

        bad_adapter = _WeakAdapter(fail=True)
        good_adapter = _WeakAdapter(fail=False)
        session.register(bad_adapter)
        session.register(good_adapter)

        with mock.patch.object(task_control.traceback, "print_exc"):
            with self.assertRaises(GameWindowClosed):
                session.window_closed()

        self.assertEqual(bad_adapter.released, 1)
        self.assertEqual(good_adapter.released, 1)
        run_task.assert_called_once()
        post_stop.assert_called_once()

    def test_task_session_exit_releases_remaining_adapters_and_evicts_stopping_session(self) -> None:
        tasker = SimpleNamespace(stopping=True, _handle=7002)
        context = SimpleNamespace(tasker=tasker, get_node_data=lambda _name: {})
        bad_adapter = _WeakAdapter(fail=True)
        good_adapter = _WeakAdapter(fail=False)

        with mock.patch.object(task_control.traceback, "print_exc"):
            with task_control.task_session(context, task_id=99) as session:
                session.register(bad_adapter)
                session.register(good_adapter)
                self.assertIn((7002, 99), task_control._SESSIONS)

        self.assertEqual(bad_adapter.released, 1)
        self.assertEqual(good_adapter.released, 1)
        self.assertNotIn((7002, 99), task_control._SESSIONS)

    def test_background_observation_focus_transition_releases_remaining_adapters_when_one_fails(self) -> None:
        tasker = SimpleNamespace(stopping=False, _handle=7003)
        context = SimpleNamespace(tasker=tasker, get_node_data=lambda _name: {})
        session = task_control.ForegroundSession(context)

        bad_adapter = _WeakAdapter(fail=True)
        good_adapter = _WeakAdapter(fail=False)
        session.register(bad_adapter)
        session.register(good_adapter)

        fg_states = iter([True, False])
        probe_adapter = SimpleNamespace(
            hwnd=1234,
            capture_requires_foreground=False,
            user32=SimpleNamespace(IsWindow=lambda _h: 1),
            foreground=lambda: next(fg_states),
            stopped=lambda: False,
        )

        with mock.patch.object(task_control.traceback, "print_exc"):
            with session.background_observation():
                session.wait(probe_adapter)
                session.wait(probe_adapter)

        self.assertEqual(bad_adapter.released, 1)
        self.assertEqual(good_adapter.released, 1)


if __name__ == "__main__":
    unittest.main()
