"""What each client frame means.

Pure domain logic: receives a ClientConnection, talks to the repositories and the hub.
No frame-size or rate-limit concerns -- those live in connection.py. Ops (place_add,
day_reorder, ...) arrive through the same dispatch and all funnel through the same
apply-broadcast sequence so there is exactly one implementation of every mutation.
"""

from __future__ import annotations

import enum
import logging
import time
import typing

from app.db.database import Database, get_db
from app.db.repositories import get_snapshot, next_seq, upsert_participant
from app.models import protocol
from app.models.domain import Presence, Snapshot, sanitize_hex_color
from app.routing.timeline import reschedule_days
from app.ws.hub import TripHub

if typing.TYPE_CHECKING:
    from app.ws.connection import ClientConnection

logger = logging.getLogger("tourplan.ws")

ClientMsg = protocol.ClientMsg
ServerMsg = protocol.ServerMsg
Ops = protocol.Ops


class Dispatch(enum.Enum):
    OK = "ok"
    CLOSED = "closed"


def error_frame(message: str, hint: str = "") -> dict:
    return protocol.error_frame(message, hint)


async def dispatch(conn: ClientConnection, frame: dict) -> Dispatch:
    msg_type = frame.get("type")
    if msg_type == ClientMsg.HELLO:
        return await _hello(conn, frame)
    if msg_type == ClientMsg.PING:
        conn.send_json(protocol.pong_frame())
        return Dispatch.OK
    if msg_type == ClientMsg.RESYNC:
        return await _resync(conn)
    if msg_type == ClientMsg.PRESENCE:
        return await _presence(conn, frame)
    if msg_type == ClientMsg.OP:
        return await _op(conn, frame)
    conn.send_json(error_frame(f"未知消息类型：{msg_type}"))
    return Dispatch.OK


