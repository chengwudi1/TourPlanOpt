<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue'
import { useRoute, useRouter } from 'vue-router'

import AmapKeyCheck from '@/components/AmapKeyCheck.vue'
import AppModal from '@/components/AppModal.vue'
import DaySection from '@/components/DaySection.vue'
import JoinGate from '@/components/JoinGate.vue'
import OpTicker from '@/components/OpTicker.vue'
import PlaceSearch from '@/components/PlaceSearch.vue'
import TripHeader from '@/components/TripHeader.vue'
import TripMasthead from '@/components/TripMasthead.vue'
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  BedDouble,
  ChevronDown,
  Compass,
  ExternalLink,
  Flag,
  List,
  Lock,
  LockOpen,
  Map as MapIcon,
  MessageSquare,
  Package,
  Pencil,
  Plus,
  Receipt,
} from '@/components/icons'
import { useCityCoverCandidates } from '@/composables/useCityCover'
import { getClientId, setClientName, sessionGet, sessionSet } from '@/composables/useClientIdentity'
import { useCopy } from '@/composables/useCopy'
import { useNarrowView } from '@/composables/useNarrowView'
import { recordRecentTrip } from '@/composables/useRecentTrips'
import { useAssistantStore } from '@/stores/assistant'
import { useAuthStore } from '@/stores/auth'
import { useDialogStore } from '@/stores/dialog'
import { useFeedbackStore } from '@/stores/feedback'
import { useSettingsStore } from '@/stores/settings'
import { useSocketStore } from '@/stores/socket'
import { useTripStore } from '@/stores/trip'
import { useWeatherStore } from '@/stores/weather'
import type { Place, Poi } from '@/types/domain'
import { ApiError, apiFetch } from '@/utils/api'
import { anchorMenu, type MenuPosition } from '@/utils/anchorMenu'
import { formatMoney } from '@/utils/money'
import { tripUrl } from '@/utils/shareUrl'
import { formatMin } from '@/utils/time'

// 非首屏重型组件全部异步按需拆包，大幅缩短行程页首帧解析与加载时间
const MapPanel = defineAsyncComponent(() => import('@/components/MapPanel.vue'))
const ChecklistPanel = defineAsyncComponent(() => import('@/components/ChecklistPanel.vue'))
const ExpensePanel = defineAsyncComponent(() => import('@/components/ExpensePanel.vue'))
const MessagePanel = defineAsyncComponent(() => import('@/components/MessagePanel.vue'))
const RecommendPanel = defineAsyncComponent(() => import('@/components/RecommendPanel.vue'))
const StashPanel = defineAsyncComponent(() => import('@/components/StashPanel.vue'))
const CoverPicker = defineAsyncComponent(() => import('@/components/CoverPicker.vue'))
const AssistantPanel = defineAsyncComponent(() => import('@/components/AssistantPanel.vue'))
const Sprite = defineAsyncComponent(() => import('@/components/Sprite.vue'))

const props = defineProps<{ tripId: string }>()

const store = useTripStore()
const socket = useSocketStore()
const auth = useAuthStore()
const settings = useSettingsStore()
const assistant = useAssistantStore()
const feedback = useFeedbackStore()
const dialog = useDialogStore()
const weather = useWeatherStore()
const copy = useCopy()

const joined = ref(Boolean(sessionGet('tourplanopt.joined')))
const selfId = computed(() => getClientId())

const mobileView = ref<'list' | 'map'>('list')
const narrow = useNarrowView()
const sheetOpen = computed(() => narrow.value && !!store.selectedPlaceId)
const loadFail = computed(() => store.loadError ?? socket.fatalError)

/** 窄屏首次打开地图视图（或打开地点抽屉）才挂载高德地图，避免首屏手机端白等地图 SDK。 */
const mapEverOpened = ref(!narrow.value)
watch(
  () => !narrow.value || mobileView.value === 'map' || sheetOpen.value,
  (need) => {
    if (need) mapEverOpened.value = true
  },
  { immediate: true },
)

let viewBeforeSheet: 'list' | 'map' = 'list'
watch(sheetOpen, (open) => {
  if (open) {
    viewBeforeSheet = mobileView.value
    mobileView.value = 'map'
    return
  }
  if (mobileView.value === 'map') mobileView.value = viewBeforeSheet
})

// -- 分栏：首次访问才挂载，切走走 v-show 保草稿 -----------------------------------------

type Pane = 'trip' | 'checklist' | 'cost' | 'chat'
const PANES: Pane[] = ['trip', 'checklist', 'cost', 'chat']

function readPane(value: unknown): Pane {
  return PANES.includes(value as Pane) ? (value as Pane) : 'trip'
}

const route = useRoute()
const router = useRouter()
const pane = ref<Pane>(readPane(route.query.pane))
const visitedPanes = ref<Set<Pane>>(new Set([pane.value]))

watch(
  pane,
  (p) => {
    if (!visitedPanes.value.has(p)) {
      const next = new Set(visitedPanes.value)
      next.add(p)
      visitedPanes.value = next
    }
    void router.replace({ query: { ...route.query, pane: p === 'trip' ? undefined : p } })
  },
  { immediate: true },
)
watch(
  () => route.query.pane,
  (v) => {
    pane.value = readPane(v)
  },
)

/** AI 助手面板按需挂载：打开过一次才引入。 */
const assistantMounted = ref(false)
watch(
  () => assistant.open,
  (open) => {
    if (open) assistantMounted.value = true
  },
  { immediate: true },
)

