"""POI search proxy.

These exist because the Web服务 key must NEVER reach the browser. Proxying also gives one
place to normalise Amap's response shape and turn infocodes into readable Chinese.
"""

from __future__ import annotations

import math

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel

from app.amap.client import get_amap_client
from app.models.domain import PoiOut

router = APIRouter(prefix="/api/poi", tags=["poi"])


class PoiSearchResponse(BaseModel):
    count: int
    pois: list[PoiOut]


class PoiTipsResponse(BaseModel):
    tips: list[PoiOut]


@router.get("/search", response_model=PoiSearchResponse)
async def search_places(
    keyword: str = Query(min_length=1, max_length=80),
    city: str | None = Query(default=None, max_length=40),
    page: int = Query(default=1, ge=1, le=100),
) -> PoiSearchResponse:
    """Full-text POI search (/v3/place/text). For a deliberate search."""
    cleaned = keyword.strip()
    if not cleaned:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "搜索关键词不能为空")
    result = await get_amap_client().place_text(cleaned, city, page=page)
    return PoiSearchResponse(
        count=result.count,
        pois=[PoiOut.model_validate(poi) for poi in result.pois],
    )


@router.get("/tips", response_model=PoiTipsResponse)
async def search_tips(
    keyword: str = Query(min_length=1, max_length=80),
    city: str | None = Query(default=None, max_length=40),
) -> PoiTipsResponse:
    """Autocomplete (/v3/assistant/inputtips). Cheaper and faster than /search, which is
    why the debounced input box uses this one."""
    cleaned = keyword.strip()
    if not cleaned:
        return PoiTipsResponse(tips=[])
    tips = await get_amap_client().inputtips(cleaned, city)
    return PoiTipsResponse(tips=[PoiOut.model_validate(tip) for tip in tips])


@router.get("/regeo")
async def regeo(lng: float = Query(...), lat: float = Query(...)) -> dict:
    """坐标 -> 地址与最近 POI 名。地图选点添加时预填名称/地址用。"""
    if not (math.isfinite(lng) and math.isfinite(lat)):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "经纬度必须是有限数值")
    if not (-180.0 <= lng <= 180.0 and -90.0 <= lat <= 90.0):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "经纬度超出合法范围")
    result = await get_amap_client().regeo(lng, lat)
    return result
