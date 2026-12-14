"""Distance-matrix, optimization and cache endpoints.

The matrix endpoint is the quota observability window: it reports how many live Amap
calls it made versus how many cache entries served the request. cost_model=haversine
makes zero calls, so the whole optimization pipeline is verifiable without keys.

optimize is an HTTP endpoint (not a WS op) because it can take seconds on a cold
cache; the RESULT is broadcast over the WebSocket as `route_optimized` so every
connected client converges, with `prev_place_ids` for one-click undo.
"""

from __future__ import annotations

from typing import Annotated

import anyio.to_thread
from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from app.amap.cache import get_distance_cache
from app.amap.client import get_amap_client
from app.config import settings
from app.db import repositories
from app.db.database import get_db
from app.models.domain import CostModel, MatrixOut, TravelMode
from app.routing.matrix import HARD_MAX_N, build_matrix, permute_matrix
from app.routing.timeline import apply_timeline, trip_defaults
from app.routing.tsp import optimize_day_order

router = APIRouter(tags=["optimize"])


class OptimizeRequest(BaseModel):
    cost_model: CostModel = CostModel.HAVERSINE
    mode: TravelMode | None = None
    apply: bool = True


class OptimizeSummary(BaseModel):
    before_min: int
    after_min: int
    saved_min: int


class OptimizeResult(BaseModel):
    day_id: str
    place_ids: list[str]
    prev_place_ids: list[str]
    summary: OptimizeSummary
    places: list[dict]
    end_min: int = 0
    warnings: list[str] = Field(default_factory=list)
    exact: bool = True


@router.get("/api/trips/{trip_id}/days/{day_id}/matrix", response_model=MatrixOut)
async def day_matrix(
    trip_id: str,
    day_id: str,
    mode: Annotated[TravelMode, Query()] = TravelMode.DRIVING,
    cost_model: Annotated[CostModel, Query()] = CostModel.HAVERSINE,
) -> MatrixOut:
    await get_day_checked(trip_id, day_id)
    rows = await day_places(day_id)
    if len(rows) > HARD_MAX_N:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, f"一天最多计算 {HARD_MAX_N} 个地点（当前 {len(rows)} 个）"
        )
    place_ids = [row["id"] for row in rows]
    nodes = [(row["lng"], row["lat"]) for row in rows]

    result = await build_matrix(
        nodes,
        travel_mode=mode,
        cost_model=str(cost_model),
        cache=get_distance_cache(),
        client=get_amap_client(),
    )
    return MatrixOut(
        place_ids=place_ids,
        seconds=result.seconds,
        api_calls=result.api_calls,
        cache_hits=result.cache_hits,
        mode_used=result.mode_used,
        fallback_from=result.fallback_from,
        warnings=result.warnings,
        unreachable_pairs=result.unreachable_pairs,
    )