function showMobileView(view: 'list' | 'map') {
  mobileView.value = view
  pane.value = 'trip'
}

function showPane(p: Pane) {
  pane.value = p
  mobileView.value = 'list'
}

// -- 窄屏聊天抽屉 ------------------------------------------------------------------------

const chatWanted = computed(() => pane.value === 'chat')
const chatSheetShown = ref(false)
const chatSheetEl = ref<InstanceType<typeof AppModal> | null>(null)

watch(
  chatWanted,
  (on) => {
    if (on) {
      if (narrow.value) chatSheetShown.value = true
      return
    }
    if (chatSheetShown.value) chatSheetEl.value?.close()
  },
  { immediate: true },
)

watch(narrow, (isNarrow) => {
  if (!isNarrow) {
    if (chatSheetShown.value) chatSheetShown.value = false
    return
  }
  if (chatWanted.value && !chatSheetShown.value) chatSheetShown.value = true
})

function onChatSheetClosed() {
  chatSheetShown.value = false
  if (pane.value === 'chat') pane.value = 'trip'
}

const chatBadge = computed(() =>
  store.chatUnread > 9 ? '9+' : String(store.chatUnread),
)

// -- 窄屏改动台账抽屉 --------------------------------------------------------------------

const ledgerOpen = ref(false)
function openLedger() {
  ledgerOpen.value = true
  store.setOpsInView(true)
}
function onLedgerClosed() {
  ledgerOpen.value = false
  store.setOpsInView(false)
}
watch(narrow, (isNarrow) => {
  if (!isNarrow && ledgerOpen.value) {
    ledgerOpen.value = false
    store.setOpsInView(false)
  }
})

function focusPlace(placeId: string) {
  const place = store.placeById.get(placeId)
  if (!place) return
  selectDay(place.day_id)
  store.selectPlace(placeId)
}

function gotoTeammatePlace(placeId: string) {
  focusPlace(placeId)
  showPane('trip')
}

function openChatRef(refItem: { placeId?: string; dayId?: string }) {
  if (refItem.dayId) {
    selectDay(refItem.dayId)
    return
  }
  const placeId = refItem.placeId
  if (!placeId) return
  focusPlace(placeId)
  if (chatSheetShown.value) chatSheetEl.value?.close()
}

watch(
  () => store.chatOpenWanted,
  () => showPane('chat'),
)

function onVisibility() {
  if (!document.hidden) store.flushChatSummary()
}

let opErrorToast: number | null = null
watch(
  () => store.opError,
  (err) => {
    if (!err) return
    if (opErrorToast !== null) feedback.dismiss(opErrorToast)
    opErrorToast = feedback.show({
      kind: err.level,
      message: err.message,
      hint: err.hint,
    })
  },
)

const docOpen = computed(() => pane.value !== 'trip')
const immersiveMap = computed(() => narrow.value && mobileView.value === 'map' && !docOpen.value)

// -- 天折叠记忆 --------------------------------------------------------------------------

const expandKey = `tourplanopt.day-expanded-${props.tripId}`
const expandedIds = ref<Set<string>>(new Set())
const touchedDays = new Set<string>()
let knownDays = new Set<string>()

function persistExpanded() {
  try {
    localStorage.setItem(expandKey, JSON.stringify([...expandedIds.value]))
  } catch {
    /* 无痕模式忽略 */
  }
}

function setExpanded(dayId: string, on: boolean) {
  if (expandedIds.value.has(dayId) === on) return
  const next = new Set(expandedIds.value)
  if (on) next.add(dayId)
  else next.delete(dayId)
  expandedIds.value = next
  persistExpanded()
}

function toggleDay(dayId: string) {
  touchedDays.add(dayId)
  setExpanded(dayId, !expandedIds.value.has(dayId))
}

function selectDay(dayId: string) {
  store.currentDayId = dayId
  setExpanded(dayId, true)
}

function initExpand() {
  const ids = store.days.map((d) => d.id)
  knownDays = new Set(ids)
  let saved: unknown = null
  try {
    saved = JSON.parse(localStorage.getItem(expandKey) ?? 'null')
  } catch {
    saved = null
  }
  const next = new Set(
    Array.isArray(saved) ? saved.filter((id): id is string => ids.includes(id)) : [],
  )
  if (!Array.isArray(saved) && store.currentDayId) next.add(store.currentDayId)
  expandedIds.value = next
}

async function removeDay(dayId: string) {
  const ok = await dialog.confirm({
    title: '删除这空白的一天？',
    message: '这一天尚未安排地点，删除后将从行程中去掉，同伴的视图同步变化。',
    confirmLabel: '删除',
    danger: true,
  })
  if (ok) store.deleteDay(dayId)
}

async function renameDay(dayId: string) {
  const day = store.dayById.get(dayId)
  if (!day) return
  const name = await dialog.prompt({
    title: '当天名称',
    message: `留空则恢复为默认的「第 ${day.day_index + 1} 天」。`,
    value: day.title,
    required: false,
    maxLength: 120,
    confirmLabel: '保存',
  })
  if (name === null) return
  store.updateDay(dayId, { title: name.trim() })
}

async function renamePlace(place: Place) {
  closeCardMenu()
  const name = await dialog.prompt({
    title: '地点名称',
    value: place.name,
    maxLength: 120,
    confirmLabel: '保存',
    emptyMessage: '请输入地点名称',
  })
  if (name === null) return
  const next = name.trim()
  if (next && next !== place.name) store.updatePlace(place.id, { name: next })
}

