<script setup lang="ts">
import { h, onBeforeUnmount, onMounted, ref, render, shallowRef, watch } from 'vue'

import { ensureAmap, useAmap } from '@/composables/useAmap'
import type { AMapNS } from '@/composables/useAmap'
import { BedDouble, Flag, LocateFixed } from '@/components/icons'
import { useSettingsStore } from '@/stores/settings'
import { useTripStore } from '@/stores/trip'
import type { Place } from '@/types/domain'
import { wgs84ToGcj02 } from '@/utils/coords'
import { safeHexColor, safeImgUrl } from '@/utils/uuid'

const DEFAULT_CENTER: [number, number] = [121.4737, 31.2304]
const DEFAULT_ZOOM = 12

type AnchorKind = '' | 'start' | 'end'

interface MarkerEntry {
  marker: AMapNS
  el: HTMLElement
  img: HTMLImageElement
  num: HTMLElement
  pill: HTMLElement
  pillKind: AnchorKind
  who: HTMLElement
  whoSig: string
  photoBroken: boolean
  // 脏检查缓存：避免无变化时重复触发高德 SDK 位置/标题/层级重绘
  lastLng: number
  lastLat: number
  lastTitle: string
  lastIndex: number
  lastOwnerColor: string
}

interface RouteOverlays {
  casing: AMapNS
  core: AMapNS
  hl: AMapNS
}

const host = ref<HTMLDivElement | null>(null)
const map = shallowRef<AMapNS>(null)
const amapNs = shallowRef<AMapNS>(null)
const initError = ref('')
const locating = ref(false)
const locateNote = ref('')

const emit = defineEmits<{ pick: [point: { lng: number; lat: number }] }>()

const { status } = useAmap()
const settings = useSettingsStore()
const store = useTripStore()

const markers = new Map<string, MarkerEntry>()
const route = shallowRef<RouteOverlays | null>(null)
let fittedSignature = ''
let pendingFitSignature = ''
let fitPending = false
let mapReady = false
let wasHidden = false
let mapRo: ResizeObserver | null = null

function fitOverlays(immediately = false) {
  const m = map.value
  const el = host.value
  if (!m || !el || el.clientWidth === 0 || el.clientHeight === 0) {
    fitPending = true
    return
  }
  const overlays = m.getAllOverlays('marker')
  if (!overlays.length) return
  fitPending = false
  if (pendingFitSignature) fittedSignature = pendingFitSignature
  requestAnimationFrame(() => {
    const curr = map.value
    const currEl = host.value
    if (!curr || !currEl || currEl.clientWidth === 0 || currEl.clientHeight === 0) {
      fitPending = true
      return
    }
    curr.resize?.()
    const list = curr.getAllOverlays('marker')
    if (list.length > 0) curr.setFitView(list, immediately, [64, 64, 64, 64], 15)
  })
}

const CASING_LIGHT = '#222222'
const CASING_DARK = '#dce4ee'
const ACCENT_LIGHT = '#e02849'
const ACCENT_DARK = '#ff5a79'
const NO_OWNER = '#55606d'

function accentColor(): string {
  return settings.theme === 'dark' ? ACCENT_DARK : ACCENT_LIGHT
}

function basemapStyle(): string {
  return settings.basemapDark ? 'amap://styles/dark' : 'amap://styles/normal'
}

function locateMe() {
  if (locating.value || !map.value || !navigator.geolocation) return
  locating.value = true
  locateNote.value = ''
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locating.value = false
      const [lng, lat] = wgs84ToGcj02(pos.coords.longitude, pos.coords.latitude)
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
        locateNote.value = '定位结果无效'
        setTimeout(() => (locateNote.value = ''), 4000)
        return
      }
      map.value?.setZoomAndCenter(14, [lng, lat], false, 200)
    },
    (err) => {
      locating.value = false
      locateNote.value =
        err.code === err.PERMISSION_DENIED
          ? '定位被拒绝：请在浏览器地址栏允许定位权限'
          : '定位失败，请稍后再试'
      setTimeout(() => (locateNote.value = ''), 4000)
    },
    { enableHighAccuracy: true, timeout: 8000 },
  )
}

