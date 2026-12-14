"""One WebSocket, from accept to close.

Responsibilities kept here (and only here): frame size cap, rate limiting, silence
detection, ordered sending. Message *semantics* live in handlers.py so the transport
rules can be tested and read without the domain logic getting in the way.

Rate limiting is two buckets:
- strict: settings.ws_rate_limit_messages per window -- applies to every frame EXCEPT
  presence. Presence is exempt because a 250 ms-throttled presence stream (~40
  frames/10 s) would trip a 30-msgs/10 s limit and a client would silence itself.
- loose: settings.ws_rate_limit_frames per window -- applies to everything, presence
  included, as the runaway-client backstop.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque

from starlette.websockets import WebSocket, WebSocketDisconnect

from app.config import settings
from app.models import protocol
from app.models.protocol import PROTOCOL_VERSION
from app.ws import handlers
from app.ws.hub import Hub, TripHub

logger = logging.getLogger("tourplan.ws")

_CLOSE_TOO_BIG = 1009
_CLOSE_POLICY = 1008
_CLOSE_UNSUPPORTED = 1003
_MAX_PENDING_SENDS = 256


def _reject_json_constant(token: str) -> None:
    """禁止 NaN/Infinity/-Infinity 进入协议帧，防止毒死全房浏览器 JSON.parse。"""
    raise ValueError(f"非标准 JSON 常量不允许：{token}")


class _SlidingWindow:
    """Timestamps of recent frames; cheap at the sizes involved (tens of entries)."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit = limit
        self.window_s = window_s
        self._hits: deque[float] = deque()

    def _drop_expired(self, now: float) -> None:
        cutoff = now - self.window_s
        hits = self._hits
        while hits and hits[0] <= cutoff:
            hits.popleft()

    def allow(self, now: float) -> bool:
        self._drop_expired(now)
        if len(self._hits) >= self.limit:
            return False
        self._hits.append(now)
        return True