const searchEl = ref<InstanceType<typeof PlaceSearch> | null>(null)
const recoEl = ref<{ toggle: () => void } | null>(null)
const recoEverOpened = ref(false)
const recoOpen = ref(false)
const cityText = computed(() => store.trip?.city?.trim() ?? '')

function toggleReco() {
  if (!recoEverOpened.value) {
    recoEverOpened.value = true
    void nextTick(() => recoEl.value?.toggle())
    return
  }
  recoEl.value?.toggle()
}

const mapRecoEl = ref<{ toggle: () => void } | null>(null)
const mapRecoOpen = ref(false)

let flashTimer: ReturnType<typeof setTimeout> | null = null
const flash = ref(false)

function askAddHere(dayId: string) {
  selectDay(dayId)
  searchEl.value?.focus()
  if (flashTimer) clearTimeout(flashTimer)
  flash.value = true
  flashTimer = setTimeout(() => (flash.value = false), 900)
}

async function setTripCity() {
  const city = await dialog.prompt({
    title: '目的地城市',
    message: '推荐与搜索的范围以该城市为准，留空则按已选地点自行判断。',
    value: store.trip?.city ?? '',
    placeholder: '例如 大理',
    required: false,
    maxLength: 60,
    confirmLabel: '保存',
  })
  if (city === null) return
  store.updateTripFields({ city: city.trim() })
}

async function renameTrip(current: string) {
  const name = await dialog.prompt({
    title: '行程名称',
    value: current,
    maxLength: 120,
    confirmLabel: '保存',
    emptyMessage: '请输入行程名称',
  })
  if (name === null) return
  store.updateTripFields({ title: name.trim() })
}

const coverOpen = ref(false)
const cityCoverPhotos = useCityCoverCandidates(
  () => (coverOpen.value ? (store.trip?.city ?? '') : ''),
)
const customCover = computed(() => store.trip?.cover_url ?? '')

function openCoverPicker() {
  coverOpen.value = true
}

function onCoverPick(url: string) {
  if (!store.trip || store.trip.cover_url === url) return
  store.updateTripFields({ cover_url: url })
  feedback.show({ message: '封面已更新，同行的人都会看到' })
}

function onCoverAuto() {
  if (!store.trip?.cover_url) return
  store.updateTripFields({ cover_url: '' })
  feedback.show({ message: '已恢复默认封面' })
}

async function onCoverFile(blob: Blob) {
  try {
    await store.uploadCover(blob)
    feedback.show({ message: '封面已更新，同行的人都会看到' })
  } catch (err) {
    feedback.show({
      kind: 'danger',
      message: '封面没有传上去',
      hint: err instanceof ApiError ? err.message : '网络或对接出了岔子，可以重来一次。',
    })
  }
}

async function copyShareLink() {
  const url = tripUrl(props.tripId)
  await copy(url, {
    receipt: '分享链接已复制，同行者打开即可共同编辑',
    fallbackTitle: '分享链接',
  })
}

async function copyTextItinerary() {
  const lines: string[] = []
  const title = store.trip?.title || '未命名行程'
  lines.push(`📍 ${title}${store.trip?.city ? `（${store.trip.city}）` : ''}`)
  for (const day of store.days) {
    const list = store.placesByDay.get(day.id) ?? []
    lines.push('')
    lines.push(`第 ${day.day_index + 1} 天${day.title ? ` · ${day.title}` : ''}`)
    for (const place of list) {
      const time = place.start_min !== null ? `${formatMin(place.start_min)} ` : ''
      lines.push(`${time}${place.name}${place.address ? `（${place.address}）` : ''}`)
    }
  }
  await copy(lines.join('\n'), {
    receipt: '文字版行程已复制，可直接贴进群聊',
    fallbackTitle: '文字版行程',
  })
}

function onJoin() {
  joined.value = true
  sessionSet('tourplanopt.joined', '1')
  socket.connect(props.tripId)
}

async function retryLoad() {
  try {
    await store.load(props.tripId)
  } catch {
    /* loadError 已展示 */
  }
  socket.connect(props.tripId)
}

let disposed = false

onMounted(async () => {
  // 并行启动认证态、行程快照与 WebSocket 连接（已 join 时），彻底消除三段串行首屏瀑布！
  if (joined.value) socket.connect(props.tripId)
  await Promise.all([
    auth.load(),
    store.load(props.tripId).catch(() => undefined),
  ])
  if (disposed) return

  if (auth.user && !joined.value) {
    joined.value = true
    setClientName(auth.user.name)
    sessionSet('tourplanopt.joined', '1')
    socket.connect(props.tripId)
  }
  initExpand()
  document.addEventListener('visibilitychange', onVisibility)
  if (!store.loadError) recordRecentTrip(props.tripId)
})

onBeforeUnmount(() => {
  disposed = true
  regeoController?.abort()
  regeoController = null
  if (flashTimer) clearTimeout(flashTimer)
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('click', closeCardMenuOnClick)
  window.removeEventListener('resize', closeCardMenu)
  socket.disconnect()
})

watch(
  () => store.currentDayId,
  (dayId) => {
    socket.sendPresence(dayId, store.selectedPlaceId)
    if (dayId) setExpanded(dayId, true)
  },
)

watch(
  () => store.timelines,
  () => {
    for (const [dayId, t] of Object.entries(store.timelines)) {
      if (t.warnings.length && !touchedDays.has(dayId)) setExpanded(dayId, true)
    }
  },
)

