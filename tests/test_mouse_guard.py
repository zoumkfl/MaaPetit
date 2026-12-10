"""Offline regression tests for Win32 cursor clip/restore ordering in mouse_guard."""
from __future__ import annotations

from contextlib import contextmanager
import unittest
from unittest import mock

from maapetit.agent import mouse_guard as mg


class _FakeWin32CursorState:
    """Stateful fake user32 emulating true Win32 ClipCursor clamping semantics."""

    def __init__(
        self,
        *,
        cursor: tuple[int, int] = (2000, 500),
        desktop: tuple[int, int, int, int] = (0, 0, 3840, 1080),
        fail_set_cursor_with: BaseException | None = None,
    ) -> None:
        self.cursor = cursor
        self.desktop = desktop
        self.active_clip = desktop
        self.dpi_depth = 0
        self.events: list[tuple[str, tuple[int, ...], int]] = []
        self.fail_set_cursor_with = fail_set_cursor_with

    @contextmanager
    def dpi_ctx(self):
        self.dpi_depth += 1
        try:
            yield
        finally:
            self.dpi_depth -= 1

    def _clamp_to_clip(self, x: int, y: int) -> tuple[int, int]:
        l, t, r, b = self.active_clip
        return max(l, min(r - 1, x)), max(t, min(b - 1, y))

    def GetCursorPos(self, pt_ptr) -> int:
        pt = pt_ptr._obj
        pt.x, pt.y = self.cursor
        self.events.append(("GetCursorPos", self.cursor, self.dpi_depth))
        return 1

    def GetClipCursor(self, rect_ptr) -> int:
        r = rect_ptr._obj
        r.left, r.top, r.right, r.bottom = self.active_clip
        self.events.append(("GetClipCursor", self.active_clip, self.dpi_depth))
        return 1

    def ClipCursor(self, rect_ptr) -> int:
        if rect_ptr is None:
            self.active_clip = self.desktop
        else:
            r = rect_ptr._obj
            self.active_clip = (int(r.left), int(r.top), int(r.right), int(r.bottom))
        # Per Win32 ClipCursor spec, confining the cursor immediately warps it inside the rect.
        self.cursor = self._clamp_to_clip(*self.cursor)
        self.events.append(("ClipCursor", self.active_clip, self.dpi_depth))
        return 1

    def SetCursorPos(self, x: int, y: int) -> int:
        self.events.append(("SetCursorPos", (int(x), int(y)), self.dpi_depth))
        if self.fail_set_cursor_with is not None:
            err = self.fail_set_cursor_with
            self.fail_set_cursor_with = None
            raise err
        self.cursor = self._clamp_to_clip(int(x), int(y))
        return 1

    def GetSystemMetrics(self, idx: int) -> int:
        l, t, r, b = self.desktop
        return {76: l, 77: t, 78: r - l, 79: b - t}.get(int(idx), 0)


class _UnavailableGuard:
    def __init__(self, status: str = "unavailable") -> None:
        self.status = status
        self.disarm_calls = 0

    def arm(self, lease_ms: int = 450) -> str:
        return self.status

    def disarm(self) -> None:
        self.disarm_calls += 1

    def read_accum_delta(self) -> tuple[int, int]:
        return (0, 0)


class TestMouseGuardClipOrder(unittest.TestCase):
    def test_clip_fallback_preserves_and_restores_external_cursor_inside_dpi_ctx(self) -> None:
        fake_u32 = _FakeWin32CursorState(cursor=(2000, 500))
        fake_guard = _UnavailableGuard("unavailable")
        clip_rect = (100, 100, 1380, 820)

        with (
            mock.patch.object(mg, "_apis", return_value=(fake_u32, object())),
            mock.patch.object(mg, "_guard", return_value=fake_guard),
        ):
            with mg.guarded_borrowed_cursor(
                640,
                360,
                per_monitor_dpi=fake_u32.dpi_ctx,
                clip_rect=clip_rect,
                yield_user=False,
            ) as lease:
                self.assertTrue(lease.ok)
                self.assertFalse(lease.intercepted)
                self.assertEqual(fake_u32.cursor, (640, 360))
                self.assertEqual(fake_u32.active_clip, clip_rect)

        # User cursor must return to its exact original external coordinate and clip must be restored.
        self.assertEqual(fake_u32.cursor, (2000, 500))
        self.assertEqual(fake_u32.active_clip, (0, 0, 3840, 1080))
        # Exact Win32 ordering: capture cursor -> clip -> move -> unclip -> restore cursor.
        names = [name for name, _, _ in fake_u32.events]
        self.assertEqual(
            names,
            [
                "GetCursorPos",
                "GetClipCursor",
                "ClipCursor",
                "SetCursorPos",
                "ClipCursor",
                "SetCursorPos",
            ],
        )
        # Every cursor & clip API call must execute under the Per-Monitor DPI context.
        for name, _, depth in fake_u32.events:
            self.assertGreaterEqual(depth, 1, f"{name} ran outside per_monitor_dpi context")

    def test_setup_base_exception_unwinds_clip_and_disarms_guard(self) -> None:
        fake_u32 = _FakeWin32CursorState(
            cursor=(2000, 500),
            fail_set_cursor_with=KeyboardInterrupt("abort"),
        )
        fake_guard = _UnavailableGuard("unavailable")
        clip_rect = (100, 100, 1380, 820)

        with (
            mock.patch.object(mg, "_apis", return_value=(fake_u32, object())),
            mock.patch.object(mg, "_guard", return_value=fake_guard),
        ):
            with self.assertRaises(KeyboardInterrupt):
                with mg.guarded_borrowed_cursor(
                    640,
                    360,
                    per_monitor_dpi=fake_u32.dpi_ctx,
                    clip_rect=clip_rect,
                    yield_user=False,
                ):
                    pass

        self.assertEqual(fake_u32.active_clip, (0, 0, 3840, 1080))
        # Also verify armed guard disarms on BaseException during setup.
        fake_u32_armed = _FakeWin32CursorState(
            cursor=(500, 500),
            fail_set_cursor_with=KeyboardInterrupt("abort"),
        )
        armed_guard = _UnavailableGuard("armed")
        with (
            mock.patch.object(mg, "_apis", return_value=(fake_u32_armed, object())),
            mock.patch.object(mg, "_guard", return_value=armed_guard),
        ):
            with self.assertRaises(KeyboardInterrupt):
                with mg.guarded_borrowed_cursor(
                    640,
                    360,
                    per_monitor_dpi=fake_u32_armed.dpi_ctx,
                    clip_rect=clip_rect,
                    yield_user=False,
                ):
                    pass
        self.assertEqual(armed_guard.disarm_calls, 1)


if __name__ == "__main__":
    unittest.main()