onMounted(async () => {
  let AMap: AMapNS
  try {
    AMap = await ensureAmap()
  } catch {
    initError.value = '地图没能加载出来'
    return
  }
  if (!host.value) return

  amapNs.value = AMap
  const firstPlace = store.currentPlaces[0]
  const initialCenter: [number, number] = firstPlace
    ? [firstPlace.lng, firstPlace.lat]
    : DEFAULT_CENTER
  mapReady = false
  wasHidden = host.value.clientWidth === 0 || host.value.clientHeight === 0
  map.value = new AMap.Map(host.value, {
    center: initialCenter,
    zoom: DEFAULT_ZOOM,
    resizeEnable: true,
    viewMode: '2D',
    mapStyle: basemapStyle(),
  })
  map.value.addControl(new AMap.Scale())
  map.value.on('complete', () => {
    mapReady = true
    if (fitPending || (!fittedSignature && markers.size > 0)) {
      fitOverlays(true)
    }
  })
  bindPickHandlers()
  syncMarkers()

  mapRo = new ResizeObserver(() => {
    const el = host.value
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) {
      wasHidden = true
      return
    }
    // 容器尺寸变动或从隐藏切换为可见（手机切到地图页）时重算画布尺寸并居中包络标点
    map.value?.resize?.()
    if (fitPending || (wasHidden && markers.size > 0)) {
      wasHidden = false
      fitOverlays(true)
    }
  })
  mapRo.observe(host.value)
})

let detachPickHandlers: (() => void) | null = null

function bindPickHandlers() {
  const m = map.value
  const hostEl = host.value
  if (!m || !hostEl) return

  const onRightClick = (e: { lnglat?: { getLng: () => number; getLat: () => number } }) => {
    const ll = e?.lnglat
    if (ll) emit('pick', { lng: ll.getLng(), lat: ll.getLat() })
  }
  m.on('rightclick', onRightClick)

  let timer: ReturnType<typeof setTimeout> | null = null
  let start: { x: number; y: number } | null = null
  const clear = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
    start = null
  }
  const onTouchStart = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) return clear()
    const t = ev.touches[0]
    start = { x: t.clientX, y: t.clientY }
    timer = setTimeout(() => {
      timer = null
      if (!start || !map.value || !amapNs.value) return
      const rect = hostEl.getBoundingClientRect()
      const lnglat = map.value.containerToLngLat?.(
        new amapNs.value.Pixel(start.x - rect.left, start.y - rect.top),
      )
      if (lnglat?.getLng) emit('pick', { lng: lnglat.getLng(), lat: lnglat.getLat() })
    }, 550)
  }
  const onTouchMove = (ev: TouchEvent) => {
    if (!start) return
    const t = ev.touches[0]
    if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > 12) clear()
  }
  hostEl.addEventListener('touchstart', onTouchStart, { passive: true })
  hostEl.addEventListener('touchmove', onTouchMove, { passive: true })
  hostEl.addEventListener('touchend', clear)
  hostEl.addEventListener('touchcancel', clear)
  detachPickHandlers = () => {
    clear()
    m.off?.('rightclick', onRightClick)
    hostEl.removeEventListener('touchstart', onTouchStart)
    hostEl.removeEventListener('touchmove', onTouchMove)
    hostEl.removeEventListener('touchend', clear)
    hostEl.removeEventListener('touchcancel', clear)
  }
}

watch(
  () => [settings.basemapDark, settings.theme] as const,
  () => {
    map.value?.setMapStyle?.(basemapStyle())
    syncPolyline()
  },
)

onBeforeUnmount(() => {
  mapRo?.disconnect()
  mapRo = null
  detachPickHandlers?.()
  detachPickHandlers = null
  for (const entry of markers.values()) render(null, entry.pill)
  markers.clear()
  route.value = null
  map.value?.destroy?.()
  map.value = null
})

function createMarker(AMap: AMapNS, m: AMapNS, place: Place, index: number): MarkerEntry {
  const el = document.createElement('div')
  el.className = 'tp-marker'
  const img = document.createElement('img')
  img.className = 'tp-marker__img'
  img.alt = ''
  img.referrerPolicy = 'no-referrer'
  const num = document.createElement('span')
  num.className = 'tp-marker__num'
  const pill = document.createElement('span')
  pill.className = 'tp-marker__pill'
  const who = document.createElement('span')
  who.className = 'tp-marker__who'
  el.append(img, num, pill, who)

  const marker = new AMap.Marker({
    position: [place.lng, place.lat],
    content: el,
    anchor: 'center',
    zIndex: 100 + index,
  })
  const entry: MarkerEntry = {
    marker,
    el,
    img,
    num,
    pill,
    who,
    whoSig: '',
    pillKind: '',
    photoBroken: false,
    lastLng: place.lng,
    lastLat: place.lat,
    lastTitle: '',
    lastIndex: -1,
    lastOwnerColor: '',
  }
  el.addEventListener('click', () => store.selectPlace(place.id))
  img.addEventListener('error', () => {
    entry.photoBroken = true
    el.classList.remove('tp-marker--photo')
  })
  m.add(marker)
  return entry
}

