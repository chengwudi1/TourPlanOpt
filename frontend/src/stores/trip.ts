import { acceptHMRUpdate, defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'

import type {
  ChecklistItem,
  CoverSource,
  Day,
  DayTimeline,
  Expense,
  Message,
  Participant,
  Place,
  PlaceCreateInput,
  PlaceStatus,
  Presence,
  Snapshot,
  StashItem,
  Trip,
} from '@/types/domain'
import type { OpBroadcastFrame } from '@/types/protocol'
import { Ops } from '@/types/protocol'
import { colorForClient, getClientId, useClientIdentity } from '@/composables/useClientIdentity'
import { apiFetch, postJson } from '@/utils/api'
import { builtinCoverFor } from '@/utils/builtinCovers'
import { formatMoney } from '@/utils/money'
import { safeUuid } from '@/utils/uuid'
import { useAssistantStore } from '@/stores/assistant'
import { useSocketStore } from '@/stores/socket'
import { useFeedbackStore } from '@/stores/feedback'

const EMPTY_PLACES: Place[] = []

type PendingOp =
  | { kind: 'place_add'; tempId: string; restore?: PlaceRestore; cancelled?: boolean }
  /** 一批清单条目共用一条 op：整批的临时行要在回广播时一起清掉。 */
  | {
      kind: 'checklist_add'
      tempIds: string[]
      /** 与 tempIds 同序的文本：回执只带服务端新行，文本是唯一能把两边对上的键。 */
      texts: string[]
      /** 撤销删除时补的那一笔：新行 id 是服务端给的，只能在回执到达后照它补发。 */
      restore?: ChecklistRestore
      /** 等回执期间被删掉的行（一批里可以只删其中一条）。 */
      cancelled?: string[]
    }
  | { kind: 'expense_add'; tempId: string; cancelled?: boolean }
  /** 本地已乐观改动、服务端被拒后既无权威回数组、本地也不自愈的写操作（改名/钉住/重排/跨天挪动）。
   *  applyReject 见它即重取快照，把本地收敛回权威值——统一回滚，比给每种 op 手写 diff 稳。 */
  | { kind: 'mutate' }
  /** 删除是本地先移除再发 op，回广播时那一行已经查不到了：名字只能暂存在这里。 */
  | { kind: 'deleted'; name: string }
  /** 被服务端挡回来的那一句要连文字一起回输入框：发出去又凭空消失是最坏的一种失败。 */
  | {
      kind: 'message_add'
      tempId: string
      text: string
      ref_place_id: string
      ref_day_id: string
      /** 等回执期间自己又把这句撤了：回声到达时不能再把它插回屏幕。 */
      cancelled?: boolean
    }
  /** 撤回被拒（那句其实还在）时，靠这一份原样放回去。 */
  | { kind: 'message_delete'; row: Message }

/**
 * 撤销删除时要在 place_add 落地之后补发的第二笔。
 *
 * 为什么不能一次做完：新行的 id 是服务端给的，`place_update` / `place_lock` 都只认真 id，
 * 拿临时 id 去发只会收到一个 `place_not_found`。所以先记下要恢复什么，回执到了再发。
 */
export interface PlaceRestore {
  /** 只有原值与「新行的默认值」不同才带上；undefined 表示不动。 */
  patch: { start_min?: number; status?: PlaceStatus }
  /** 钉了位置但没钉时刻：只能靠 place_lock 恢复。 */
  lock: boolean
  /** 这一天原本从这个地点出发 / 收在这个地点：撤销后要把锚改指到新 id。 */
  startAnchor: boolean
  endAnchor: boolean
}

/** 删除地点前拍下的快照：够把这一行原样放回原位，带 tripId 防跨行程误还原。 */
export interface DeletedPlace {
  tripId: string
  row: Place
  wasTemp: boolean
}

export interface ChecklistRestore {
  tempId: string
  text: string
  done: boolean
  insertAt: number
}

/** 删除清单项前拍下的快照。 */
export interface DeletedChecklist {
  tripId: string
  row: ChecklistItem
  wasTemp: boolean
  insertAt: number
}

/** 删除一笔开销前拍下的快照。 */
export interface DeletedExpense {
  tripId: string
  row: Expense
  wasTemp: boolean
}

/** 撤回一句留言前拍下的快照。 */
export interface DeletedMessage {
  tripId: string
  row: Message
  wasTemp: boolean
}

/**
 * 撤销一次开销删除。
 *
 * 只带付款人：一笔账的付款人是「谁付的钱」，不能让「谁手快点了撤销」把它改成自己——
 * 那等于把账改错，比删掉更糟。
 */
export interface ExpenseRestore {
  paidBy: string
  paidByName: string
}

/** 删除回执里「撤销」能按多久。够读完一句话再抬手点一下，长过这个就该让屏幕安静下来。 */
const UNDO_MS = 5000

/** 一句留言的字数上限，与后端 `MESSAGE_TEXT_MAX` 同一个数。 */
export const MESSAGE_TEXT_MAX = 300

export interface OptimizeSummary {
  before_min: number
  after_min: number
  saved_min: number
}

export interface OptimizeResult {
  day_id: string
  place_ids: string[]
  prev_place_ids: string[]
  summary: OptimizeSummary
  /** 排程后的权威行（含 start_min/arrive_min/travel_min_before）。 */
  places: Place[]
  end_min: number
  warnings: string[]
  exact: boolean
}

/** op 流台账的一行。seq 原样带给界面看：「序号在涨」本身就是两端还在同步的证据。 */
export interface OpEvent {
  seq: number
  op: string
  /** 发起者的 client_id；服务端自己生成的那类（优化排程）为空。 */
  origin: string
  ts: number
  /** 「动词 + 对象」的一句话摘要，在行被覆盖或删除之前取好。 */
  text: string
}

/**
 * Trip state. The WebSocket pushes authoritative results into `applySnapshot` and
 * `applyRemoteOp`; every local mutation here has an optimistic path plus op_id echo
 * filtering. `applySnapshot` is the single authoritative-state entry point, so resync
 * and initial load share one code path.
 *
 * The three protocol rules encoded below:
 * 1. `rev` is a convergence stamp, not a CAS -- a remote row is applied iff its rev is
 *    strictly greater than the local one (or the id is unknown). Equal revs are already
 *    represented locally (by our own optimistic write).
 * 2. Reorder carries the full ordered id array, never index deltas.
 * 3. Ops broadcast results to everyone including the originator; `pendingOps` is how we
 *     tell "my echo" (confirm, do not re-apply) from "someone else's op".
 */
export const useTripStore = defineStore('trip', () => {
  const trip = ref<Trip | null>(null)
  const days = ref<Day[]>([])
  const places = ref<Place[]>([])
  const participants = ref<Participant[]>([])
  const presence = ref<Presence[]>([])
  const stash = ref<StashItem[]>([])
  const checklist = ref<ChecklistItem[]>([])
  const expenses = ref<Expense[]>([])
  const messages = ref<Message[]>([])
  const currentDayId = ref<string | null>(null)
  const selectedPlaceId = ref<string | null>(null)
  const loading = ref(false)
  const loadError = ref<{ message: string; hint: string } | null>(null)
  /** 最近一次写入失败的唯一真相；呈现交给 ToastHost。level 区分「你的数据没存进去」与
   * 「并发对手赢了、本地已收敛到权威值」——后者不是失败，不该用同一套告警色喊人。 */
  const opError = ref<{ message: string; hint: string; level: 'danger' | 'info' } | null>(null)
  const optimizing = ref(false)
  const optimizeResult = ref<OptimizeResult | null>(null)

  /** day_id -> 天级排程摘要（end_min/travel_min/warnings/exact），shallowRef 避免深层代理开销。 */
  const timelines = shallowRef<Record<string, DayTimeline>>({})

  /** op_id -> 乐观写台账。 */
  const pendingOps = new Map<string, PendingOp>()

  // -- 归一化 O(1) 索引：消除列表渲染与在场计算里的 O(N*M) 线性扫描 ----------------------
  const dayById = computed(() => {
    const map = new Map<string, Day>()
    for (const d of days.value) map.set(d.id, d)
    return map
  })

  const placeById = computed(() => {
    const map = new Map<string, Place>()
    for (const p of places.value) map.set(p.id, p)
    return map
  })

  const placesByDay = computed(() => {
    const map = new Map<string, Place[]>()
    for (const p of places.value) {
      let list = map.get(p.day_id)
      if (!list) {
        list = []
        map.set(p.day_id, list)
      }
      list.push(p)
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sort_index - b.sort_index)
    }
    return map
  })

  const participantById = computed(() => {
    const map = new Map<string, Participant>()
    for (const p of participants.value) map.set(p.client_id, p)
    return map
  })

  const participantByName = computed(() => {
    const map = new Map<string, Participant>()
    for (const p of participants.value) map.set(p.name, p)
    return map
  })

  const currentDay = computed(() =>
    currentDayId.value ? (dayById.value.get(currentDayId.value) ?? null) : null,
  )

  /** 当前天已安排的地点（复用归一化索引，零重复过滤与排序）。 */
  const currentPlaces = computed(() =>
    currentDayId.value ? (placesByDay.value.get(currentDayId.value) ?? EMPTY_PLACES) : EMPTY_PLACES,
  )

  const selectedPlace = computed(() => {
    if (!selectedPlaceId.value) return null
    const hit = placeById.value.get(selectedPlaceId.value)
    return hit && hit.day_id === currentDayId.value ? hit : null
  })

  /** 当天的排程结果（结束时刻、全程交通、警告）。只在收到过 timeline 帧后有值。 */
  const currentTimeline = computed(
    () => (currentDayId.value ? timelines.value[currentDayId.value] ?? null : null),
  )

  /** 排程提醒（「23:30 才结束」「固定时间早于预计到达」）。不点优化也看得到。 */
  const currentWarnings = computed(() => currentTimeline.value?.warnings ?? [])

  // -- M22 派生：出行清单与账本 ---------------------------------------------------------

  const checklistSorted = computed(() =>
    checklist.value
      .slice()
      .sort((a, b) => a.sort_index - b.sort_index),
  )
  const checklistDoneCount = computed(() => checklist.value.filter((i) => i.done).length)

  /** 服务端按 created_at 正序给出，面板要「最新在上」。
   * 这里只做反转，不按时间重排：乐观临时行的时间串与服务端格式不同，排序会把它塞错位置，
   * 而它 push 在末尾、反转后天然是最新一条——回广播来了再换成权威行，位置不变。 */
  const expensesNewestFirst = computed(() => expenses.value.slice().reverse())
  const spentCents = computed(() => expenses.value.reduce((sum, e) => sum + e.amount_cents, 0))

  /**
   * 带图的地点，按「天在前、天内按 `sort_index`」排好，只给封面面板的「行程图片」那一档列。
   *
   * M36 时这份清单还兼着海报头自动档的挑图顺序（与摘要接口那次批量挑图同源），M37 起自动档
   * 换成了内置海报，这里就只是面板里的一个列表——顺序仍然按行程读下来的样子排。
   */
  const placeCovers = computed(() => {
    const dayIndex = new Map(days.value.map((d) => [d.id, d.day_index]))
    return places.value
      .filter((p) => p.photo_url)
      .slice()
      .sort(
        (a, b) =>
          (dayIndex.get(a.day_id) ?? 0) - (dayIndex.get(b.day_id) ?? 0) ||
          a.sort_index - b.sort_index,
      )
      .map((p) => ({ url: p.photo_url, name: p.name }))
  })

  /**
   * 海报头那两档：自己那张 > 内置默认那张。
   *
   * M36 曾经在中间插过城市图与行程首图两级自动档，实测下来不可用：高德的候选图是别人上传的
   * 评论配图，苏州那一趟的海报头因此显示了一张酒店客房。内置海报是打包进前端的静态资产，
   * 按 `trip_id` 稳定散列挑一张——同趟永远同一张，协同两端不需要协商也不会漂。
   */
  const coverPhoto = computed(
    () =>
      trip.value?.cover_url ||
      builtinCoverFor(trip.value?.id ?? '', trip.value?.city ?? '', trip.value?.title ?? ''),
  )
  /** 出的是哪一档。票券与封面面板都要据此决定给「换封面」还是「恢复默认封面」，
   *  而 CSS 类名不算一个能读到的事实。 */
  const coverSource = computed<CoverSource>(() => (trip.value?.cover_url ? 'custom' : 'builtin'))

  function selectPlace(placeId: string | null) {
    selectedPlaceId.value = placeId
    if (trip.value) {
      useSocketStore().sendPresence(currentDayId.value, placeId)
    }
  }

  function applySnapshot(snap: Snapshot) {
    const sameTrip = trip.value?.id === snap.trip.id
    // 进页时 HTTP GET 与 WS welcome 常几乎同时返回同一 seq 的完全一致快照：
    // 若无本地乐观写且版本完全一致，只同步 presence/participants，避免二次引爆整页 VDOM 重绘。
    if (
      sameTrip &&
      trip.value?.seq === snap.trip.seq &&
      pendingOps.size === 0 &&
      days.value.length === snap.days.length &&
      places.value.length === snap.places.length
    ) {
      participants.value = snap.participants
      presence.value = snap.presence ?? []
      return
    }
    trip.value = snap.trip
    days.value = snap.days
    places.value = snap.places
    participants.value = snap.participants
    presence.value = snap.presence ?? []
    stash.value = snap.stash ?? []
    checklist.value = snap.checklist ?? []
    expenses.value = snap.expenses ?? []
    messages.value = snap.messages ?? []
    if (snap.trip.id !== chatCursorTrip) {
      chatCursorTrip = snap.trip.id
      readPos.value = readPosOf(snap.trip.id)
    }
    opLog.value = []
    opSeenSeq.value = 0
    const alive = new Set(snap.days.map((d) => d.id))
    timelines.value = Object.fromEntries(
      Object.entries(timelines.value).filter(([dayId]) => alive.has(dayId)),
    )
    if (!currentDayId.value || !alive.has(currentDayId.value)) {
      currentDayId.value = snap.days[0]?.id ?? null
    }
    if (selectedPlaceId.value && !snap.places.some((p) => p.id === selectedPlaceId.value)) {
      selectedPlaceId.value = null
    }
  }

  let loadSeq = 0

  async function load(tripId: string) {
    const seq = ++loadSeq
    // 切换不同行程时立刻清理上一份行程的残留上下文，防止旧助手建议/撤销条串入新行程
    if (trip.value && trip.value.id !== tripId) {
      useAssistantStore().reset()
      useFeedbackStore().clearUndo()
      optimizeResult.value = null
      opError.value = null
      chatBounced.value = null
      chatSummary = null
      pendingOps.clear()
    }
    loading.value = true
    loadError.value = null
    try {
      const snap = await apiFetch<Snapshot>(`/api/trips/${encodeURIComponent(tripId)}`)
      if (seq !== loadSeq) return
      applySnapshot(snap)
      void registerSelf()
    } catch (err) {
      if (seq === loadSeq) loadError.value = describe(err)
      throw err
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  }

  async function registerSelf() {
    const originTripId = trip.value?.id
    if (!originTripId) return
    const identity = useClientIdentity()
    try {
      const me = await apiFetch<Participant>(
        `/api/trips/${originTripId}/participants`,
        postJson({
          client_id: identity.client_id,
          name: identity.name,
          color: colorForClient(identity.client_id),
        }),
      )
      if (trip.value?.id !== originTripId) return
      upsertParticipant(me)
    } catch {
      // Presence stays empty until the WebSocket takes over; not worth a banner.
    }
  }

  function upsertParticipant(participant: Participant) {
    const index = participants.value.findIndex((p) => p.client_id === participant.client_id)
    if (index === -1) participants.value.push(participant)
    else participants.value[index] = participant
  }

  // -- outbound mutations (optimistic) -------------------------------------------------

  /** Add a place. Optimistically inserts a temp row; the echo (or another client's
   * place_added) replaces it with the server's authoritative row.
   * `forDayId` overrides the target day -- the assistant says which day it parsed. */
  function addPlace(
    input: PlaceCreateInput,
    forDayId?: string | null,
    restore?: PlaceRestore,
  ): Place | null {
    const dayId = forDayId || currentDayId.value
    if (!dayId || !trip.value) return null

    const tempId = `tmp-${safeUuid()}`
    const maxIndex = places.value.reduce(
      (max, p) => (p.day_id === dayId ? Math.max(max, p.sort_index) : max),
      -1,
    )
    // 撤销删除会指定 position：乐观行照着它落位，否则本地先插到末尾、回执到了再跳回去。
    const sortIndex = input.position ?? maxIndex + 1
    // 恢复时刻的那一笔要等真 id 才发得出去，但卡片不能先演一遍「没钉住」再钉上。
    const pin = restore?.patch.start_min
    const optimistic: Place = {
      id: tempId,
      day_id: dayId,
      trip_id: trip.value.id,
      sort_index: sortIndex,
      name: input.name,
      amap_poi_id: input.amap_poi_id ?? '',
      address: input.address ?? '',
      photo_url: input.photo_url ?? '',
      lng: input.lng,
      lat: input.lat,
      duration_min: input.duration_min ?? 60,
      user_start_min: pin ?? null,
      start_min: pin ?? null,
      arrive_min: null,
      travel_min_before: null,
      locked: pin !== undefined ? true : (restore?.lock ?? false),
      status: restore?.patch.status ?? 'pending',
      note: input.note ?? '',
      added_by: input.added_by || useClientIdentity().name,
      rev: 1,
      created_at: '',
      updated_at: '',
    }
    if (input.position !== null && input.position !== undefined) {
      // 服务端会把这一位之后的行整体后移一位，本地跟着做，免得两行抢同一个 sort_index。
      for (const p of places.value) {
        if (p.day_id === dayId && p.sort_index >= sortIndex) p.sort_index += 1
      }
    }
    places.value.push(optimistic)

    const opId = useSocketStore().sendOp(Ops.PLACE_ADD, { day_id: dayId, ...input })
    pendingOps.set(opId, { kind: 'place_add', tempId, ...(restore ? { restore } : {}) })
    return optimistic
  }

  /** Field-level edit: apply locally now, let the server echo confirm. LWW means the
   * last patch wins per field; different fields on the same card never clobber. */
  function updatePlace(placeId: string, patch: Partial<Place>) {
    const place = placeById.value.get(placeId)
    if (!place) return
    const allowed: (keyof Place)[] = ['name', 'address', 'duration_min', 'start_min', 'note', 'status']
    for (const [key, value] of Object.entries(patch)) {
      if (allowed.includes(key as keyof Place)) {
        ;(place as unknown as Record<string, unknown>)[key] = value
      }
    }
    if ('start_min' in patch) {
      const pinned = patch.start_min ?? null
      place.user_start_min = pinned
      place.locked = pinned !== null
    }
    // 尚未落地的临时行不向服务端发不存在的 tmp-* id（避免误报 place_not_found）
    if (placeId.startsWith('tmp-')) return
    const opId = useSocketStore().sendOp(Ops.PLACE_UPDATE, { place_id: placeId, patch })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  /** Pin a place: locked rows are anchors the optimizer routes around. */
  function setPlaceLocked(placeId: string, locked: boolean) {
    const place = placeById.value.get(placeId)
    if (!place) return
    place.locked = locked
    if (!locked) place.user_start_min = null
    if (placeId.startsWith('tmp-')) return
    const opId = useSocketStore().sendOp(Ops.PLACE_LOCK, { place_id: placeId, locked })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  /**
   * 撤销删除的第二笔：新行的 id 是服务端给的，拿到之后才能把时刻、状态、钉住与锚补回去。
   * 带时刻的那一笔会连带镜像出 locked（设置即锁定），所以只在「钉位置不钉时间」时另发 place_lock。
   */
  function applyPlaceRestore(place: Place, restore: PlaceRestore) {
    if (Object.keys(restore.patch).length) updatePlace(place.id, restore.patch)
    if (restore.lock) setPlaceLocked(place.id, true)
    // 撤销是「重新加一行」，id 换了：原来指着旧 id 的起点/终点锚得跟着改指。
    if (restore.startAnchor) setStartPlace(place.day_id, place.id)
    if (restore.endAnchor) setEndPlace(place.day_id, place.id)
  }

  /**
   * 删除一个地点，并回一份够把它原样放回去的快照。
   *
   * 临时 id 的行不能发 `place_delete`：服务端还不认它，只会回一个 `place_not_found`，
   * 而那一笔还在路上的 `place_add` 落地时又把行送回来——「删了又自己长回来」。
   * 所以给它立个墓碑，等回执到了反过来补一发删除（见 applyRemoteOp）。
   */
  function deletePlace(placeId: string): DeletedPlace | null {
    const place = places.value.find((p) => p.id === placeId)
    if (!place) return null
    const row: Place = { ...place }
    places.value = places.value.filter((p) => p.id !== placeId)
    if (selectedPlaceId.value === placeId) selectedPlaceId.value = null
    const wasTemp = placeId.startsWith('tmp-')
    if (wasTemp) {
      cancelPendingAdd(placeId)
    } else {
      const opId = useSocketStore().sendOp(Ops.PLACE_DELETE, { place_id: placeId })
      pendingOps.set(opId, { kind: 'deleted', name: row.name })
    }
    return { tripId: trip.value?.id ?? '', row, wasTemp }
  }

  /** 给还在等回执的那笔新增立墓碑；找不到（早落地了）就不立。 */
  function cancelPendingAdd(tempId: string): boolean {
    for (const pending of pendingOps.values()) {
      if (pending.kind === 'place_add' && pending.tempId === tempId) {
        pending.cancelled = true
        return true
      }
      if (pending.kind === 'expense_add' && pending.tempId === tempId) {
        pending.cancelled = true
        return true
      }
      // 一批清单共用一条 op：删掉其中一条不能把整批撤掉，墓碑记的是临时 id。
      if (pending.kind === 'checklist_add' && pending.tempIds.includes(tempId)) {
        pending.cancelled = [...(pending.cancelled ?? []), tempId]
        return true
      }
    }
    return false
  }

  /** 撤销「还没落地就删掉」的那一行：把墓碑撤了，落地时照常收下这一行。 */
  function erasePendingAddTombstone(tempId: string): boolean {
    for (const pending of pendingOps.values()) {
      if (pending.kind === 'place_add' && pending.tempId === tempId) {
        if (!pending.cancelled) return false
        pending.cancelled = false
        return true
      }
      if (pending.kind === 'expense_add' && pending.tempId === tempId) {
        if (!pending.cancelled) return false
        pending.cancelled = false
        return true
      }
      if (pending.kind === 'checklist_add' && pending.tempIds.includes(tempId)) {
        const cancelled = pending.cancelled
        const at = cancelled ? cancelled.indexOf(tempId) : -1
        if (!cancelled || at < 0) return false
        cancelled.splice(at, 1)
        return true
      }
    }
    return false
  }

  /** 从原行算出「落地后要补的第二笔」；没什么要补的就返回 undefined，免得回执处空转。 */
  function restoreOf(row: Place): PlaceRestore | undefined {
    const patch: PlaceRestore['patch'] = {}
    // 新行的默认值是 status='pending'、时刻交给排程重算，只有原值不同才值得再发一笔。
    if (row.status !== 'pending') patch.status = row.status
    // 「设置即锁定」：带 user_start_min 的补丁会把时刻与钉住一起写回。
    if (row.user_start_min !== null) patch.start_min = row.user_start_min
    const lock = row.locked && row.user_start_min === null
    const day = days.value.find((d) => d.id === row.day_id)
    const startAnchor = day?.start_place_id === row.id || false
    const endAnchor = day?.end_place_id === row.id || false
    if (!Object.keys(patch).length && !lock && !startAnchor && !endAnchor) return undefined
    return { patch, lock, startAnchor, endAnchor }
  }

  /**
   * 撤销一次删除。
   *
   * 两条路：那一行如果到现在都还没落地（墓碑还在），把乐观行原样放回去就是完整的撤销；
   * 否则重新加一遍——内容、所在天、在原天里的位次都按快照复原，时刻与状态等第二笔补发。
   */
  function restorePlace(snap: DeletedPlace) {
    if (snap.tripId && trip.value?.id !== snap.tripId) return
    const row = snap.row
    if (snap.wasTemp && erasePendingAddTombstone(row.id)) {
      places.value = [...places.value, row]
      return
    }
    const day = dayById.value.get(row.day_id)
    if (!day) {
      // 撤销窗口里那一天被删了：与其插一个服务端不认的行，不如说清楚为什么放不回去。
      useFeedbackStore().show({
        kind: 'danger',
        message: `无法放回「${row.name}」`,
        hint: '那一天已经被删除',
      })
      return
    }
    addPlace(
      {
        name: row.name,
        lng: row.lng,
        lat: row.lat,
        address: row.address,
        amap_poi_id: row.amap_poi_id,
        photo_url: row.photo_url,
        duration_min: row.duration_min,
        note: row.note,
        added_by: row.added_by,
        position: row.sort_index,
      },
      row.day_id,
      restoreOf(row),
    )
  }

  /** 删除地点的界面入口：删完给一条带「撤销」的回执（S2）。 */
  function deletePlaceWithUndo(placeId: string) {
    const snap = deletePlace(placeId)
    if (!snap) return
    useFeedbackStore().show({
      message: `已删除「${snap.row.name}」`,
      durationMs: UNDO_MS,
      action: { label: '撤销', run: () => restorePlace(snap) },
    })
  }

  /** Drag result: send the FULL ordered id array (never a delta) and apply optimistically. */
  function reorderDay(dayId: string, orderedIds: string[]) {
    // 含未落地的乐观行：服务端不认这些 tmp id，发出会被 place_not_found 拒、还误报「地点已被删除」。
    // 跳过这次整序，那一笔新增落地广播时会用权威 place_ids 重建本天顺序。
    if (orderedIds.some((id) => id.startsWith('tmp-'))) return
    applyOrder(dayId, orderedIds)
    const opId = useSocketStore().sendOp(Ops.DAY_REORDER, { day_id: dayId, place_ids: orderedIds })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  /**
   * 上移 / 下移一位。拖动是手上的事，键盘和误触得有第二条路；两条路走的是同一个
   * `DAY_REORDER`（这里给的仍是整天完整的序列，不是位移量），所以收敛行为一致。
   */
  function nudgePlace(dayId: string, placeId: string, delta: number) {
    const ordered = places.value
      .filter((p) => p.day_id === dayId)
      .slice()
      .sort((a, b) => a.sort_index - b.sort_index)
      .map((p) => p.id)
    const from = ordered.indexOf(placeId)
    const to = from + delta
    if (from < 0 || to < 0 || to >= ordered.length) return
    ordered.splice(to, 0, ordered.splice(from, 1)[0])
    reorderDay(dayId, ordered)
  }

  function updateTripFields(patch: Partial<Trip>) {
    if (trip.value) Object.assign(trip.value, patch)
    const opId = useSocketStore().sendOp(Ops.TRIP_UPDATE, { patch })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  async function uploadCover(file: Blob): Promise<string> {
    const tripId = trip.value?.id
    if (!tripId) return ''
    const body = new FormData()
    body.append('file', file)
    const saved = await apiFetch<Trip>(`/api/trips/${tripId}/cover`, { method: 'POST', body })
    if (trip.value?.id === tripId) trip.value.cover_url = saved.cover_url
    return saved.cover_url
  }

  function addDay(title = '', date?: string | null) {
    useSocketStore().sendOp(Ops.DAY_ADD, { title, date: date ?? null })
  }

  function deleteDay(dayId: string) {
    useSocketStore().sendOp(Ops.DAY_DELETE, { day_id: dayId })
  }

  /** 设为起点：拦截未落地 tmp-* 避免写入脏锚点。 */
  function setStartPlace(dayId: string, placeId: string | null) {
    if (placeId?.startsWith('tmp-')) return
    useSocketStore().sendOp(Ops.DAY_UPDATE, {
      day_id: dayId,
      patch: { start_place_id: placeId || null },
    })
  }

  /** 设为终点：拦截未落地 tmp-* 避免写入脏锚点。 */
  function setEndPlace(dayId: string, placeId: string | null) {
    if (placeId?.startsWith('tmp-')) return
    useSocketStore().sendOp(Ops.DAY_UPDATE, {
      day_id: dayId,
      patch: { end_place_id: placeId || null },
    })
  }

  /** Rename a day (or set its date/mode later -- full patch goes through the op). */
  function updateDay(dayId: string, patch: Partial<Day>) {
    useSocketStore().sendOp(Ops.DAY_UPDATE, { day_id: dayId, patch })
  }

  // -- stash（想去清单）------------------------------------------------------------------

  interface StashAddInput {
    name: string
    lng: number
    lat: number
    address?: string
    amap_poi_id?: string
    photo_url?: string
  }

  /** 收进想去清单。条目 id 由服务端生成，靠 stash_added 回广播落地。 */
  function stashAdd(input: StashAddInput) {
    useSocketStore().sendOp(Ops.STASH_ADD, {
      ...input,
      photo_url: input.photo_url ?? '',
      added_by: useClientIdentity().name,
    })
  }

  function stashRemove(id: string) {
    stash.value = stash.value.filter((s) => s.id !== id)
    const opId = useSocketStore().sendOp(Ops.STASH_REMOVE, { id })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  /** 把清单里的一条安排进当前天：加为地点 + 移出清单，两个 op 各自回广播。 */
  function promoteFromStash(item: StashItem) {
    addPlace({
      name: item.name,
      lng: item.lng,
      lat: item.lat,
      address: item.address,
      amap_poi_id: item.amap_poi_id,
      photo_url: item.photo_url,
    })
    stashRemove(item.id)
  }

  /**
   * 跨天移动。`beforePlaceId` 给的是「插到目标天哪一个地点前面」，不给或认不出就是末尾。
   *
   * 协议里没有「移到某天第几位」这一发 op，所以这里是两条既有 op 的组合：先 `place_move`
   * （服务端把它落到目标天末尾，并回广播两天的权威顺序），再补一条 `day_reorder` 挪到指定位。
   * 顺序不能反：reorder 的置换校验按当前库内容判，先重排再挪天必然被判 order_stale。
   * 别人在这一瞬并发改了目标天时，第二条会拿到 order_stale —— 那是按权威顺序收敛，不是丢数据。
   */
  function movePlaceToDay(placeId: string, toDayId: string, beforePlaceId?: string | null) {
    const place = places.value.find((p) => p.id === placeId)
    if (!place || place.day_id === toDayId) return
    // 未落地的乐观行（自身或目标参照位）服务端都不认其 tmp id：发出只会 place_not_found 误报。
    if (placeId.startsWith('tmp-') || beforePlaceId?.startsWith('tmp-')) return
    removeLocalRow(placeId)
    const ordered = places.value.filter((p) => p.day_id === toDayId).map((p) => p.id)
    const at = beforePlaceId ? ordered.indexOf(beforePlaceId) : -1
    if (at >= 0) ordered.splice(at, 0, placeId)
    else ordered.push(placeId)
    places.value.push({ ...place, day_id: toDayId, sort_index: 0 })
    applyOrder(toDayId, ordered)
    const socket = useSocketStore()
    const moveOpId = socket.sendOp(Ops.PLACE_MOVE, { place_id: placeId, day_id: toDayId })
    pendingOps.set(moveOpId, { kind: 'mutate' })
    if (at >= 0) {
      const reorderOpId = socket.sendOp(Ops.DAY_REORDER, { day_id: toDayId, place_ids: ordered })
      pendingOps.set(reorderOpId, { kind: 'mutate' })
    }
  }

  // -- checklist（出行清单）--------------------------------------------------------------

  /**
   * 一次加一条或一批。整批走一条 op：一条一条发会把 seq 打成一串，别人端上看着像
   * 有人连点了十几次「添加」。去重由服务端负责，被它丢掉的临时行在回广播时一起清掉。
   *
   * `restoreFor` 只服务撤销：单条补回时把原来的勾选与位次记在回执里，落地后补发。
   */
  function checklistAdd(texts: string[], restoreFor?: Omit<ChecklistRestore, 'tempId'>) {
    if (!trip.value) return
    const tripId = trip.value.id
    const seen = new Set(checklist.value.map((i) => i.text))
    const clean: string[] = []
    for (const raw of texts) {
      const t = raw.trim().slice(0, 120)
      if (!t || seen.has(t)) continue
      seen.add(t)
      clean.push(t)
    }
    if (!clean.length) return
    const me = useClientIdentity()
    const maxIndex = checklist.value.reduce((max, i) => Math.max(max, i.sort_index), -1)
    const now = new Date().toISOString()
    const tempIds: string[] = []
    let restore: ChecklistRestore | undefined
    for (const [offset, text] of clean.entries()) {
      const tempId = `tmp-${safeUuid()}`
      tempIds.push(tempId)
      if (restoreFor && clean.length === 1) restore = { ...restoreFor, tempId }
      checklist.value.push({
        id: tempId,
        trip_id: tripId,
        sort_index: maxIndex + 1 + offset,
        text,
        done: false,
        added_by: me.name,
        rev: 1,
        created_at: now,
        updated_at: now,
      })
    }
    const opId = useSocketStore().sendOp(Ops.CHECKLIST_ADD, { texts: clean, added_by: me.name })
    pendingOps.set(opId, { kind: 'checklist_add', tempIds, texts: clean, restore })
  }

  /** 改名 / 打勾共用一条 patch 通道（服务端白名单只认 text 与 done）。 */
  function updateChecklist(id: string, patch: Partial<Pick<ChecklistItem, 'text' | 'done'>>) {
    const item = checklist.value.find((i) => i.id === id)
    if (!item || !Object.keys(patch).length) return
    Object.assign(item, patch)
    if (id.startsWith('tmp-')) return
    const opId = useSocketStore().sendOp(Ops.CHECKLIST_UPDATE, { id, patch })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  function removeChecklist(id: string) {
    const item = checklist.value.find((i) => i.id === id)
    checklist.value = checklist.value.filter((i) => i.id !== id)
    if (id.startsWith('tmp-')) {
      cancelPendingAdd(id)
      return
    }
    const opId = useSocketStore().sendOp(Ops.CHECKLIST_DELETE, { id })
    if (item) pendingOps.set(opId, { kind: 'deleted', name: item.text })
  }

  /**
   * 删一项清单，并回一份够把它原样放回去的快照。
   *
   * 与 deletePlace 同一道坎：临时 id 的行服务端还不认，发 checklist_delete 只会收到
   * rejection，而还在路上的 checklist_add 落地时又把行送回来——所以给它立墓碑。
   */
  function deleteChecklist(id: string): DeletedChecklist | null {
    const item = checklist.value.find((i) => i.id === id)
    if (!item) return null
    const row = { ...item }
    const insertAt = checklistSorted.value.findIndex((i) => i.id === id)
    const wasTemp = id.startsWith('tmp-')
    checklist.value = checklist.value.filter((i) => i.id !== id)
    if (wasTemp) {
      cancelPendingAdd(id)
    } else {
      const opId = useSocketStore().sendOp(Ops.CHECKLIST_DELETE, { id })
      pendingOps.set(opId, { kind: 'deleted', name: row.text })
    }
    return { tripId: trip.value?.id ?? '', row, wasTemp, insertAt }
  }

  function restoreChecklist(snap: DeletedChecklist) {
    if (snap.tripId && trip.value?.id !== snap.tripId) return
    const row = snap.row
    if (snap.wasTemp && erasePendingAddTombstone(row.id)) {
      checklist.value = [...checklist.value, row]
      return
    }
    // 服务端按文本去重：撤销窗口里同伴把同一条又加回来的话，这里再发一次只会多一行噪声。
    if (checklist.value.some((i) => i.text === row.text)) return
    checklistAdd([row.text], { text: row.text, done: row.done, insertAt: snap.insertAt })
  }

  /**
   * 撤销清单删除的第二笔：新行有了服务端 id 之后才能补。
   *
   * 位次只能用整条有序数组说话（与 reorderChecklist 同一套规矩：发送全量，不发送位移）。
   */
  function restoreChecklistLanded(restore: ChecklistRestore, itemIds: string[]) {
    const row = checklist.value.find((i) => i.text === restore.text)
    if (!row) return
    if (restore.done) updateChecklist(row.id, { done: true })
    if (row.sort_index === restore.insertAt) return
    const ordered = itemIds.filter((id) => id !== row.id)
    const at = Math.min(Math.max(restore.insertAt, 0), ordered.length)
    ordered.splice(at, 0, row.id)
    reorderChecklist(ordered)
  }

  /** 清单项删除的界面入口：立即删 + 一条带「撤销」的回执（S2 同一把尺子）。 */
  function deleteChecklistWithUndo(id: string) {
    const snap = deleteChecklist(id)
    if (!snap) return
    useFeedbackStore().show({
      message: `已从清单移除「${snap.row.text}」`,
      durationMs: UNDO_MS,
      action: { label: '撤销', run: () => restoreChecklist(snap) },
    })
  }

  /** 拖动结果：发整条有序 id 数组，与 day_reorder 同一套规矩（不发送增量）。 */
  function reorderChecklist(orderedIds: string[]) {
    if (orderedIds.some((id) => id.startsWith('tmp-'))) return
    applyChecklistOrder(orderedIds)
    const opId = useSocketStore().sendOp(Ops.CHECKLIST_REORDER, { item_ids: orderedIds })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  // -- expenses（费用与 AA）--------------------------------------------------------------

  interface ExpenseAddInput {
    title: string
    amount_cents: number
    category?: string
    /** 分摊名单（client_id）。留空 = 只有付款人自己，服务端同样这么兜。 */
    split_ids?: string[]
  }

  /** `restore` 只服务撤销：付款人是「谁付的钱」，不能跟着点撤销的人走。 */
  function addExpense(input: ExpenseAddInput, restore?: ExpenseRestore) {
    if (!trip.value) return
    const title = input.title.trim().slice(0, 80)
    if (!title || input.amount_cents <= 0) return
    const me = useClientIdentity()
    const payer = restore?.paidBy ?? me.client_id
    const payerName = restore?.paidByName ?? me.name
    const splits = input.split_ids?.length ? input.split_ids : [payer]
    const now = new Date().toISOString()
    const tempId = `tmp-${safeUuid()}`
    expenses.value.push({
      id: tempId,
      trip_id: trip.value.id,
      title,
      amount_cents: input.amount_cents,
      category: input.category ?? 'other',
      paid_by: payer,
      paid_by_name: payerName,
      split_ids: splits,
      created_at: now,
      updated_at: now,
      rev: 1,
    })
    const opId = useSocketStore().sendOp(Ops.EXPENSE_ADD, {
      title,
      amount_cents: input.amount_cents,
      category: input.category ?? 'other',
      paid_by: payer,
      paid_by_name: payerName,
      split_ids: splits,
    })
    pendingOps.set(opId, { kind: 'expense_add', tempId })
  }

  function updateExpense(
    id: string,
    patch: Partial<Pick<Expense, 'title' | 'amount_cents' | 'category' | 'split_ids'>>,
  ) {
    const expense = expenses.value.find((e) => e.id === id)
    if (!expense || !Object.keys(patch).length) return
    Object.assign(expense, patch)
    if (id.startsWith('tmp-')) return
    const opId = useSocketStore().sendOp(Ops.EXPENSE_UPDATE, { id, patch })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  function removeExpense(id: string) {
    const expense = expenses.value.find((e) => e.id === id)
    expenses.value = expenses.value.filter((e) => e.id !== id)
    if (id.startsWith('tmp-')) {
      cancelPendingAdd(id)
      return
    }
    const opId = useSocketStore().sendOp(Ops.EXPENSE_DELETE, { id })
    if (expense) pendingOps.set(opId, { kind: 'deleted', name: expense.title })
  }

  function deleteExpense(id: string): DeletedExpense | null {
    const expense = expenses.value.find((e) => e.id === id)
    if (!expense) return null
    const row = { ...expense, split_ids: [...expense.split_ids] }
    const wasTemp = id.startsWith('tmp-')
    expenses.value = expenses.value.filter((e) => e.id !== id)
    if (wasTemp) {
      cancelPendingAdd(id)
    } else {
      const opId = useSocketStore().sendOp(Ops.EXPENSE_DELETE, { id })
      pendingOps.set(opId, { kind: 'deleted', name: row.title })
    }
    return { tripId: trip.value?.id ?? '', row, wasTemp }
  }

  function restoreExpense(snap: DeletedExpense) {
    if (snap.tripId && trip.value?.id !== snap.tripId) return
    const row = snap.row
    if (snap.wasTemp && erasePendingAddTombstone(row.id)) {
      expenses.value = [...expenses.value, row]
      return
    }
    addExpense(
      {
        title: row.title,
        amount_cents: row.amount_cents,
        category: row.category,
        split_ids: row.split_ids,
      },
      { paidBy: row.paid_by, paidByName: row.paid_by_name },
    )
  }

  /** 开销删除的界面入口：立即删 + 一条带「撤销」的回执（S2 同一把尺子）。 */
  function deleteExpenseWithUndo(id: string) {
    const snap = deleteExpense(id)
    if (!snap) return
    const { row } = snap
    useFeedbackStore().show({
      message: `已删除「${row.title} ${formatMoney(row.amount_cents)}」`,
      durationMs: UNDO_MS,
      action: { label: '撤销', run: () => restoreExpense(snap) },
    })
  }


  // -- messages（同行聊天）----------------------------------------------------------------

  /**
   * 未读游标：这一屏读到过的那一句。存 localStorage、按行程各存一份，**没有服务端字段**——
   * 未读是纯派生量，落库就成了没人负责改对的第二个真相源，而且每次进聊天页都得发一笔 op，
   * 等于往改动台账里灌「某某读了消息」。
   */
  const readPosKey = (tripId: string) => `tourplanopt.chat-read-${tripId}`

  function readPosOf(tripId: string): number {
    try {
      const raw = Number(localStorage.getItem(readPosKey(tripId)))
      return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
    } catch {
      // 隐私模式下 localStorage 会抛：读不出游标就当没有基线，别让整块聊天渲染崩掉。
      return 0
    }
  }

  /** 比 pos 现算更省事的是别存时间戳：软删的行 pos 不变，徽标才不会因为别人撤了一句而重亮。 */
  const readPos = ref(0)
  /** 聊天那一面此刻在不在屏幕上。宽屏看的是页签，窄屏看的是抽屉，两边共用这一个位。 */
  const chatInView = ref(false)
  /** 游标属于哪一份行程：换行程才重新读盘，同一次会话的 resync 不倒车。 */
  let chatCursorTrip = ''
  /** 徽标/回执上的「查看」按下去要干的事：界面订阅这个计数，store 不碰路由。 */
  const chatOpenWanted = ref(0)
  /** 被服务端挡回来的那一句：文字原样回输入框。 */
  const chatBounced = ref<{ text: string; ref_place_id: string; ref_day_id: string } | null>(
    null,
  )
  /**
   * 地点卡菜单上那句「说一句」。带 seq：只比 placeId 的话，连点同一张卡的第二次会被
   * 界面当成「没变」而吞掉——那一下必须仍然有回声。
   */
  const chatAsk = ref<{ placeId: string; seq: number } | null>(null)
  let chatAskSeq = 0

  /** 汇总型回执只留一条：三条独立 toast 会占满 MAX_TOASTS，把「这一步没有同步出去」挤掉。 */
  let chatSummary: { count: number; names: Set<string> } | null = null
  let chatSummaryToast: number | null = null

  /** 留言按 `pos` 插回原位（撤销删除靠的就是这一条），临时行排在最后。 */
  function insertMessage(message: Message) {
    if (messages.value.some((m) => m.id === message.id)) return
    const at = messages.value.findIndex((m) => m.id.startsWith('tmp-') || m.pos > message.pos)
    if (at === -1) messages.value.push(message)
    else messages.value.splice(at, 0, message)
  }

  /** 署名走 O(1) participantById，昵称改了历史气泡跟着走。 */
  function authorOf(clientId: string): { name: string; color: string } {
    const found = participantById.value.get(clientId)
    return {
      name: found?.name || '同伴',
      color: found?.color || colorForClient(clientId),
    }
  }

  /** 未读只看「别人说的、比游标新的」（动态读取 getClientId 兼容 4409 换 ID）。 */
  const chatUnread = computed(() => {
    const selfId = getClientId()
    return messages.value.filter(
      (m) => m.client_id !== selfId && !m.id.startsWith('tmp-') && m.pos > readPos.value,
    ).length
  })

  function markChatRead() {
    const newest = messages.value.reduce(
      (max, m) => (m.id.startsWith('tmp-') ? max : Math.max(max, m.pos)),
      0,
    )
    const tripId = trip.value?.id
    if (tripId) {
      try {
        localStorage.setItem(readPosKey(tripId), String(Math.max(newest, readPos.value)))
      } catch {
        /* 隐私模式写不进去：下次回到默认游标，别把标记已读弄崩。 */
      }
      chatCursorTrip = tripId
    }
    readPos.value = Math.max(newest, readPos.value)
    chatSummary = null
    if (chatSummaryToast !== null) {
      useFeedbackStore().dismiss(chatSummaryToast)
      chatSummaryToast = null
    }
  }

  /** 宿主（宽屏页签 / 窄屏抽屉）开合时报一句：一开就清徽标，一关就停止清。 */
  function setChatInView(on: boolean) {
    chatInView.value = on
    if (on) markChatRead()
  }

  /**
   * 「说一句」的落点：挂上这一站，同时把聊天面叫出来。
   *
   * 只挂点不开面是不行的——按下菜单里那一行之后屏幕什么都不动，读起来就是这一条坏了。
   */
  function askAboutPlace(placeId: string) {
    chatAsk.value = { placeId, seq: ++chatAskSeq }
    chatOpenWanted.value += 1
  }

  /**
   * 只在「不在看」时吵：视图没开 + 非本人 + 页面在前台。
   *
   * 页面在后台时一条都不弹（`document.hidden` 下浏览器把定时器掐到分钟级，弹出来的东西
   * 一回来就全过期了），攒着，等界面切回前台时由 `flushChatSummary()` 补一条汇总。
   */
  function noteIncoming(message: Message) {
    if (message.client_id === getClientId()) return
    if (chatInView.value) {
      markChatRead()
      return
    }
    const { name } = authorOf(message.client_id)
    chatSummary = chatSummary
      ? { count: chatSummary.count + 1, names: chatSummary.names.add(name) }
      : { count: 1, names: new Set([name]) }
    if (typeof document !== 'undefined' && document.hidden) return
    showChatSummary()
  }

  function showChatSummary() {
    const summary = chatSummary
    if (!summary) return
    const names = [...summary.names].slice(0, 2).join('、')
    const who = summary.names.size > 2 ? `${names} 等` : names
    const feedback = useFeedbackStore()
    if (chatSummaryToast !== null) feedback.dismiss(chatSummaryToast)
    chatSummaryToast = feedback.show({
      kind: 'info',
      message: `${who} 说了 ${summary.count} 句`,
      durationMs: 6000,
      action: { label: '查看', run: () => (chatOpenWanted.value += 1) },
    })
  }

  /** 回到前台补账：界面切回可见时调一次。 */
  function flushChatSummary() {
    if (chatInView.value) {
      markChatRead()
      return
    }
    showChatSummary()
  }

  interface MessageSendInput {
    text: string
    ref_place_id?: string
    ref_day_id?: string
  }

  /**
   * 发一句。乐观上屏，回广播换成权威行（位置不变：临时行就排在末尾）。
   *
   * 返回 false 表示这句根本不该发出去（空白、超长到裁剪后为空）——那种情况下连 op 都不发，
   * 免得同伴的屏幕上弹一条「某某发了个空」。300 字的上限在服务端裁剪，这里同步裁一次，
   * 为的是输入框里的字数和屏幕上看到的字数对上。
   */
  function sendMessage(input: MessageSendInput): boolean {
    if (!trip.value) return false
    const text = String(input.text ?? '').trim().slice(0, MESSAGE_TEXT_MAX)
    if (!text) return false
    // 尚未落地的 tmp-* 地点 id 不允许随留言入库，避免留下断链引用
    const rawRefPlace = input.ref_place_id || ''
    const refPlaceId = rawRefPlace.startsWith('tmp-') ? '' : rawRefPlace
    const refDayId = refPlaceId ? '' : input.ref_day_id || ''
    const now = new Date().toISOString()
    const tempId = `tmp-${safeUuid()}`
    const newest = messages.value.reduce((max, m) => Math.max(max, m.pos), 0)
    messages.value.push({
      id: tempId,
      trip_id: trip.value.id,
      client_id: getClientId(),
      text,
      ref_place_id: refPlaceId,
      ref_day_id: refDayId,
      created_at: now,
      pos: newest + 1,
    })
    const opId = useSocketStore().sendOp(Ops.MESSAGE_ADD, {
      text,
      ref_place_id: refPlaceId,
      ref_day_id: refDayId,
    })
    pendingOps.set(opId, { kind: 'message_add', tempId, text, ref_place_id: refPlaceId, ref_day_id: refDayId })
    return true
  }

  function deleteMessage(id: string): DeletedMessage | null {
    const message = messages.value.find((m) => m.id === id)
    if (!message || message.client_id !== getClientId()) return null
    messages.value = messages.value.filter((m) => m.id !== id)
    const snap: DeletedMessage = {
      tripId: trip.value?.id ?? '',
      row: { ...message },
      wasTemp: id.startsWith('tmp-'),
    }
    if (snap.wasTemp) {
      cancelMessageAdd(id)
      return snap
    }
    const opId = useSocketStore().sendOp(Ops.MESSAGE_DELETE, { id })
    pendingOps.set(opId, { kind: 'message_delete', row: snap.row })
    return snap
  }

  function cancelMessageAdd(tempId: string) {
    for (const pending of pendingOps.values()) {
      if (pending.kind === 'message_add' && pending.tempId === tempId) pending.cancelled = true
    }
  }

  function eraseMessageAddTombstone(tempId: string): boolean {
    for (const pending of pendingOps.values()) {
      if (pending.kind === 'message_add' && pending.tempId === tempId) {
        if (!pending.cancelled) return false
        pending.cancelled = false
        return true
      }
    }
    return false
  }

  function restoreMessage(snap: DeletedMessage) {
    if (snap.tripId && trip.value?.id !== snap.tripId) return
    if (snap.wasTemp) {
      if (eraseMessageAddTombstone(snap.row.id)) {
        insertMessage(snap.row)
      } else {
        // 墓碑已消费（原消息落地后被补删），重新发送确保消息真实入库
        sendMessage({
          text: snap.row.text,
          ref_place_id: snap.row.ref_place_id,
          ref_day_id: snap.row.ref_day_id,
        })
      }
      return
    }
    insertMessage(snap.row)
    const opId = useSocketStore().sendOp(Ops.MESSAGE_RESTORE, { id: snap.row.id })
    pendingOps.set(opId, { kind: 'mutate' })
  }

  /** 留言撤回的界面入口：立即删 + 一条带「撤销」的回执（与地点/清单/费用同一把尺子）。 */
  function deleteMessageWithUndo(id: string) {
    const snap = deleteMessage(id)
    if (!snap) return
    useFeedbackStore().show({
      message: '已撤回那句话',
      durationMs: UNDO_MS,
      action: { label: '撤销', run: () => restoreMessage(snap) },
    })
  }


  // -- optimization --------------------------------------------------------------------

  /** Run the optimizer over one day over HTTP (it can take seconds on a cold cache);
   * the resulting order/schedule also arrives as a route_optimized broadcast for
   * everyone else in the room. Day defaults to the selected one (section footers pass
   * their own dayId so any expanded day can optimize without being selected). */
  async function optimize(
    costModel: 'haversine' | 'amap' = 'haversine',
    dayId: string | null = null,
  ): Promise<void> {
    const id = dayId ?? currentDayId.value
    const originTripId = trip.value?.id
    if (!id || !originTripId || optimizing.value) return
    optimizing.value = true
    opError.value = null
    try {
      const result = await apiFetch<OptimizeResult>(
        `/api/trips/${originTripId}/days/${id}/optimize`,
        postJson({ cost_model: costModel, apply: true }),
      )
      if (trip.value?.id !== originTripId) return
      applyOptimizeResult(result)
    } catch (err) {
      if (trip.value?.id !== originTripId) return
      const e = err as { message?: string; hint?: string }
      opError.value = { message: e?.message ?? '优化失败', hint: e?.hint ?? '', level: 'danger' }
    } finally {
      optimizing.value = false
    }
  }

  function applyOptimizeResult(result: OptimizeResult) {
    applyOrder(result.day_id, result.place_ids)
    for (const place of result.places ?? []) upsertPlaceIfNewer(place)
    optimizeResult.value = result
    timelines.value = {
      ...timelines.value,
      [result.day_id]: {
        day_id: result.day_id,
        places: [],
        end_min: result.end_min ?? 0,
        travel_min: (result.places ?? []).reduce((sum, p) => sum + (p.travel_min_before ?? 0), 0),
        warnings: result.warnings ?? [],
        exact: result.exact ?? false,
      },
    }
  }

  /** One-click undo: replay the previous order through the normal reorder op. */
  function undoOptimize() {
    const result = optimizeResult.value
    if (!result) return
    reorderDay(result.day_id, result.prev_place_ids)
    optimizeResult.value = null
  }

  function dismissOptimizeResult() {
    optimizeResult.value = null
  }

  // -- inbound results -----------------------------------------------------------------

  /** 台账只留最近这些条：它回答的是「刚刚发生了什么」，不是审计日志。 */
  const OP_LOG_MAX = 24

  /** 服务端广播的是过去式的结果名，与客户端发出的 Ops.* 差一个 _ed。 */
  const OP_LABELS: Record<string, string> = {
    place_added: '添加地点',
    place_updated: '修改地点',
    place_locked: '改是否参与优化',
    place_deleted: '删除地点',
    place_moved: '移动地点',
    day_reordered: '调整顺序',
    day_added: '新增一天',
    day_deleted: '删除一天',
    day_updated: '改标题或日期',
    trip_updated: '修改行程',
    stash_added: '加入想去',
    stash_removed: '移出想去',
    checklist_added: '添加清单项',
    checklist_updated: '修改清单项',
    checklist_deleted: '删除清单项',
    checklist_reordered: '调整清单顺序',
    expense_added: '添加开销',
    expense_updated: '修改开销',
    expense_deleted: '删除开销',
    route_optimized: '优化排程',
  }

  const opLog = shallowRef<OpEvent[]>([])

  const opSeenSeq = ref(0)
  const opsInView = ref(false)

  const opUnread = computed(() => {
    const selfId = getClientId()
    return opLog.value.some((e) => e.origin !== selfId && e.seq > opSeenSeq.value)
  })

  function markOpsSeen() {
    opSeenSeq.value = opLog.value[0]?.seq ?? 0
  }

  function setOpsInView(on: boolean) {
    opsInView.value = on
    if (on) markOpsSeen()
  }

  function dayLabel(dayId: string, fallbackIndex?: number): string {
    const day = dayById.value.get(dayId)
    const index = day?.day_index ?? fallbackIndex
    if (index === undefined) return ''
    return `第 ${index + 1} 天`
  }

  /** 摘要里的对象名：能从 payload 拿就从它拿，拿不到才回本地行查（删除类只有这一条路）。
   * deletedName 是发起方在本地移除前暂存的那一份——删除类广播里只有 id，别人那端还能查到行，
   * 自己这端查不到。 */
  function opSubject(op: string, data: Record<string, unknown>, deletedName = ''): string {
    const nameOf = (row: unknown) => {
      const name = (row as { name?: unknown } | undefined)?.name
      return typeof name === 'string' ? name : ''
    }
    switch (op) {
      case 'place_added':
      case 'place_updated':
      case 'place_locked':
      case 'place_moved':
        return nameOf(data.place)
      case 'place_deleted':
        return places.value.find((p) => p.id === data.place_id)?.name ?? deletedName
      case 'day_reordered':
      case 'day_deleted':
        return dayLabel(String(data.day_id ?? ''))
      // 这两条广播只带整行，没有顶层 day_id。
      case 'day_updated':
      case 'day_added': {
        const row = data.day as Day | undefined
        return dayLabel(String(row?.id ?? ''), row?.day_index)
      }
      case 'checklist_added':
        return `${((data.items as ChecklistItem[] | undefined) ?? []).length} 项`
      case 'checklist_updated':
        return String((data.item as ChecklistItem | undefined)?.text ?? '')
      case 'checklist_deleted':
        return checklist.value.find((i) => i.id === data.id)?.text ?? deletedName
      case 'expense_added':
      case 'expense_updated': {
        const expense = data.expense as Expense | undefined
        return expense ? `${expense.title} ${formatMoney(expense.amount_cents)}` : ''
      }
      case 'expense_deleted':
        return expenses.value.find((e) => e.id === data.id)?.title ?? deletedName
      case 'stash_added':
        return nameOf(data.item)
      case 'route_optimized':
        return dayLabel(String(data.day_id ?? ''))
      default:
        return ''
    }
  }

  /** 记一条广播结果。放在 switch 之前调用：删除与覆盖类的名字只有那一刻还拿得到。 */
  function logOp(frame: OpBroadcastFrame) {
    const label = OP_LABELS[frame.op]
    if (!label) return
    const data = frame.data as Record<string, unknown>
    const pending = pendingOps.get(frame.op_id)
    const subject = opSubject(frame.op, data, pending?.kind === 'deleted' ? pending.name : '')
    opLog.value = [
      {
        seq: frame.seq,
        op: frame.op,
        origin: frame.origin,
        ts: frame.ts,
        text: subject ? `${label} · ${subject}` : label,
      },
      ...opLog.value,
    ].slice(0, OP_LOG_MAX)
    // 抽屉开着＝正在看：这一条不用等下次开合，落地即读过（聊天 noteIncoming 同一推理）。
    if (opsInView.value) markOpsSeen()
  }

  /** The echo or another client's op. `pendingOps` distinguishes the two. */
  function applyRemoteOp(frame: OpBroadcastFrame) {
    const data = frame.data as Record<string, unknown>
    opError.value = null
    logOp(frame)

    switch (frame.op) {
      case 'place_added': {
        const place = data.place as Place
        const pending = pendingOps.get(frame.op_id)
        pendingOps.delete(frame.op_id)
        if (pending?.kind === 'place_add' && pending.cancelled) {
          // 这一行在等回执期间就被删掉了：不要插进来，反过来补一发删除把它在服务器上收掉。
          // 位次交给紧随其后的 place_deleted 广播纠正。
          useSocketStore().sendOp(Ops.PLACE_DELETE, { place_id: place.id })
          break
        }
        if (pending?.kind === 'place_add') {
          removeLocalRow(pending.tempId)
        }
        upsertPlaceIfNewer(place)
        applyOrder(String(data.day_id), data.place_ids as string[])
        if (optimizeResult.value?.day_id === String(data.day_id)) optimizeResult.value = null
        if (pending?.kind === 'place_add' && pending.restore) {
          applyPlaceRestore(place, pending.restore)
        }
        break
      }
      case 'place_updated':
      case 'place_locked': {
        pendingOps.delete(frame.op_id)
        upsertPlaceIfNewer(data.place as Place)
        break
      }
      case 'place_deleted': {
        pendingOps.delete(frame.op_id)
        removeLocalRow(String(data.place_id))
        applyOrder(String(data.day_id), data.place_ids as string[])
        if (optimizeResult.value?.day_id === String(data.day_id)) optimizeResult.value = null
        break
      }
      case 'day_reordered': {
        pendingOps.delete(frame.op_id)
        applyOrder(String(data.day_id), data.place_ids as string[])
        if (optimizeResult.value?.day_id === String(data.day_id)) optimizeResult.value = null
        break
      }
      case 'day_added': {
        const day = data.day as Day
        if (!dayById.value.has(day.id)) days.value.push(day)
        break
      }
      case 'day_deleted': {
        pendingOps.delete(frame.op_id)
        const removedId = String(data.day_id)
        days.value = days.value.filter((d) => d.id !== removedId)
        const removedPlaces = new Set(
          places.value.filter((p) => p.day_id === removedId).map((p) => p.id),
        )
        places.value = places.value.filter((p) => p.day_id !== removedId)
        if (selectedPlaceId.value && removedPlaces.has(selectedPlaceId.value)) {
          selectedPlaceId.value = null
        }
        if (optimizeResult.value?.day_id === removedId) optimizeResult.value = null
        if (removedId in timelines.value) {
          const next = { ...timelines.value }
          delete next[removedId]
          timelines.value = next
        }
        if (currentDayId.value === removedId) {
          currentDayId.value = days.value[0]?.id ?? null
        }
        break
      }
      case 'place_moved': {
        pendingOps.delete(frame.op_id)
        const place = data.place as Place
        upsertPlaceIfNewer(place)
        applyOrder(String(data.old_day_id), data.old_place_ids as string[])
        applyOrder(String(data.day_id), data.place_ids as string[])
        if (
          optimizeResult.value?.day_id === String(data.old_day_id) ||
          optimizeResult.value?.day_id === String(data.day_id)
        ) {
          optimizeResult.value = null
        }
        break
      }
      case 'day_updated': {
        const day = data.day as Day
        const index = days.value.findIndex((d) => d.id === day.id)
        if (index !== -1 && days.value[index].rev < day.rev) days.value[index] = day
        break
      }
      case 'trip_updated': {
        trip.value = data.trip as Trip
        break
      }
      case 'stash_added': {
        const item = data.item as StashItem
        if (!stash.value.some((s) => s.id === item.id)) stash.value.push(item)
        break
      }
      case 'stash_removed': {
        const id = String(data.id)
        stash.value = stash.value.filter((s) => s.id !== id)
        pendingOps.delete(frame.op_id)
        break
      }
      case 'checklist_added': {
        const pending = pendingOps.get(frame.op_id)
        pendingOps.delete(frame.op_id)
        const items = (data.items ?? []) as ChecklistItem[]
        const batch = pending?.kind === 'checklist_add' ? pending : undefined
        dropChecklist(batch ? batch.tempIds : [])
        const doomed = new Set(batch?.cancelled ?? [])
        const suppressed = new Set<string>()
        if (batch) {
          batch.tempIds.forEach((tempId, i) => {
            if (!doomed.has(tempId)) return
            const row = items.find((it) => it.text === batch.texts[i])
            if (!row) return
            // 这一条在等回执期间被删掉了：服务端刚把它种下去，反过来补一发删除收掉。
            suppressed.add(row.id)
            useSocketStore().sendOp(Ops.CHECKLIST_DELETE, { id: row.id })
          })
        }
        for (const item of items) {
          if (!suppressed.has(item.id)) upsertChecklistIfNewer(item)
        }
        applyChecklistOrder((data.item_ids ?? []) as string[])
        if (batch?.restore && !doomed.has(batch.restore.tempId)) {
          restoreChecklistLanded(batch.restore, (data.item_ids ?? []) as string[])
        }
        break
      }
      case 'checklist_updated': {
        pendingOps.delete(frame.op_id)
        upsertChecklistIfNewer(data.item as ChecklistItem)
        break
      }
      case 'checklist_deleted': {
        pendingOps.delete(frame.op_id)
        dropChecklist([String(data.id)])
        break
      }
      case 'checklist_reordered': {
        pendingOps.delete(frame.op_id)
        applyChecklistOrder((data.item_ids ?? []) as string[])
        break
      }
      case 'expense_added': {
        const pending = pendingOps.get(frame.op_id)
        pendingOps.delete(frame.op_id)
        if (pending?.kind === 'expense_add') {
          dropExpense(pending.tempId)
          if (pending.cancelled) {
            // 这一笔在等回执期间被删掉了：服务端刚记下账，反过来补一发删除把它收掉。
            const row = data.expense as Expense
            useSocketStore().sendOp(Ops.EXPENSE_DELETE, { id: row.id })
            break
          }
        }
        upsertExpenseIfNewer(data.expense as Expense)
        break
      }
      case 'expense_updated': {
        pendingOps.delete(frame.op_id)
        upsertExpenseIfNewer(data.expense as Expense)
        break
      }
      case 'expense_deleted': {
        pendingOps.delete(frame.op_id)
        dropExpense(String(data.id))
        break
      }
      case 'message_added': {
        const message = data.message as Message
        const pending = pendingOps.get(frame.op_id)
        pendingOps.delete(frame.op_id)
        if (pending?.kind === 'message_add') {
          if (pending.cancelled) {
            // 这句在等回执期间被自己撤掉了：服务端刚把它种下去，反过来补一发删除收掉。
            useSocketStore().sendOp(Ops.MESSAGE_DELETE, { id: message.id })
            break
          }
          // 自己那句的回声：原地换成权威行，位置不动，也不算未读。
          const at = messages.value.findIndex((m) => m.id === pending.tempId)
          if (at === -1) insertMessage(message)
          else messages.value.splice(at, 1, message)
          break
        }
        insertMessage(message)
        noteIncoming(message)
        break
      }
      case 'message_deleted': {
        pendingOps.delete(frame.op_id)
        const id = String(data.id)
        messages.value = messages.value.filter((m) => m.id !== id)
        break
      }
      case 'message_restored': {
        // 广播带的是整行：位置由行里的 pos 决定，谁撤销都放回原来那一格。
        pendingOps.delete(frame.op_id)
        const message = data.message as Message
        messages.value = messages.value.filter((m) => m.id !== message.id)
        insertMessage(message)
        break
      }
      case 'timeline_updated': {
        const list = (data.timelines ?? []) as DayTimeline[]
        if (!list.length) break
        const nextTimelines = { ...timelines.value }
        for (const t of list) {
          for (const place of t.places) upsertPlaceIfNewer(place)
          // 只存天级摘要，不保留重复 places 副本降低内存与响应开销
          nextTimelines[t.day_id] = { ...t, places: [] }
        }
        timelines.value = nextTimelines
        break
      }
      case 'route_optimized': {
        // Someone else ran the optimizer (or we did, via HTTP): converge on the
        // authoritative order and schedule. The op_id is server-generated, so every
        // client takes this branch -- applying it twice is idempotent.
        applyOptimizeResult(data as unknown as OptimizeResult)
        break
      }
      default:
        break
    }
  }

  function applyReject(opId: string, reason: string, data: Record<string, unknown>) {
    const pending = pendingOps.get(opId)
    pendingOps.delete(opId)

    if (reason === 'order_stale') {
      // Converge to the authoritative array the server attached to the rejection.
      applyOrder(String(data.day_id), data.place_ids as string[])
      opError.value = { message: '顺序已被其他成员调整，已同步至最新', hint: '', level: 'info' }
      return
    }
    if (reason === 'checklist_stale') {
      applyChecklistOrder((data.item_ids ?? []) as string[])
      opError.value = {
        message: '清单顺序已被其他成员调整，已同步至最新',
        hint: '',
        level: 'info',
      }
      return
    }
    if (pending?.kind === 'place_add') {
      removeLocalRow(pending.tempId)
    }
    if (pending?.kind === 'checklist_add') {
      dropChecklist(pending.tempIds)
    }
    if (pending?.kind === 'expense_add') {
      dropExpense(pending.tempId)
    }
    if (pending?.kind === 'message_add') {
      // 那句被挡回来了：临时行收掉，文字原样交给输入框——吞字比拒了还糟。
      dropMessage(pending.tempId)
      chatBounced.value = {
        text: pending.text,
        ref_place_id: pending.ref_place_id,
        ref_day_id: pending.ref_day_id,
      }
    }
    if (pending?.kind === 'message_delete') {
      insertMessage(pending.row)
    }
    // 乐观修改没有可回滚的临时行：本地早已按新值渲染，服务端却没收下。删除同理：
    // 行在本地已经消失，但只要服务端还认它（reason 不是 *_not_found），就该被
    // 快照带回来。两类都只有一个统一出口——重连重取快照。
    const needsResync =
      pending?.kind === 'mutate' ||
      (pending?.kind === 'deleted' && !reason.endsWith('_not_found'))
    if (needsResync) useSocketStore().resync()
    const reasons: Record<string, string> = {
      place_not_found: '该地点已被删除',
      day_not_found: '目标天不存在',
      day_not_empty: '这一天还有地点没删掉，先把它们移到别的天',
      day_last: '行程至少保留一天，最后一天不能删',
      bad_patch: '修改内容无效',
      bad_payload: '提交的内容无效',
      stash_not_found: '该想去地点已被删除',
      checklist_not_found: '该清单项已被删除',
      expense_not_found: '该笔开销已被删除',
      bad_expense: '记录添加失败：标题或金额无效',
      expense_split_too_many: '这一笔没有记下：分摊的人太多，改为只摊给其中一部分',
      bad_message: '这句是空的',
      message_too_fast: '说得有点快，稍一下再发',
      message_not_found: '那句话已经不在了',
      message_not_owner: '只能撤回自己说的那句',
      limit_exceeded: '已达到单趟行程的数量上限',
      op_failed: '服务端处理这一步时出了错，请重试',
    }
    opError.value = {
      // 认不出的 reason 不把内部标识拼上界面（用户读不懂 `place_not_found`）。
      message: needsResync
        ? '这一步没有保存，已同步回最新状态'
        : (reasons[reason] ?? '这一步没有保存，请重试'),
      hint: '',
      level: 'danger',
    }
  }

  /** 离线队列溢出挤出最旧 op 时调用，回收对应临时行。 */
  function dropPendingOp(opId: string) {
    const pending = pendingOps.get(opId)
    pendingOps.delete(opId)
    if (!pending) return
    if (pending.kind === 'place_add') removeLocalRow(pending.tempId)
    else if (pending.kind === 'checklist_add') dropChecklist(pending.tempIds)
    else if (pending.kind === 'expense_add') dropExpense(pending.tempId)
    else if (pending.kind === 'message_add') dropMessage(pending.tempId)
  }

  function clearPendingOps() {
    // A fresh snapshot supersedes every optimistic guess; temp rows would linger.
    places.value = places.value.filter((p) => !p.id.startsWith('tmp-'))
    checklist.value = checklist.value.filter((i) => !i.id.startsWith('tmp-'))
    expenses.value = expenses.value.filter((e) => !e.id.startsWith('tmp-'))
    messages.value = messages.value.filter((m) => !m.id.startsWith('tmp-'))
    // 例外：等回执期间被删掉的那几笔新增。它们还排在 socket 的离线队列里，重连之后
    // 照样会落地——墓碑跟着一起清，删掉的行就会在重连后自己长回来。
    const tombstones = [...pendingOps].filter(([, p]) => {
      if (p.kind === 'checklist_add') return !!p.cancelled?.length
      if (p.kind === 'message_add') return !!p.cancelled
      if (p.kind === 'place_add' || p.kind === 'expense_add') return !!p.cancelled
      return false
    })
    pendingOps.clear()
    for (const [opId, pending] of tombstones) pendingOps.set(opId, pending)
  }

  // -- presence ------------------------------------------------------------------------

  /** 谁（非自己）正在拖动哪一天：day_id -> 提示信息。天区块头各自展示自己那天的。 */
  const draggersByDay = computed(() => {
    const map = new Map<string, { name: string; color: string }>()
    for (const p of presence.value) {
      if (p.client_id === getClientId() || !p.dragging_day_id) continue
      map.set(p.dragging_day_id, { name: p.name, color: p.color })
    }
    return map
  })

  /**
   * 每个地点上有谁（不含自己）：place_id -> 在场者。地图标记上的头像堆叠读这一位，
   * 卡片的那圈光环从它派生——两处各数一遍人，就会出现「地图上两个人、卡片上一个人」。
   * 服务端把自己那份 presence 也广播回来了，所以按 client_id 摘掉自己不是可选项：
   * 否则我一选中一张卡，界面就自称「有人在这张卡上」，那圈颜色还正好是我自己的色。
   */
  const presenceOnPlace = computed(() => {
    const map = new Map<string, Presence[]>()
    for (const p of presence.value) {
      if (p.client_id === getClientId() || !p.focusing_place_id) continue
      const list = map.get(p.focusing_place_id)
      if (list) list.push(p)
      else map.set(p.focusing_place_id, [p])
    }
    return map
  })

  /** 谁（非自己）停在哪一个地点上：place_id -> 提示信息，卡片的光环与「在这张卡上」都读这里。 */
  const viewersByPlace = computed(() => {
    const map = new Map<string, { name: string; color: string }>()
    for (const [placeId, list] of presenceOnPlace.value) {
      const first = list[0]
      map.set(placeId, { name: first.name, color: first.color })
    }
    return map
  })

  /**
   * 同伴此刻在哪：client_id -> 那一天那一站。顶栏的在场列表要说得出「第 3 天 · 浅草寺」，
   * 而地图只画得下当前这一天的标记——所以这一位必须独立存在，别天的人才不至于彻底隐身。
   *
   * 只报了天、没停在任何一站是合法状态（刚切到天头还没点站），此时 `placeId` 为 null：
   * 列表仍要说他在那一天，不能退化成「不知道」。
   */
  const presenceWhere = computed(() => {
    const map = new Map<
      string,
      { dayId: string | null; placeId: string | null; dayLabel: string; placeName: string }
    >()
    const selfId = getClientId()
    const pMap = placeById.value
    const dMap = dayById.value
    for (const p of presence.value) {
      if (p.client_id === selfId) continue
      const place = p.focusing_place_id ? (pMap.get(p.focusing_place_id) ?? null) : null
      const dayId = place?.day_id ?? p.current_day_id ?? null
      const day = dayId ? (dMap.get(dayId) ?? null) : null
      map.set(p.client_id, {
        dayId,
        placeId: place?.id ?? null,
        dayLabel: day ? `第 ${day.day_index + 1} 天` : '',
        placeName: place?.name ?? '',
      })
    }
    return map
  })

  function applyPresence(p: Presence) {
    if (!p?.client_id) return
    const index = presence.value.findIndex((x) => x.client_id === p.client_id)
    if (index === -1) presence.value.push(p)
    else presence.value[index] = p
  }

  function removePresence(clientId: string) {
    presence.value = presence.value.filter((x) => x.client_id !== clientId)
  }

  /** 走 O(1) participantByName 索引取添加者颜色。 */
  function creatorColorOf(addedBy: string): string {
    if (!addedBy) return ''
    return participantByName.value.get(addedBy)?.color ?? ''
  }

  // -- row helpers ---------------------------------------------------------------------

  /** Server rows win on strictly greater rev; equal rev means we already have it. */
  function upsertPlaceIfNewer(place: Place) {
    const existing = placeById.value.get(place.id)
    if (!existing) {
      places.value.push(place)
      return
    }
    if (place.rev > existing.rev) {
      const idx = places.value.indexOf(existing)
      if (idx !== -1) places.value[idx] = place
    }
  }

  function removeLocalRow(placeId: string) {
    places.value = places.value.filter((p) => p.id !== placeId)
    if (selectedPlaceId.value === placeId) selectedPlaceId.value = null
  }

  /** Re-sequence one day from an authoritative id array. */
  function applyOrder(dayId: string, orderedIds: string[]) {
    if (!Array.isArray(orderedIds)) return
    const rank = new Map(orderedIds.map((id, i) => [id, i]))
    for (const place of places.value) {
      if (place.day_id !== dayId) continue
      const next = rank.get(place.id)
      if (next !== undefined) place.sort_index = next
    }
  }

  function upsertChecklistIfNewer(item: ChecklistItem) {
    if (!item?.id) return
    const index = checklist.value.findIndex((i) => i.id === item.id)
    if (index === -1) checklist.value.push(item)
    else if (item.rev > checklist.value[index].rev) checklist.value[index] = item
  }

  function applyChecklistOrder(orderedIds: string[]) {
    if (!Array.isArray(orderedIds)) return
    const rank = new Map(orderedIds.map((id, i) => [id, i]))
    for (const item of checklist.value) {
      const next = rank.get(item.id)
      if (next !== undefined) item.sort_index = next
    }
  }

  function dropChecklist(ids: string[]) {
    if (!ids.length) return
    const dead = new Set(ids)
    checklist.value = checklist.value.filter((i) => !dead.has(i.id))
  }

  function upsertExpenseIfNewer(expense: Expense) {
    if (!expense?.id) return
    const index = expenses.value.findIndex((e) => e.id === expense.id)
    if (index === -1) expenses.value.push(expense)
    else if (expense.rev > expenses.value[index].rev) expenses.value[index] = expense
  }

  function dropExpense(id: string) {
    expenses.value = expenses.value.filter((e) => e.id !== id)
  }

  function dropMessage(id: string) {
    messages.value = messages.value.filter((m) => m.id !== id)
  }

  function describe(err: unknown): { message: string; hint: string } {
    const e = err as { message?: string; hint?: string }
    return { message: e?.message ?? '加载失败', hint: e?.hint ?? '' }
  }

  return {
    trip,
    days,
    places,
    participants,
    presence,
    stash,
    checklist,
    expenses,
    currentDayId,
    selectedPlaceId,
    loading,
    loadError,
    opError,
    optimizing,
    optimizeResult,
    timelines,
    dayById,
    placeById,
    placesByDay,
    currentDay,
    currentPlaces,
    selectedPlace,
    currentTimeline,
    currentWarnings,
    checklistSorted,
    checklistDoneCount,
    expensesNewestFirst,
    spentCents,
    coverPhoto,
    coverSource,
    placeCovers,
    selectPlace,
    applySnapshot,
    load,
    registerSelf,
    addPlace,
    updatePlace,
    setPlaceLocked,
    deletePlaceWithUndo,
    reorderDay,
    nudgePlace,
    updateTripFields,
    uploadCover,
    addDay,
    updateDay,
    deleteDay,
    setStartPlace,
    setEndPlace,
    stashAdd,
    stashRemove,
    promoteFromStash,
    movePlaceToDay,
    checklistAdd,
    updateChecklist,
    removeChecklist,
    deleteChecklistWithUndo,
    reorderChecklist,
    addExpense,
    updateExpense,
    removeExpense,
    deleteExpenseWithUndo,
    messages,
    chatUnread,
    chatInView,
    chatOpenWanted,
    chatBounced,
    chatAsk,
    askAboutPlace,
    authorOf,
    sendMessage,
    deleteMessageWithUndo,
    setChatInView,
    markChatRead,
    flushChatSummary,
    optimize,
    undoOptimize,
    dismissOptimizeResult,
    opLog,
    opUnread,
    setOpsInView,
    applyRemoteOp,
    applyReject,
    applyPresence,
    removePresence,
    draggersByDay,
    viewersByPlace,
    presenceOnPlace,
    presenceWhere,
    creatorColorOf,
    dropPendingOp,
    clearPendingOps,
    applyOrder,
  }
})

if (import.meta.hot) {
  // dev 热更新时保住 store 状态：没有这一行，改 store 文件后长开页面的状态会错乱
  // （用户遇到的「刚刚卡了」的一部分来源）。
  acceptHMRUpdate(useTripStore, import.meta.hot)
}