class ClientConnection:
    """State for one accepted socket. Identity is set by the hello frame, not the URL:
    names must never end up in access logs or URLs."""

    def __init__(self, websocket: WebSocket, hub: Hub, trip_id: str) -> None:
        self.websocket = websocket
        self.hub = hub
        self.trip_id = trip_id
        self.trip_hub: TripHub | None = None
        self.client_id: str | None = None
        self.name = ""
        self.color = ""

        # Set in run(): the loop this connection lives on. Other clients (and their
        # loops) may broadcast to us at any time, so every send is marshaled onto THIS
        # loop -- also the reason broadcasts are fire-and-forget: a slow client must
        # never stall the sender's room.
        self._loop: asyncio.AbstractEventLoop | None = None
        self._send_lock = asyncio.Lock()
        self._send_tasks: set[asyncio.Task[None]] = set()
        self._pending_sends = 0
        self._closed = False
        self._strict = _SlidingWindow(
            settings.ws_rate_limit_messages, settings.ws_rate_limit_window_s
        )
        self._loose = _SlidingWindow(
            settings.ws_rate_limit_frames, settings.ws_rate_limit_window_s
        )

    # -- sending ---------------------------------------------------------------------

    async def _send_text(self, text: str) -> None:
        """Serialized socket writes: two tasks must not interleave on one socket."""
        try:
            async with self._send_lock:
                if self._closed:
                    return
                try:
                    await self.websocket.send_text(text)
                except Exception:  # noqa: BLE001 - any send failure means the socket is gone
                    self._closed = True
                    await self._close()
        finally:
            self._pending_sends = max(0, self._pending_sends - 1)

    def send_json(self, frame: dict) -> None:
        """Queue one frame for delivery. Thread-safe and non-blocking: callable from any
        connection's task (and therefore any event loop the test harness creates)."""
        if self._closed or self._loop is None or self._loop.is_closed():
            return
        if self._pending_sends >= _MAX_PENDING_SENDS:
            logger.warning(
                "ws %s 发送背压超限（%d），断开慢连接", self.client_id, self._pending_sends
            )
            self._closed = True
            self.schedule_close(code=_CLOSE_POLICY, reason="slow consumer")
            return
        # allow_nan=False 作为出口硬闸，杜绝任何 NaN/Infinity 逃逸到浏览器
        text = json.dumps(frame, ensure_ascii=False, allow_nan=False)
        self._pending_sends += 1
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self._loop:
            task = asyncio.create_task(self._send_text(text))
            self._send_tasks.add(task)
            task.add_done_callback(self._send_tasks.discard)
        else:
            asyncio.run_coroutine_threadsafe(self._send_text(text), self._loop)

    def schedule_close(self, code: int = 1000, reason: str = "") -> None:
        """Close from a foreign loop safely (e.g. a second tab replacing this one)."""
        self._closed = True
        if self._loop is None or self._loop.is_closed():
            return
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is self._loop:
            task = asyncio.create_task(self._close(code=code, reason=reason))
            self._send_tasks.add(task)
            task.add_done_callback(self._send_tasks.discard)
        else:
            asyncio.run_coroutine_threadsafe(self._close(code=code, reason=reason), self._loop)

    async def _drain_sends(self, timeout: float = 0.5) -> None:
        """在服务端主动拒连关闭前，先把已入队的错误帧冲刷到 socket。"""
        tasks = list(self._send_tasks)
        if not tasks:
            return
        try:
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=timeout)
        except TimeoutError:
            pass

    async def _close(self, code: int = 1000, reason: str = "") -> None:
        self._closed = True
        try:
            await self.websocket.close(code=code, reason=reason)
        except Exception:  # noqa: BLE001 - already closed
            pass

    # -- lifecycle -------------------------------------------------------------------

    async def run(self) -> None:
        """Receive loop. Returns when the socket dies, times out, or violates policy."""
        self._loop = asyncio.get_running_loop()
        silence_s = settings.ws_silence_timeout_s
        while not self._closed:
            try:
                msg = await asyncio.wait_for(self.websocket.receive(), timeout=silence_s)
            except TimeoutError:
                # Half-open TCP never raises on receive -- the silence timeout is what
                # actually detects a dead peer (e.g. laptop asleep behind NAT).
                logger.info("ws %s timed out after %ss silence", self.client_id, silence_s)
                break
            except WebSocketDisconnect:
                break
            except RuntimeError:
                break

            if msg.get("type") == "websocket.disconnect":
                break
            if msg.get("bytes") is not None:
                await self._close(code=_CLOSE_UNSUPPORTED, reason="binary frame not supported")
                break
            raw = msg.get("text")
            if raw is None:
                continue

            now = time.monotonic()
            if len(raw.encode("utf-8")) > settings.ws_max_payload_bytes:
                await self._close(code=_CLOSE_TOO_BIG)
                break
            if not self._loose.allow(now):
                await self._close(code=_CLOSE_POLICY)
                break
            try:
                frame = json.loads(raw, parse_constant=_reject_json_constant)
            except ValueError:
                self.send_json(handlers.error_frame("帧不是合法 JSON"))
                continue
            if not isinstance(frame, dict):
                self.send_json(handlers.error_frame("帧顶层必须是 JSON 对象"))
                continue

            if frame.get("v") != PROTOCOL_VERSION:
                self.send_json(
                    handlers.error_frame(
                        f"协议版本不支持：{frame.get('v')}", hint=f"本服务只讲 v{PROTOCOL_VERSION}"
                    )
                )
                continue

            is_presence = frame.get("type") == handlers.ClientMsg.PRESENCE
            if not is_presence and not self._strict.allow(now):
                # 被限流的是一笔 op 时，必须带着它的 op_id 回绝：客户端手上只有 op_id，
                # 拿不到就分不清「哪一步没进去」，那笔改动已经从待发队列里出队了，于是
                # 界面上还显示着、库里从来没有过。
                op_id = frame.get("op_id")
                if frame.get("type") == handlers.ClientMsg.OP and isinstance(op_id, str) and op_id:
                    self.send_json(protocol.op_reject_frame(op_id, "rate_limited", {}))
                else:
                    self.send_json(
                        handlers.error_frame(
                            "发送太快被限流",
                            hint="普通消息上限 30 条/10 秒。presence 帧不受此限。",
                        )
                    )
                continue

            handled = await handlers.dispatch(self, frame)
            if handled == handlers.Dispatch.CLOSED:
                await self._drain_sends()
                break

    async def finish(self) -> None:
        """Idempotent cleanup: leave the room, drop presence, tell the others."""
        if self.trip_hub is not None and self.client_id is not None:
            async with self.hub.lock_for(self.trip_id):
                hub = self.trip_hub
                cid = self.client_id
                self.trip_hub = None
                # 仅当登记在房间里的仍是我本人时才清理，避免旧连接晚清理误踢新重连连接
                if hub is not None and hub.members.get(cid) is self:
                    hub.members.pop(cid, None)
                    if cid in hub.presence:
                        hub.drop_presence(cid)
                        await handlers.broadcast_presence_leave_locked(hub, cid)
                self.hub.release_if_empty(self.trip_id)
        await self._close()