watch(
  () => store.days.map((d) => d.id).join(','),
  () => {
    const alive = new Set(store.days.map((d) => d.id))
    const next = new Set([...expandedIds.value].filter((id) => alive.has(id)))
    for (const id of alive) if (!knownDays.has(id)) next.add(id)
    knownDays = alive
    expandedIds.value = next
    persistExpanded()
  },
)

watch(
  () => store.trip?.city ?? '',
  (city) => {
    void weather.ensure(city)
  },
  { immediate: true },
)

async function onPoiPicked(poi: Poi) {
  store.opError = null
  store.addPlace({
    name: poi.name,
    lng: poi.lng,
    lat: poi.lat,
    address: poi.address,
    amap_poi_id: poi.id,
    photo_url: poi.photo,
  })
}

function onStash(poi: Poi) {
  store.opError = null
  store.stashAdd({
    name: poi.name,
    lng: poi.lng,
    lat: poi.lat,
    address: poi.address,
    amap_poi_id: poi.id,
    photo_url: poi.photo,
  })
}

const mapPick = ref<{
  lng: number
  lat: number
  name: string
  address: string
  loading: boolean
} | null>(null)
let mapPickSeq = 0
let regeoController: AbortController | null = null

function cancelMapPick() {
  mapPickSeq += 1
  regeoController?.abort()
  regeoController = null
  mapPick.value = null
}

function onMapPick(point: { lng: number; lat: number }) {
  const round = (v: number) => Math.round(v * 1e6) / 1e6
  const seq = ++mapPickSeq
  regeoController?.abort()
  const controller = new AbortController()
  regeoController = controller

  mapPick.value = {
    lng: round(point.lng),
    lat: round(point.lat),
    name: '',
    address: '',
    loading: true,
  }
  const current = mapPick.value
  apiFetch<{ name: string; address: string }>(
    `/api/poi/regeo?lng=${current.lng}&lat=${current.lat}`,
    { signal: controller.signal },
  )
    .then((info) => {
      // 用单调序号与 ref 代理解耦：Vue 3 会把对象包成 Proxy，对象引用比较必然失配导致永远 loading
      if (seq !== mapPickSeq || !mapPick.value) return
      mapPick.value.address = info.address || ''
      if (!mapPick.value.name.trim()) {
        mapPick.value.name = info.name || info.address || '地图选点'
      }
    })
    .catch((err) => {
      if (err instanceof DOMException && err.name === 'AbortError') return
      if (seq !== mapPickSeq || !mapPick.value) return
      if (!mapPick.value.name.trim()) {
        mapPick.value.name = '地图选点'
      }
    })
    .finally(() => {
      if (seq === mapPickSeq && mapPick.value) {
        mapPick.value.loading = false
      }
      if (regeoController === controller) {
        regeoController = null
      }
    })
}

function onMapPickEnter(e: KeyboardEvent) {
  if (e.isComposing) return
  e.preventDefault()
  confirmMapPick()
}

function confirmMapPick() {
  const p = mapPick.value
  if (!p?.name.trim()) return
  store.opError = null
  store.addPlace({ name: p.name.trim(), lng: p.lng, lat: p.lat, address: p.address })
  cancelMapPick()
}

function stashMapPick() {
  const p = mapPick.value
  if (!p?.name.trim()) return
  store.opError = null
  store.stashAdd({ name: p.name.trim(), lng: p.lng, lat: p.lat, address: p.address })
  cancelMapPick()
}

const mapPickDayLabel = computed(() => {
  const day = store.currentDay
  return day ? `第 ${day.day_index + 1} 天` : '行程'
})

const cardMenu = ref<{ place: Place; x: number; y: number } | null>(null)
const cardMenuEl = ref<HTMLElement | null>(null)
const cardMenuPos = ref<MenuPosition>({ left: 0, top: 0 })

function openCardMenu(place: Place, pos: { x: number; y: number }) {
  cardMenuPos.value = { left: pos.x, top: pos.y }
  cardMenu.value = { place, ...pos }
  void nextTick(() => {
    if (cardMenuEl.value) {
      cardMenuPos.value = anchorMenu(
        { left: pos.x, right: pos.x, top: pos.y, bottom: pos.y },
        cardMenuEl.value,
      )
    }
  })
}

function closeCardMenu() {
  cardMenu.value = null
}

const menuDay = computed(() => {
  const menu = cardMenu.value
  return menu ? (store.dayById.get(menu.place.day_id) ?? null) : null
})

const cardMenuOrder = computed(() => {
  const menu = cardMenu.value
  if (!menu) return { index: -1, count: 0 }
  const ordered = store.placesByDay.get(menu.place.day_id) ?? []
  return { index: ordered.findIndex((p) => p.id === menu.place.id), count: ordered.length }
})

const cardMenuOtherDays = computed(() => {
  const menu = cardMenu.value
  if (!menu) return []
  return store.days.filter((d) => d.id !== menu.place.day_id)
})

async function copyAddress(place: Place) {
  closeCardMenu()
  await copy(place.address || `${place.lng}, ${place.lat}`, {
    receipt: '地址已复制，可直接贴进地图或群聊',
    fallbackTitle: '地点地址',
  })
}

function closeCardMenuOnClick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest('.cardmenu')) closeCardMenu()
}

if (typeof window !== 'undefined') {
  window.addEventListener('click', closeCardMenuOnClick)
  window.addEventListener('resize', closeCardMenu)
}

if (import.meta.env.DEV) {
  ;(window as unknown as Record<string, unknown>).__trip = store
  ;(window as unknown as Record<string, unknown>).__socket = socket
  ;(window as unknown as Record<string, unknown>).__weather = weather
}
</script>