function anchorKindOf(placeId: string): AnchorKind {
  const day = store.currentDay
  if (!day) return ''
  if (day.start_place_id === placeId) return 'start'
  return day.end_place_id === placeId ? 'end' : ''
}

const WHO_MAX_CHIPS = 2

function paintWho(entry: MarkerEntry, placeId: string) {
  const viewers = store.presenceOnPlace.get(placeId) ?? []
  const shown = viewers.slice(0, WHO_MAX_CHIPS)
  const extra = viewers.length - shown.length
  const sig = `${shown.map((v) => `${v.client_id}:${v.name}:${v.color}`).join('|')}#${extra}`
  if (entry.whoSig === sig) return
  entry.whoSig = sig

  entry.who.textContent = ''
  for (const v of shown) {
    const chip = document.createElement('i')
    chip.className = 'tp-marker__whoitem'
    chip.style.setProperty('--tp-who', safeHexColor(v.color, NO_OWNER))
    chip.textContent = (v.name || '?').slice(0, 1).toUpperCase()
    chip.title = `${v.name || '同伴'} 在这一站`
    entry.who.append(chip)
  }
  if (extra > 0) {
    const more = document.createElement('i')
    more.className = 'tp-marker__whoitem tp-marker__whoitem--more'
    more.textContent = `+${extra}`
    more.title = `还有 ${extra} 人在这一站`
    entry.who.append(more)
  }
  entry.el.classList.toggle('tp-marker--watched', viewers.length > 0)
}

function paintOwner(entry: MarkerEntry, place: Place) {
  const nextColor = safeHexColor(store.creatorColorOf(place.added_by), NO_OWNER)
  if (entry.lastOwnerColor === nextColor) return
  entry.lastOwnerColor = nextColor
  entry.el.style.setProperty('--tp-fill', nextColor)
}

function paintMarker(entry: MarkerEntry, place: Place, index: number) {
  const { el } = entry
  paintOwner(entry, place)
  if (entry.lastTitle !== place.name) {
    entry.lastTitle = place.name
    el.title = place.name
  }

  const safePhoto = entry.photoBroken ? '' : safeImgUrl(place.photo_url)
  if (safePhoto && entry.img.dataset.src !== safePhoto) {
    entry.img.dataset.src = safePhoto
    entry.img.src = safePhoto
  }
  el.classList.toggle('tp-marker--photo', !!safePhoto)

  const selected = place.id === store.selectedPlaceId
  el.classList.toggle('tp-marker--sel', selected)
  if (entry.lastIndex !== index || selected) {
    entry.lastIndex = index
    entry.num.textContent = String(index + 1)
    entry.marker.setzIndex(selected ? 300 : 100 + index)
  }

  if (entry.lastLng !== place.lng || entry.lastLat !== place.lat) {
    entry.lastLng = place.lng
    entry.lastLat = place.lat
    entry.marker.setPosition([place.lng, place.lat])
  }

  const kind = anchorKindOf(place.id)
  if (kind !== entry.pillKind) {
    entry.pillKind = kind
    el.classList.toggle('tp-marker--anchored', kind !== '')
    const icon = kind === 'start' ? Flag : kind === 'end' ? BedDouble : null
    render(icon ? h(icon, { size: 11, strokeWidth: 2.6 }) : null, entry.pill)
  }
  paintWho(entry, place.id)
}

function syncMarkers() {
  const m = map.value
  if (!m) return

  const wanted = store.currentPlaces
  const wantedIds = new Set(wanted.map((p) => p.id))

  for (const [id, entry] of markers) {
    if (!wantedIds.has(id)) {
      m.remove(entry.marker)
      render(null, entry.pill)
      markers.delete(id)
    }
  }

  const AMap = amapNs.value
  if (AMap) {
    wanted.forEach((place, index) => {
      let entry = markers.get(place.id)
      if (!entry) {
        entry = createMarker(AMap, m, place, index)
        markers.set(place.id, entry)
      }
      paintMarker(entry, place, index)
    })
  }

  syncPolyline()

  const signature = wanted.map((p) => p.id).join(',')
  if (wanted.length > 0 && signature !== fittedSignature) {
    pendingFitSignature = signature
    const hostEl = host.value
    if (mapReady && hostEl && hostEl.clientWidth > 0 && hostEl.clientHeight > 0) {
      fitOverlays(false)
    } else {
      fitPending = true
    }
  }
}