def _clean_optional_id(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("bad_presence_id")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > 40:
        raise ValueError("bad_presence_id")
    return cleaned


# -- hello / welcome -------------------------------------------------------------------


async def _hello(conn: ClientConnection, frame: dict) -> Dispatch:
    raw_data = frame.get("data")
    if raw_data is None:
        raw_data = {}
    if not isinstance(raw_data, dict):
        conn.send_json(error_frame("hello 的 data 必须是对象"))
        return Dispatch.CLOSED
    client_id = str(raw_data.get("client_id") or "").strip()
    name = str(raw_data.get("name") or "").strip()
    color = sanitize_hex_color(raw_data.get("color"))
    # client_id 的上限就是最窄那一列（messages.client_id 截到 40）：放行更长的 id 会让同一个
    # 人在 participants 里是全名、在 messages 里是截名，「谁说的」从此对不上任何人。
    if not client_id or len(client_id) > 40 or not (1 <= len(name) <= 40):
        conn.send_json(error_frame("hello 的 client_id（≤40 字）或 name（1-40 字）不合法"))
        return Dispatch.CLOSED

    # 禁止同一条连接以不同 client_id 重复 hello，防止旧 id 残留在 members/presence 泄漏幽灵成员
    if conn.client_id is not None and conn.client_id != client_id:
        conn.send_json(error_frame("连接已建立身份，不能更换 client_id"))
        return Dispatch.OK

    db = get_db()
    async with conn.hub.lock_for(conn.trip_id):
        snapshot = await get_snapshot(db, conn.trip_id)
        if snapshot is None:
            conn.send_json(error_frame("这份行程不存在，可能已被删除"))
            return Dispatch.CLOSED

        conn.client_id = client_id
        conn.name = name
        conn.color = color

        # Same client_id reconnecting (or a second tab of the same session): the new
        # connection replaces the old one. Kick the old first with 4409 so clients can
        # distinguish replacement from transient network drops and avoid reconnect loops.
        hub = conn.hub.get(conn.trip_id)
        old = hub.members.get(client_id)
        if old is not None and old is not conn:
            hub.members.pop(client_id, None)
            old.trip_hub = None  # its finish() must not undo this join
            old.schedule_close(code=4409, reason="replaced by another connection")

        participant = await upsert_participant(db, conn.trip_id, client_id, name, color)
        presence = Presence(
            client_id=client_id,
            name=name,
            color=color or participant.color,
            current_day_id=None,
            focusing_place_id=None,
            joined_at=time.time(),
        )
        hub.set_presence(client_id, presence.model_dump())

        # 直接使用 snapshot 自带的 trip.seq，消除「读快照 + 另查 current_seq」之间的撕裂窗口；
        # 并先发 welcome 再加入 members，确保 welcome 永远早于后续房间广播到达。
        seq = snapshot.trip.seq
        welcome = protocol.welcome_frame(
            seq,
            {
                "you": presence.model_dump(),
                "snapshot": _snapshot_with_presence(snapshot, hub),
            },
        )
        conn.send_json(welcome)

        hub.members[client_id] = conn
        conn.trip_hub = hub

        # The snapshot is a pure read, so it carries no day-level schedule: without this
        # frame a freshly loaded page shows no 结束时间 / 排程提醒 until the next edit. Dry
        # run (persist=False): no writes, no rev bumps, and unicast, so nobody else's seq
        # view moves. The rows inside are already what the client has.
        timelines = await reschedule_days(
            db, conn.trip_id, [d.id for d in snapshot.days], persist=False
        )
        if timelines:
            conn.send_json(
                protocol.broadcast_op_frame(
                    seq,
                    "timeline_updated",
                    origin="server",
                    op_id=f"timeline-join-{conn.client_id}",
                    data={"timelines": [t.payload() for t in timelines]},
                )
            )

        # Broadcast to everyone including the joiner: every seq-consuming frame must reach
        # every member or the seq-gap heuristic would fire false resyncs.
        await _broadcast_presence_locked(
            hub, db, ServerMsg.PRESENCE_JOIN, presence.model_dump(), throttled=False
        )
    return Dispatch.OK


def _snapshot_with_presence(snapshot: Snapshot, hub: TripHub) -> dict:
    data = snapshot.model_dump()
    data["presence"] = hub.presence_list()
    return data


# -- presence --------------------------------------------------------------------------


async def _presence(conn: ClientConnection, frame: dict) -> Dispatch:
    hub = conn.trip_hub
    if hub is None or conn.client_id is None:
        conn.send_json(error_frame("请先发送 hello"))
        return Dispatch.OK
    raw_data = frame.get("data")
    if raw_data is None:
        raw_data = {}
    if not isinstance(raw_data, dict):
        conn.send_json(error_frame("presence 的 data 必须是对象"))
        return Dispatch.OK
    try:
        patch = {
            "current_day_id": _clean_optional_id(raw_data.get("current_day_id")),
            "focusing_place_id": _clean_optional_id(raw_data.get("focusing_place_id")),
            "dragging_day_id": _clean_optional_id(raw_data.get("dragging_day_id")),
        }
    except ValueError:
        conn.send_json(error_frame("presence 字段必须是空或 ≤40 字的字符串"))
        return Dispatch.OK
    async with conn.hub.lock_for(conn.trip_id):
        hub.set_presence(conn.client_id, patch)
        await _broadcast_presence_locked(
            hub, get_db(), ServerMsg.PRESENCE_UPDATE, hub.presence[conn.client_id]
        )
    return Dispatch.OK


async def _broadcast_presence_locked(
    hub: TripHub,
    db: Database,
    type_: str,
    data: dict,
    *,
    exclude: str | None = None,
    throttled: bool = True,
) -> None:
    client_id = data.get("client_id", "")
    # Presence is throttled per client (hub.presence_should_broadcast); frames exempt
    # from the strict rate limit are coalesced here instead.
    #
    # 进房与离场是「一次连接一条」的生命周期帧，不参与节流（leave 一直如此）：join 占了
    # 那道 250ms 的闸，重连后客户端立刻补发的那一帧就会被吞掉，而吞掉的正好是「他在哪一站」。
    if throttled and not hub.presence_should_broadcast(client_id, time.monotonic()):
        return
    seq = await next_seq(db, hub.trip_id)
    hub.broadcast_presence(type_, client_id, data, seq=seq, exclude=exclude)


async def broadcast_presence_leave_locked(hub: TripHub, client_id: str) -> None:
    """Called from connection.finish() inside per-trip lock -- leaver is already gone."""
    seq = await next_seq(get_db(), hub.trip_id)
    hub.broadcast_presence(
        ServerMsg.PRESENCE_LEAVE, client_id, {"client_id": client_id}, seq=seq
    )


async def broadcast_presence_leave(hub: TripHub, client_id: str) -> None:
    """Compatibility wrapper for direct callers."""
    await broadcast_presence_leave_locked(hub, client_id)


# -- resync / ops ----------------------------------------------------------------------


async def _resync(conn: ClientConnection) -> Dispatch:
    hub = conn.trip_hub
    if hub is None or conn.client_id is None:
        conn.send_json(error_frame("请先发送 hello"))
        return Dispatch.OK
    db = get_db()
    async with conn.hub.lock_for(conn.trip_id):
        snapshot = await get_snapshot(db, conn.trip_id)
        if snapshot is None:
            conn.send_json(error_frame("这份行程不存在，可能已被删除"))
            return Dispatch.CLOSED
        # 直接使用 snapshot 自带 seq，既不消耗 seq 也不存在快照与 seq 撕裂。
        seq = snapshot.trip.seq
        conn.send_json(
            protocol.welcome_frame(
                seq,
                {
                    "you": hub.presence.get(conn.client_id, {"client_id": conn.client_id}),
                    "snapshot": _snapshot_with_presence(snapshot, hub),
                },
            )
        )
    return Dispatch.OK


async def _op(conn: ClientConnection, frame: dict) -> Dispatch:
    hub = conn.trip_hub
    if hub is None or conn.client_id is None:
        conn.send_json(error_frame("请先发送 hello"))
        return Dispatch.OK
    from app.ws import ops

    await ops.apply_op(conn, hub, frame)
    return Dispatch.OK