<template>
  <div class="shell">
    <TripHeader
      :title="store.trip?.title ?? ''"
      :city="store.trip?.city ?? ''"
      :presence="store.presence"
      :self-id="selfId"
      :status="socket.status"
      :chat-unread="store.chatUnread"
      :ops-unread="store.opUnread"
      @share="copyShareLink"
      @rename="renameTrip(store.trip?.title ?? '')"
      @set-city="setTripCity"
      @cover="openCoverPicker"
      @copy-text="copyTextItinerary"
      @chat="showPane('chat')"
      @ledger="openLedger"
      @goto="gotoTeammatePlace"
    />

    <!-- 按需悬浮诊断卡片（默认隐藏，点击顶栏地图状态点才展开） -->
    <AmapKeyCheck />

    <div v-if="loadFail" class="shell__loadfail">
      <div class="banner banner--danger">
        <div class="banner__body">
          <div class="banner__title">{{ loadFail.message }}</div>
          <div v-if="loadFail.hint" class="banner__hint tiny">{{ loadFail.hint }}</div>
          <div class="banner__hint tiny">
            检查链接是否完整，或回<RouterLink to="/">首页</RouterLink>重新打开。
            <button class="btn btn--sm" type="button" @click="void retryLoad()">再试一次</button>
          </div>
        </div>
      </div>
    </div>

    <div
      v-else
      class="shell__body"
      :class="{
        'map-open': mobileView === 'map',
        'doc-open': docOpen,
        'sheet-lift': sheetOpen,
      }"
    >
      <div class="panel">
        <!-- Airbnb 标志性底部细线指示器 Tabs -->
        <nav class="panebar" role="tablist" aria-label="行程内的页面">
          <button
            class="panebar__btn"
            :class="{ 'panebar__btn--on': pane === 'trip' }"
            type="button"
            role="tab"
            :aria-selected="pane === 'trip'"
            @click="pane = 'trip'"
          >
            <List class="ic" :size="14" /> 行程
            <span v-if="store.places.length" class="panebar__n tiny">{{ store.places.length }}</span>
          </button>
          <button
            class="panebar__btn"
            :class="{ 'panebar__btn--on': pane === 'checklist' }"
            type="button"
            role="tab"
            :aria-selected="pane === 'checklist'"
            @click="pane = 'checklist'"
          >
            <Package class="ic" :size="14" /> 清单
            <span v-if="store.checklist.length" class="panebar__n tiny">
              {{ store.checklistDoneCount }}/{{ store.checklist.length }}
            </span>
          </button>
          <button
            class="panebar__btn"
            :class="{ 'panebar__btn--on': pane === 'cost' }"
            type="button"
            role="tab"
            :aria-selected="pane === 'cost'"
            @click="pane = 'cost'"
          >
            <Receipt class="ic" :size="14" /> 费用
            <span v-if="store.expenses.length" class="panebar__n tiny">
              {{ formatMoney(store.spentCents) }}
            </span>
          </button>
          <button
            class="panebar__btn"
            :class="{ 'panebar__btn--on': pane === 'chat' }"
            type="button"
            role="tab"
            :aria-selected="pane === 'chat'"
            @click="pane = 'chat'"
          >
            <MessageSquare class="ic" :size="14" /> 聊天
            <span v-if="store.chatUnread" class="panebar__badge tiny mono">{{ chatBadge }}</span>
          </button>
        </nav>

        <OpTicker v-if="!narrow && store.opLog.length" />

        <div
          class="panel__scroll panel__content"
          :class="{ 'panel__content--fill': pane === 'chat' && !narrow }"
        >
          <div v-if="store.loading" class="skeletongroup" aria-label="正在加载行程">
            <div class="skeleton" style="height: 156px; border-radius: var(--radius-lg)" />
            <div class="skeleton" style="height: 46px; border-radius: var(--radius-pill)" />
            <div class="skeleton" style="height: 78px" />
            <div class="skeleton" style="height: 78px; width: 88%" />
          </div>

          <template v-else-if="store.trip">
            <!-- 封面 Hero 融入左栏自然滚动流：零滚动 JS、绝不挤压右侧高德地图！ -->
            <TripMasthead
              v-show="pane === 'trip'"
              @rename="renameTrip(store.trip?.title ?? '')"
              @pick-cover="openCoverPicker"
            />

            <!-- Airbnb 风格浮起搜索胶囊 -->
            <div v-show="pane === 'trip'" class="addbar" :class="{ 'addbar--flash': flash }">
              <div class="addbar__row">
                <PlaceSearch
                  ref="searchEl"
                  class="addbar__search"
                  bare
                  :city="store.trip.city"
                  @select="onPoiPicked"
                  @stash="onStash"
                />
                <span class="addbar__div" aria-hidden="true" />
                <button
                  class="addbar__reco"
                  type="button"
                  :aria-expanded="recoOpen"
                  :title="cityText ? `${cityText}的景点、美食与夜市` : '展开后可设置目的地城市'"
                  @click="toggleReco"
                >
                  <Compass class="ic" :size="14" /> 发现
                  <ChevronDown class="addbar__caret" :class="{ 'addbar__caret--on': recoOpen }" :size="14" />
                </button>
              </div>

              <RecommendPanel
                v-if="recoEverOpened"
                ref="recoEl"
                :city="store.trip.city"
                :trip-id="tripId"
                persist-open
                @update:open="recoOpen = $event"
                @set-city="setTripCity"
              />
            </div>

            <StashPanel v-if="store.stash.length" v-show="pane === 'trip'" />

            <div v-show="pane === 'trip'" class="daylist">
              <DaySection
                v-for="(day, i) in store.days"
                :key="day.id"
                :day="day"
                :expanded="expandedIds.has(day.id)"
                class="reveal"
                :style="{ '--i': i > 4 ? 4 : i }"
                @select="selectDay(day.id)"
                @toggle="toggleDay(day.id)"
                @rename="renameDay(day.id)"
                @remove="removeDay(day.id)"
                @menu="openCardMenu"
                @add-here="askAddHere(day.id)"
                @set-city="setTripCity"
              />
              <button class="addday" type="button" @click="store.addDay()">
                <Plus class="ic" :size="14" /> 添加一天
              </button>
            </div>

            <section
              v-if="visitedPanes.has('checklist')"
              v-show="pane === 'checklist'"
              class="page"
            >
              <p class="page__lead tiny muted">清单由同行人共同维护，打勾状态实时同步。</p>
              <ChecklistPanel />
            </section>

            <section
              v-if="visitedPanes.has('cost')"
              v-show="pane === 'cost'"
              class="page"
            >
              <p class="page__lead tiny muted">记录每笔开销，按人分摊并给出结算建议。</p>
              <ExpensePanel />
            </section>

            <section
              v-if="!narrow && visitedPanes.has('chat')"
              v-show="pane === 'chat'"
              class="page page--chat"
            >
              <MessagePanel :active="pane === 'chat'" @open-ref="openChatRef" />
            </section>
          </template>
        </div>
      </div>

      <div class="map-host">
        <MapPanel v-if="mapEverOpened" @pick="onMapPick" />
        <div v-if="immersiveMap" class="mapbar">
          <div class="mapbar__row">
            <PlaceSearch
              class="mapbar__search"
              bare
              :city="store.trip?.city ?? ''"
              @select="onPoiPicked"
              @stash="onStash"
            />
            <span class="mapbar__div" aria-hidden="true" />
            <button
              class="mapbar__reco"
              type="button"
              :aria-expanded="mapRecoOpen"
              @click="mapRecoEl?.toggle()"
            >
              <Compass class="ic" :size="14" /> 发现
              <ChevronDown
                class="mapbar__caret"
                :class="{ 'mapbar__caret--on': mapRecoOpen }"
                :size="14"
              />
            </button>
          </div>
          <RecommendPanel
            ref="mapRecoEl"
            :city="store.trip?.city ?? ''"
            :trip-id="tripId"
            :persist-open="false"
            @update:open="mapRecoOpen = $event"
            @set-city="setTripCity"
          />
        </div>
      </div>
    </div>

    <nav class="mobile-switch" aria-label="切换页面">
      <button
        class="mobile-switch__btn"
        :class="{ 'mobile-switch__btn--on': pane === 'trip' && mobileView === 'list' }"
        type="button"
        @click="showMobileView('list')"
      >
        <List class="ic" :size="16" /> 行程
      </button>
      <button
        class="mobile-switch__btn"
        :class="{ 'mobile-switch__btn--on': pane === 'trip' && mobileView === 'map' }"
        type="button"
        @click="showMobileView('map')"
      >
        <MapIcon class="ic" :size="16" /> 地图
      </button>
      <button
        class="mobile-switch__btn"
        :class="{ 'mobile-switch__btn--on': pane === 'checklist' }"
        type="button"
        @click="showPane('checklist')"
      >
        <Package class="ic" :size="16" /> 清单
      </button>
      <button
        class="mobile-switch__btn"
        :class="{ 'mobile-switch__btn--on': pane === 'cost' }"
        type="button"
        @click="showPane('cost')"
      >
        <Receipt class="ic" :size="16" /> 费用
      </button>
    </nav>

    <JoinGate v-if="!joined" @join="onJoin" />

    <AppModal
      v-if="chatSheetShown && narrow"
      ref="chatSheetEl"
      title="聊天"
      sub="同行的人都会看到这句话"
      variant="sheet"
      @close="onChatSheetClosed"
    >
      <div class="chatsheet">
        <MessagePanel active @open-ref="openChatRef" />
      </div>
    </AppModal>

    <AppModal
      v-if="ledgerOpen && narrow"
      title="最近改动"
      sub="这一趟改过的事，最新的在最上面"
      variant="sheet"
      @close="onLedgerClosed"
    >
      <div class="ledgersheet">
        <OpTicker flat />
      </div>
    </AppModal>

    <AppModal
      v-if="coverOpen"
      :autofocus="false"
      title="行程封面"
      sub="封面属于行程本身，改动会同步给同行人。不选的话用内置的默认封面。"
      @close="coverOpen = false"
    >
      <CoverPicker
        :current="customCover"
        :shown="store.coverPhoto"
        :source="store.coverSource"
        :place-photos="store.placeCovers"
        :city-photos="cityCoverPhotos"
        :city="store.trip?.city ?? ''"
        @pick="onCoverPick"
        @file="onCoverFile"
        @auto="onCoverAuto"
      />
    </AppModal>

    <template v-if="joined">
      <Sprite v-if="settings.prefs.pet_visible" />
      <AssistantPanel v-if="assistantMounted" />
    </template>

    <div
      v-if="cardMenu"
      ref="cardMenuEl"
      class="cardmenu card"
      :style="{ left: `${cardMenuPos.left}px`, top: `${cardMenuPos.top}px` }"
    >
      <button class="cardmenu__item" type="button" @click="renamePlace(cardMenu.place)">
        <Pencil class="ic" :size="13" /> 重命名
      </button>
      <button
        class="cardmenu__item"
        type="button"
        @click="store.askAboutPlace(cardMenu.place.id); closeCardMenu()"
      >
        <MessageSquare class="ic" :size="13" /> 说一句
      </button>
      <button
        v-if="cardMenu.place.address"
        class="cardmenu__item"
        type="button"
        @click="copyAddress(cardMenu.place)"
      >
        复制地址
      </button>
      <a
        class="cardmenu__item"
        target="_blank"
        rel="noopener noreferrer"
        :href="`https://uri.amap.com/marker?position=${cardMenu.place.lng},${cardMenu.place.lat}&name=${encodeURIComponent(cardMenu.place.name)}`"
        @click="closeCardMenu"
      >
        <ExternalLink class="ic" :size="13" /> 在高德中查看
      </a>
      <button
        class="cardmenu__item"
        type="button"
        @click="store.setPlaceLocked(cardMenu.place.id, !cardMenu.place.locked); closeCardMenu()"
      >
        <LockOpen v-if="cardMenu.place.locked" class="ic" :size="13" />
        <Lock v-else class="ic" :size="13" />
        {{ cardMenu.place.locked ? '恢复参与优化' : '不参与优化' }}
      </button>
      <button
        v-if="menuDay && menuDay.id && menuDay.start_place_id !== cardMenu.place.id"
        class="cardmenu__item"
        type="button"
        @click="store.setStartPlace(menuDay.id, cardMenu.place.id); closeCardMenu()"
      >
        <Flag class="ic" :size="13" /> 设为起点
      </button>
      <button
        v-if="menuDay && menuDay.id && menuDay.end_place_id !== cardMenu.place.id"
        class="cardmenu__item"
        type="button"
        @click="store.setEndPlace(menuDay.id, cardMenu.place.id); closeCardMenu()"
      >
        <BedDouble class="ic" :size="13" /> 设为终点
      </button>
      <button
        v-if="cardMenuOrder.index > 0"
        class="cardmenu__item"
        type="button"
        @click="store.nudgePlace(cardMenu.place.day_id, cardMenu.place.id, -1); closeCardMenu()"
      >
        <ArrowUp class="ic" :size="13" /> 上移一位
      </button>
      <button
        v-if="cardMenuOrder.index >= 0 && cardMenuOrder.index < cardMenuOrder.count - 1"
        class="cardmenu__item"
        type="button"
        @click="store.nudgePlace(cardMenu.place.day_id, cardMenu.place.id, 1); closeCardMenu()"
      >
        <ArrowDown class="ic" :size="13" /> 下移一位
      </button>
      <button
        v-for="d in cardMenuOtherDays"
        :key="d.id"
        class="cardmenu__item"
        type="button"
        @click="store.movePlaceToDay(cardMenu.place.id, d.id); closeCardMenu()"
      >
        <ArrowRight class="ic" :size="13" /> 移到第 {{ d.day_index + 1 }} 天{{
          d.title ? ` · ${d.title}` : ''
        }}
      </button>
    </div>

    <div v-if="mapPick" class="mappick card" role="dialog" aria-label="将地图所选位置加入行程">
      <strong>{{ mapPick.loading ? '正在读取这个位置的名称…' : '把这个位置加入行程？' }}</strong>
      <input
        v-model="mapPick.name"
        class="input mappick__name"
        placeholder="地点名称"
        maxlength="120"
        @keydown.enter="onMapPickEnter"
      />
      <p v-if="mapPick.address" class="tiny muted mappick__addr">{{ mapPick.address }}</p>
      <div class="mappick__actions">
        <button
          class="btn btn--primary btn--sm"
          type="button"
          :disabled="!mapPick.name.trim()"
          @click="confirmMapPick"
        >
          <ArrowRight class="ic" :size="13" /> 加入{{ mapPickDayLabel }}
        </button>
        <button
          class="btn btn--sm btn--ghost"
          type="button"
          :disabled="!mapPick.name.trim()"
          @click="stashMapPick"
        >
          加入想去
        </button>
        <button class="btn btn--sm btn--ghost" type="button" @click="cancelMapPick">取消</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.shell__loadfail {
  padding: 24px 16px;
  max-width: 520px;
  margin: 40px auto;
}