function dropRoute() {
  const r = route.value
  if (r && map.value) map.value.remove([r.casing, r.core, r.hl])
  route.value = null
}

function syncPolyline() {
  const m = map.value
  const AMap = amapNs.value
  if (!m || !AMap) return

  const path = store.currentPlaces.map((p) => [p.lng, p.lat])
  if (path.length < 2) {
    dropRoute()
    return
  }

  const accent = accentColor()
  const casingColor = settings.basemapDark ? CASING_DARK : CASING_LIGHT
  if (!route.value) {
    const base = { path, lineJoin: 'round', lineCap: 'round', bubble: true }
    route.value = {
      casing: new AMap.Polyline({
        ...base,
        strokeColor: casingColor,
        strokeWeight: 7,
        strokeOpacity: 0.22,
        zIndex: 40,
      }),
      core: new AMap.Polyline({
        ...base,
        strokeColor: accent,
        strokeWeight: 3.5,
        strokeOpacity: 0.92,
        showDir: true,
        zIndex: 50,
      }),
      hl: new AMap.Polyline({
        ...base,
        strokeColor: accent,
        strokeWeight: 6,
        strokeOpacity: 0.96,
        zIndex: 60,
      }),
    }
    m.add([route.value.casing, route.value.core, route.value.hl])
  } else {
    const { casing, core, hl } = route.value
    casing.setPath(path)
    core.setPath(path)
    casing.setOptions({ strokeColor: casingColor })
    core.setOptions({ strokeColor: accent })
    hl.setOptions({ strokeColor: accent })
  }
  syncLegHighlight()
}

function syncLegHighlight() {
  const r = route.value
  if (!r) return
  const places = store.currentPlaces
  const i = places.findIndex((p) => p.id === store.selectedPlaceId)
  const from = i > 0 ? places[i - 1] : places[0]
  const to = i > 0 ? places[i] : places[1]
  const hasLeg = i >= 0 && !!to
  if (!hasLeg) {
    r.hl.hide()
    return
  }
  r.hl.setPath([
    [from.lng, from.lat],
    [to.lng, to.lat],
  ])
  r.hl.show()
}

/** 选中地点仅 O(1) 切换旧/新两枚 Marker 的视觉状态并平移动画，绝不触发全量 syncMarkers。 */
watch(
  () => store.selectedPlaceId,
  (nextId, prevId) => {
    if (prevId && prevId !== nextId) {
      const prev = markers.get(prevId)
      if (prev) {
        prev.el.classList.remove('tp-marker--sel')
        prev.marker.setzIndex(100 + Math.max(0, prev.lastIndex))
      }
    }
    if (nextId) {
      const next = markers.get(nextId)
      if (next) {
        next.el.classList.add('tp-marker--sel')
        next.marker.setzIndex(300)
        map.value?.panTo(next.marker.getPosition())
      }
    }
    syncLegHighlight()
  },
)

/** 地点列表或起终点锚点变化时同步标记与折线。 */
watch(
  () => [store.currentPlaces, store.currentDay?.start_place_id, store.currentDay?.end_place_id] as const,
  () => syncMarkers(),
)

watch(
  () => store.presenceOnPlace,
  () => {
    for (const [id, entry] of markers) paintWho(entry, id)
  },
)

watch(
  () => store.participants,
  () => {
    for (const [id, entry] of markers) {
      const place = store.placeById.get(id)
      if (place) paintOwner(entry, place)
    }
  },
  { deep: false },
)

defineExpose({
  getMap: () => map.value,
})
</script>

<template>
  <div
    class="map-panel"
    :class="{
      'map-panel--dark-basemap': settings.basemapDark,
      'map-panel--with-pet': settings.prefs.pet_visible,
    }"
  >
    <div ref="host" class="map-panel__host" />

    <div v-if="status === 'ready'" class="map-panel__tools">
      <button
        class="map-panel__locate"
        type="button"
        :disabled="locating"
        :title="locating ? '定位中…' : '将地图移动至当前位置'"
        @click="locateMe"
      >
        <LocateFixed class="ic" :size="14" />
        {{ locating ? '定位中…' : '我的位置' }}
      </button>
      <span v-if="locateNote" class="map-panel__note tiny">{{ locateNote }}</span>
    </div>

    <div v-if="status !== 'ready'" class="map-panel__overlay">
      <div class="card map-panel__box">
        <strong>{{ initError ? '地图暂未就绪' : '正在加载地图…' }}</strong>
        <p class="muted tiny">
          {{ initError ? '可点击顶栏右上角地图状态点查看配置详情。' : '请稍候，马上为你呈现实景路线。' }}
        </p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.map-panel {
  position: absolute;
  inset: 0;
}
.map-panel__host {
  width: 100%;
  height: 100%;
}
.map-panel__tools {
  position: absolute;
  z-index: 10;
  right: 16px;
  bottom: 24px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-end;
}

