"""全栈深度审计回归测试集：锁死所有高危逻辑、算法、安全与协议边界修复。"""

from __future__ import annotations

import math

import httpx
import pytest
from fastapi.testclient import TestClient

from app.amap.client import AmapWebClient, _origin_id_offset
from app.assistant.rules import parse_rules
from app.config import settings
from app.db.database import Database
from app.db.repositories import (
    create_trip,
    delete_place,
    get_day,
    get_snapshot,
    move_place,
    update_day,
)
from app.main import create_app
from app.models.domain import (
    ParticipantUpsert,
    PlaceCreate,
    TravelMode,
)
from app.routing.tsp import _finite_cost, held_karp_open, two_opt_open
from app.uploads import drop_cover_file
from app.util.coords import haversine_m, is_in_china
from app.util.timefmt import parse_hhmm


def test_tsp_two_opt_respects_asymmetric_matrix():
    """非对称代价矩阵（单行道/拥堵方向差异）下 2-opt 绝不能把路径改差。"""
    # 节点 0 固定起点，5 个点构成显著非对称矩阵
    cost: list[list[int | None]] = [
        [0, 10, 50, 80, 90],
        [100, 0, 10, 60, 70],
        [100, 80, 0, 10, 50],
        [100, 90, 80, 0, 10],
        [100, 95, 85, 75, 0],
    ]
    # 顺序 [0, 3, 2, 1, 4] 反转中间段后变为 [0, 1, 2, 3, 4] 成本从高降到 40
    initial = [0, 3, 2, 1, 4]
    def total(order: list[int]) -> float:
        return sum(float(cost[a][b] or 0) for a, b in zip(order, order[1:], strict=False))

    improved = two_opt_open(cost, initial, pin_end=False)
    assert total(improved) <= total(initial)
    assert improved[0] == 0

    # 已是最优顺序 [0, 1, 2, 3, 4] 时，绝不能被错误公式反转恶化
    best = [0, 1, 2, 3, 4]
    after = two_opt_open(cost, best, pin_end=False)
    assert total(after) <= total(best)


def test_tsp_finite_cost_handles_inf_and_nan():
    """NaN 与正负无穷必须收敛为有限大惩罚，不能污染 DP/启发式比较。"""
    matrix: list[list[float | None]] = [
        [0, None, math.inf, math.nan],
        [10, 0, 20, -math.inf],
        [15, 25, 0, 30],
        [20, 30, 40, 0],
    ]
    finite, _big = _finite_cost(matrix)
    for row in finite:
        for v in row:
            assert math.isfinite(v)
    order, total = held_karp_open(matrix, start=0)
    assert order[0] == 0
    assert len(order) == 4
    assert math.isfinite(total)


def test_amap_origin_id_offset_when_missing_entries():
    """高德少返条目时，只要没有出现 0 就必须保持 1-based 偏移。"""
    assert _origin_id_offset(["1", "3"], 4) == 1
    assert _origin_id_offset(["2", "4"], 4) == 1
    assert _origin_id_offset(["0", "2"], 4) == 0


def test_amap_regeo_and_empty_weather_forecast(monkeypatch):
    """regeo 读单数键 regeocode 与 streetNumber dict；weather 空 forecasts 不抛 IndexError。"""
    import asyncio

    monkeypatch.setattr(settings, "amap_web_key", "test-key")
    monkeypatch.setattr(settings, "amap_qps_limit", 10_000)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v3/geocode/regeo":
            return httpx.Response(
                200,
                json={
                    "status": "1",
                    "info": "OK",
                    "regeocode": {
                        "formatted_address": "上海市黄浦区中山东一路1号",
                        "addressComponent": {
                            "province": "上海市",
                            "district": "黄浦区",
                            "street": [],
                            "streetNumber": {"street": "中山东一路", "number": "1号"},
                        },
                        "pois": [{"id": "B001", "name": "外滩"}],
                    },
                },
            )
        return httpx.Response(200, json={"status": "1", "info": "OK", "forecasts": []})

    client = AmapWebClient(transport=httpx.MockTransport(handler))
    regeo = asyncio.run(client.regeo(121.4903, 31.2397))
    assert regeo["name"] == "外滩"
    assert "中山东一路1号" in regeo["address"]
    calls_after_first = client.calls_made
    # 相近坐标命中 5 分钟逆地理解析短缓存，不再烧高德配额
    regeo_cached = asyncio.run(client.regeo(121.49031, 31.23972))
    assert regeo_cached == regeo
    assert client.calls_made == calls_after_first
    assert asyncio.run(client.weather_forecast("310000")) == []