.cardmenu {
  position: fixed;
  z-index: var(--z-bar);
  display: flex;
  flex-direction: column;
  min-width: 180px;
  max-width: min(300px, calc(100vw - 16px));
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-pop);
  animation: pop-in var(--dur) var(--ease-out);
}

.cardmenu__item {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 34px;
  padding: 7px 10px;
  font-size: calc(13px * var(--fs-scale));
  color: var(--text);
  text-align: left;
  text-decoration: none;
  background: none;
  border: 0;
  border-radius: 8px;
}
.cardmenu__item:hover {
  background: var(--surface-2);
}

.mappick {
  position: fixed;
  z-index: var(--z-overlay);
  left: 50%;
  bottom: 84px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(340px, calc(100vw - 32px));
  padding: 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-pop);
  transform: translateX(-50%);
  animation: mappick-in var(--dur-slow) var(--ease-out);
}

.mappick__addr {
  margin: 0;
}

.mappick__actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

@keyframes mappick-in {
  from {
    opacity: 0;
    transform: translateX(-50%) translateY(10px) scale(0.97);
  }
}

/* Airbnb 优雅底部指示器 Tabs */
.panebar {
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  padding: 0 12px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

.panebar__btn {
  position: relative;
  display: inline-flex;
  flex: 1 1 auto;
  gap: 6px;
  align-items: center;
  justify-content: center;
  height: 44px;
  padding: 0 8px;
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 500;
  color: var(--text-3);
  background: transparent;
  border: 0;
  white-space: nowrap;
  transition: color var(--dur-fast) var(--ease);
}

.panebar__btn:hover:not(.panebar__btn--on) {
  color: var(--text);
}

.panebar__btn--on {
  color: var(--text);
  font-weight: 600;
}

.panebar__btn--on::after {
  position: absolute;
  right: 10px;
  bottom: 0;
  left: 10px;
  height: 2px;
  content: '';
  background: var(--accent);
  border-radius: 2px 2px 0 0;
}

.panebar__n {
  padding: 1px 6px;
  font-size: calc(11px * var(--fs-scale));
  color: var(--text-3);
  background: var(--surface-2);
  border-radius: var(--radius-pill);
}

.panebar__btn--on .panebar__n {
  color: var(--accent);
  background: var(--accent-soft);
}

.panebar__badge {
  min-width: 18px;
  padding: 1px 5px;
  font-size: 10.5px;
  font-weight: 700;
  color: #ffffff;
  text-align: center;
  background: var(--accent);
  border-radius: var(--radius-pill);
}

@media (max-width: 860px) {
  .panebar {
    display: none;
  }
}

.panel__content {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: var(--pane-pad) var(--pane-pad) 0;
}
.panel__content::after {
  flex: 0 0 auto;
  height: 24px;
  content: '';
}
.panel__content > * {
  flex: 0 0 auto;
}

.panel__content--fill {
  overflow: hidden;
}
.panel__content--fill > .page--chat {
  flex: 1 1 auto;
  min-height: 0;
  padding-bottom: 4px;
}

.chatsheet {
  display: flex;
  height: min(58dvh, 520px);
  padding: 0 14px 14px;
}
.ledgersheet {
  padding: 0 14px 14px;
}

.shell__body {
  overflow: clip;
}
.shell__body.sheet-lift .map-host {
  transform: translateY(calc(var(--place-sheet-h) * -0.5));
}

@media (max-width: 860px) {
  .map-host {
    transition: transform var(--dur-slow) var(--ease);
  }
  .mappick {
    bottom: calc(var(--dock-total-h) + 16px);
  }
}

/* 窄屏地图浮起搜索胶囊 */
.mapbar {
  position: absolute;
  z-index: 10;
  top: 12px;
  right: 12px;
  left: 12px;
  display: flex;
  flex-direction: column;
  transition: transform var(--dur-slow) var(--ease);
}

.mapbar__row {
  display: flex;
  flex: 0 0 auto;
  gap: 8px;
  align-items: center;
  height: 46px;
  padding: 0 10px 0 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-lg);
}