@media (min-width: 861px) {
  /* 仅当用户手动在设置中开启宠物挂件时才让位 */
  .map-panel--with-pet .map-panel__tools {
    right: 120px;
  }
}
@media (max-width: 860px) {
  .map-panel__tools {
    right: auto;
    left: 14px;
    bottom: 62px;
    align-items: flex-start;
  }
  .map-panel__locate {
    min-height: 38px;
  }
}

.map-panel__locate {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-md);
  cursor: pointer;
  transition:
    transform var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease);
}
.map-panel__locate:hover:not(:disabled) {
  background: var(--surface-hover);
  box-shadow: var(--shadow-lg);
  transform: translateY(-1px);
}
.map-panel__locate:active:not(:disabled) {
  transform: scale(0.97);
}
.map-panel__locate:disabled {
  color: var(--text-3);
}
.map-panel__note {
  padding: 6px 10px;
  color: var(--warn);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  box-shadow: var(--shadow-sm);
}
.map-panel__overlay {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  background: var(--surface-2);
}
.map-panel__box {
  max-width: 320px;
  padding: 20px 24px;
  text-align: center;
}
.map-panel__box p {
  margin: 8px 0 0;
}
</style>

<style>
/* 高德 Marker 节点位于 SDK DOM 树中，保持全局作用域样式 */
.tp-marker {
  --tp-fill: var(--warp-none, #55606d);
  position: relative;
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: 36px;
  height: 36px;
  background: var(--tp-fill);
  border: 2.5px solid #ffffff;
  border-radius: 50%;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.22);
  cursor: pointer;
  transition:
    transform var(--dur) var(--ease-pop),
    box-shadow var(--dur) var(--ease);
}

.tp-marker:hover {
  transform: scale(1.1);
}

.tp-marker__img {
  display: none;
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: 50%;
}

.tp-marker__num {
  font-size: calc(12px * var(--fs-scale));
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: #ffffff;
}

.tp-marker--photo {
  background: var(--surface-3);
}
.tp-marker--photo .tp-marker__img {
  display: block;
}
.tp-marker--photo .tp-marker__num {
  position: absolute;
  right: -4px;
  bottom: -3px;
  display: grid;
  place-items: center;
  width: 17px;
  height: 17px;
  font-size: calc(10px * var(--fs-scale));
  color: #ffffff;
  background: var(--tp-fill);
  border: 1.5px solid #ffffff;
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.24);
}

.tp-marker__pill {
  position: absolute;
  top: -7px;
  right: -6px;
  display: none;
  place-items: center;
  width: 18px;
  height: 18px;
  color: var(--tp-fill);
  background: #ffffff;
  border-radius: 50%;
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.28);
}
.tp-marker--anchored .tp-marker__pill {
  display: grid;
}

.tp-marker__who {
  position: absolute;
  bottom: -5px;
  left: -5px;
  display: none;
  gap: 1px;
}
.tp-marker--watched .tp-marker__who {
  display: flex;
}
.tp-marker__whoitem {
  display: grid;
  place-items: center;
  width: 16px;
  height: 16px;
  font-size: calc(9px * var(--fs-scale));
  font-style: normal;
  font-weight: 700;
  color: #ffffff;
  background: var(--tp-who, #55606d);
  border: 1.5px solid #ffffff;
  border-radius: 50%;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
}
.tp-marker__whoitem--more {
  --tp-who: #222222;
  font-size: calc(8px * var(--fs-scale));
}

.tp-marker--sel {
  transform: scale(1.24);
  box-shadow:
    0 0 0 2px var(--accent),
    0 0 0 6px color-mix(in srgb, var(--accent) 26%, transparent),
    0 6px 16px rgba(0, 0, 0, 0.28);
}

.map-panel--dark-basemap .amap-logo img,
.map-panel--dark-basemap .amap-copyright,
.map-panel--dark-basemap .amap-scale-text {
  filter: invert(0.92) hue-rotate(180deg);
  opacity: 0.85;
}
</style>