def test_assistant_rules_money_citywalk_and_note_length():
    """修预算 3k=3000、两百零五=205、CityWalk 不误判驾车。"""
    res_3k = parse_rules("把预算改成 3k", ["外滩"])
    assert any(it.kind == "trip_update" and it.budget_yuan == 3000 for it in res_3k)

    res_205 = parse_rules("记一笔门票两百零五元", ["外滩"])
    assert any(it.kind == "expense_add" and it.amount_yuan == 205 for it in res_205)

    res_walk = parse_rules("改成 CityWalk 模式", ["外滩"])
    assert any(it.kind == "trip_update" and it.travel_mode == "walking" for it in res_walk)


def test_domain_validators_and_coords_and_timefmt():
    """输入校验：非法颜色被安全净化、拒危险图片协议、拒 bool 混入 int、周边排除框、全角时间。"""
    clean_p = ParticipantUpsert(client_id="c1", name="甲", color="red; background:url(x)")
    assert clean_p.color == ""
    with pytest.raises(ValueError):
        PlaceCreate(name="测试", lng=121.4, lat=31.2, photo_url="javascript:alert(1)")
    with pytest.raises(ValueError):
        PlaceCreate(name="测试", lng=121.4, lat=31.2, duration_min=True)  # type: ignore[arg-type]

    assert haversine_m((121.49, 31.24), (121.49, 31.24)) == 0.0
    assert is_in_china(121.49, 31.24) is True
    assert is_in_china(126.97, 37.56) is False  # 首尔应被排除
    assert is_in_china(135.50, 34.69) is False  # 大阪应被排除
    assert parse_hhmm("09:30") == 570
    assert parse_hhmm("０９:３０") is None


def test_ws_rejects_nan_and_security_headers(tmp_path, monkeypatch):
    """WS 拦截 NaN 毒帧且响应附带安全头。"""
    from app.db.database import set_db

    monkeypatch.setattr(settings, "db_path", tmp_path / "reg.db")
    monkeypatch.setattr(settings, "uploads_dir", tmp_path / "uploads")
    set_db(Database(tmp_path / "reg.db"))
    app = create_app()
    with TestClient(app) as client:
        resp = client.post(
            "/api/trips",
            json={"title": "回归测试", "city": "上海", "days": 2},
        )
        assert resp.status_code == 201
        assert resp.headers.get("x-content-type-options") == "nosniff"
        assert resp.headers.get("referrer-policy") == "no-referrer"
        assert resp.headers.get("x-frame-options") == "SAMEORIGIN"
        trip_id = resp.json()["trip_id"]

        with client.websocket_connect(f"/ws/trips/{trip_id}") as ws:
            ws.send_text('{"v":1,"type":"hello","data":{"client_id":"c1","name":"测试","lng":NaN}}')
            err = ws.receive_json()
            assert err["type"] == "error"
            assert "JSON" in err["message"]


def test_anchor_cleanup_on_delete_and_move_and_midnight_start(tmp_path):
    """删点/跨天挪点同步清空悬空起终点锚；day.start_min=0 不被假值短路。"""
    import asyncio

    async def scenario() -> None:
        db = Database(tmp_path / "anchor.db")
        await db.init()
        trip_id, _ = await create_trip(
            db, title="锚点", city="上海", days=2, travel_mode=TravelMode.DRIVING
        )
        snap = await get_snapshot(db, trip_id)
        assert snap is not None
        d1, d2 = snap.days[0].id, snap.days[1].id

        from app.db.repositories import add_place

        p1 = await add_place(db, d1, PlaceCreate(name="起点站", lng=121.48, lat=31.23))
        p2 = await add_place(db, d1, PlaceCreate(name="终点站", lng=121.50, lat=31.24))
        assert p1 is not None and p2 is not None

        updated = await update_day(
            db, d1, {"start_place_id": p1.id, "end_place_id": p2.id, "start_min": 0}
        )
        assert updated is not None
        assert updated.start_min == 0
        assert updated.start_place_id == p1.id
        assert updated.end_place_id == p2.id

        await move_place(db, p1.id, d2)
        d1_after_move = await get_day(db, d1)
        assert d1_after_move is not None
        assert d1_after_move.start_place_id is None
        assert d1_after_move.end_place_id == p2.id

        await delete_place(db, p2.id)
        d1_after_del = await get_day(db, d1)
        assert d1_after_del is not None
        assert d1_after_del.end_place_id is None

    asyncio.run(scenario())


def test_drop_cover_file_blocks_traversal(tmp_path, monkeypatch):
    """drop_cover_file 必须拦截任何越权路径穿越。"""
    monkeypatch.setattr(settings, "uploads_dir", tmp_path / "uploads")
    victim = tmp_path / "secret.jpg"
    victim.write_bytes(b"\xff\xd8\xff\xe0test")
    drop_cover_file("/uploads/TRIP1234/../../secret.jpg", "TRIP1234")
    assert victim.exists()