@router.post(
    "/api/trips/{trip_id}/days/{day_id}/optimize",
    response_model=OptimizeResult,
)
async def optimize_day(trip_id: str, day_id: str, body: OptimizeRequest) -> OptimizeResult:
    day = await get_day_checked(trip_id, day_id)
    places = await repositories.get_db_places(get_db(), day_id)
    if len(places) < 3:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, f"至少 3 个地点才值得优化（当前 {len(places)} 个）"
        )
    if len(places) > HARD_MAX_N:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"一天最多优化 {HARD_MAX_N} 个地点（当前 {len(places)} 个）",
        )

    place_ids = [p.id for p in places]
    place_by_id = {p.id: p for p in places}

    db = get_db()
    trip_mode, trip_day_start_min = await trip_defaults(db, trip_id)
    # 没显式指定 mode 就跟随这天/这行程的设置：步行行程不该按车速优化。
    mode = body.mode or day.travel_mode or trip_mode

    # 先确定起点锚/终点锚后的求解序列，再按该序列建矩阵：
    # build_matrix 跳过第 0 列（假设 nodes[0] 是起点），若先建矩阵再移起点锚，
    # 原首位挪到中间后所有到它的边耗时都会变成 0 秒瞬移！
    start_id = day.start_place_id if day.start_place_id in place_ids else None
    end_id = day.end_place_id if day.end_place_id in place_ids else None
    if start_id is not None and end_id == start_id:
        end_id = None  # 同一点两头钉没有意义，按起点处理

    solver_ids = list(place_ids)
    if start_id is not None and solver_ids[0] != start_id:
        # 抽出起点放到首位，不破坏其余定时/锁定锚点的先后相对顺序
        solver_ids = [start_id] + [pid for pid in solver_ids if pid != start_id]
    if end_id is not None and solver_ids[-1] != end_id:
        solver_ids = [pid for pid in solver_ids if pid != end_id] + [end_id]

    solver_nodes = [(place_by_id[pid].lng, place_by_id[pid].lat) for pid in solver_ids]
    matrix = await build_matrix(
        solver_nodes,
        travel_mode=mode,
        cost_model=str(body.cost_model),
        cache=get_distance_cache(),
        client=get_amap_client(),
    )

    solver_cost = matrix.seconds
    locked_by_id = {p.id: p.locked for p in places}
    # 锚点只认用户手填的时间。start_min 是排程推导出来的展示值，每次重算都会覆盖，
    # 把它当锚点等于第一次优化之后所有地点都变成钉子，之后的优化全部空转。
    timed_by_id = {p.id: p.user_start_min is not None for p in places}

    locked_flags = [locked_by_id[pid] or pid == end_id for pid in solver_ids]
    timed_flags = [timed_by_id[pid] for pid in solver_ids]
    # Held-Karp/2-opt 是纯 Python CPU 活，直接跑在事件循环上会冻住整个进程的 WS/HTTP
    # 直到解出（实测 n=80 上百毫秒起）；挪到工作线程。
    new_ids, _seg_costs, any_exact = await anyio.to_thread.run_sync(
        optimize_day_order, solver_cost, solver_ids, locked_flags, timed_flags
    )

    # 将求解器矩阵按 place_ids 重排便于统一按任意序列计算 before/after 成本
    solver_index = {pid: i for i, pid in enumerate(solver_ids)}

    def order_cost(ids: list[str]) -> int:
        total = 0
        for a, b in zip(ids, ids[1:], strict=False):
            leg = solver_cost[solver_index[a]][solver_index[b]]
            if leg is not None:
                total += int(leg) // 60
        return total

    before_min = order_cost(place_ids)
    after_min = order_cost(new_ids)

    # Travel legs along the NEW order, position-indexed, in whole minutes.
    legs_min = [
        [None if leg is None else int(leg) // 60 for leg in row]
        for row in permute_matrix(solver_cost, solver_ids, new_ids)
    ]

    effective_day_start = (
        day.start_min if day.start_min is not None else trip_day_start_min
    )

    if body.apply:
        from app.models.protocol import broadcast_op_frame
        from app.ws.hub import get_hub

        hub_mgr = get_hub()
        async with hub_mgr.lock_for(trip_id):
            reorder = await repositories.reorder_day(db, day_id, new_ids)
            if not reorder.ok:
                raise HTTPException(
                    status.HTTP_409_CONFLICT, "顺序在优化期间被并发修改，请重试"
                )
            # 落库前重读最新地点属性，避免优化耗时期间的并发编辑被旧快照覆写
            fresh_places = await repositories.get_db_places(db, day_id)
            fresh_by_id = {p.id: p for p in fresh_places}
            ordered_fresh = [fresh_by_id[pid] for pid in new_ids if pid in fresh_by_id]
            timeline = await apply_timeline(
                db,
                day=day,
                ordered=ordered_fresh,
                legs_min=legs_min,
                day_start_min=effective_day_start,
                warnings=list(matrix.warnings),
                exact=any_exact,
                persist=True,
            )
            result = OptimizeResult(
                day_id=day_id,
                place_ids=new_ids,
                prev_place_ids=place_ids,
                summary=OptimizeSummary(
                    before_min=before_min,
                    after_min=after_min,
                    saved_min=max(0, before_min - after_min),
                ),
                places=[p.model_dump(mode="json") for p in timeline.places],
                end_min=timeline.end_min,
                warnings=timeline.warnings,
                exact=any_exact,
            )
            hub = hub_mgr.peek(trip_id)
            if hub is not None:
                seq = await repositories.next_seq(db, trip_id)
                frame = broadcast_op_frame(
                    seq,
                    "route_optimized",
                    origin="server",
                    op_id=f"optimize-{day_id}-{seq}",
                    data=result.model_dump(mode="json"),
                )
                hub.broadcast(frame)
        return result

    timeline = await apply_timeline(
        db,
        day=day,
        ordered=[place_by_id[pid] for pid in new_ids],
        legs_min=legs_min,
        day_start_min=effective_day_start,
        warnings=list(matrix.warnings),
        exact=any_exact,
        persist=False,
    )
    return OptimizeResult(
        day_id=day_id,
        place_ids=new_ids,
        prev_place_ids=place_ids,
        summary=OptimizeSummary(
            before_min=before_min,
            after_min=after_min,
            saved_min=max(0, before_min - after_min),
        ),
        places=[p.model_dump(mode="json") for p in timeline.places],
        end_min=timeline.end_min,
        warnings=timeline.warnings,
        exact=any_exact,
    )


async def get_day_checked(trip_id: str, day_id: str):
    day = await repositories.get_day(get_db(), day_id)
    if day is None or day.trip_id != trip_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"行程 {trip_id} 下没有第 {day_id} 天")
    return day


async def day_places(day_id: str):
    return await get_db().read(
        lambda conn: conn.execute(
            "SELECT id, lng, lat FROM places WHERE day_id = ? ORDER BY sort_index",
            (day_id,),
        ).fetchall()
    )


@router.delete("/api/cache/distance")
async def clear_distance_cache(request: Request) -> dict:
    # 仅允许本机回环或显式开发模式清空全站高德缓存，防止公网匿名清空配额缓存
    host = request.client.host if request.client else ""
    if not settings.expose_docs and host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "禁止公网清空距离缓存")
    cleared = await get_distance_cache().clear()
    return {"cleared": cleared}