.mapbar__row:focus-within {
  border-color: var(--text);
}

.mapbar__search {
  flex: 1 1 auto;
  min-width: 0;
}

.mapbar__div {
  width: 1px;
  height: 20px;
  background: var(--border);
}

.mapbar__reco {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  padding: 5px 10px;
  font-weight: 500;
  color: var(--text-2);
  background: none;
  border: 0;
  border-radius: var(--radius-pill);
  white-space: nowrap;
}
.mapbar__reco:hover {
  color: var(--accent);
  background: var(--accent-soft);
}

.mapbar__caret {
  color: var(--text-3);
  transition: transform var(--dur) var(--ease-inout);
}
.mapbar__caret--on {
  transform: rotate(180deg);
}

.mapbar :deep(.reco) {
  margin-top: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-lg);
}

.shell__body.sheet-lift .mapbar {
  transform: translateY(calc(var(--place-sheet-h) * 0.5));
}

/* Airbnb 浮起搜索胶囊 */
.addbar {
  background: var(--surface);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md);
  transition:
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease);
}

.addbar:focus-within,
.addbar--flash {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow-md);
}

.addbar__row {
  display: flex;
  gap: 6px;
  align-items: center;
  min-height: 46px;
  padding: 0 10px 0 14px;
}

.addbar__search {
  flex: 1 1 auto;
  min-width: 0;
}

.addbar__div {
  width: 1px;
  height: 20px;
  background: var(--border);
}

.addbar__reco {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 5px;
  align-items: center;
  padding: 6px 10px;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-2);
  background: none;
  border: 0;
  border-radius: var(--radius-pill);
  white-space: nowrap;
  transition:
    color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease);
}

.addbar__reco:hover {
  color: var(--accent);
  background: var(--accent-soft);
}

.addbar__caret {
  color: var(--text-3);
  transition: transform var(--dur) var(--ease-inout);
}
.addbar__caret--on {
  transform: rotate(180deg);
}

.daylist {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.addday {
  display: flex;
  gap: 6px;
  align-items: center;
  justify-content: center;
  min-height: 42px;
  padding: 8px;
  font-weight: 600;
  color: var(--text-2);
  background: transparent;
  border: 1.5px dashed var(--hairline);
  border-radius: var(--radius);
  transition:
    color var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease);
}
.addday:hover {
  color: var(--accent);
  background: var(--accent-soft);
  border-color: var(--accent);
}

.page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 780px;
  margin: 0 auto;
  padding: 6px 0 24px;
}
.page__lead {
  margin: 0;
}

@media (min-width: 861px) {
  .shell__body.doc-open .panel {
    flex: 1 1 auto;
    border-right: 0;
    background: var(--bg);
  }
  .shell__body.doc-open .map-host {
    display: none;
  }
}

.skeletongroup {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
</style>
