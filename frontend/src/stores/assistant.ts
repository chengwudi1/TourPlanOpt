/**
 * 助手状态（M27）。
 *
 * 解析在服务端（app/assistant/），落地在客户端：人点确认卡才调用 useTripStore
 * 既有方法发 WS op。包含并发去重、跨行程竞态守卫与防双击重入保护。
 */

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import type {
  ActionCard,
  AssistantAction,
  AssistantEngine,
  AssistantMood,
  AssistantReply,
  AssistantStatus,
  ChatLine,
} from '@/types/assistant'
import type { Trip } from '@/types/domain'
import { ApiError, apiFetch, postJson } from '@/utils/api'
import { useTripStore } from '@/stores/trip'
import { safeUuid } from '@/utils/uuid'

/** 优化默认走直线距离：真实路况矩阵要烧高德配额，不该由一句顺手的话替用户决定。 */
const OPTIMIZE_COST_MODEL = 'haversine' as const

function lineId(): string {
  return `l-${safeUuid()}`
}

export const useAssistantStore = defineStore('assistant', () => {
  const open = ref(false)
  const lines = ref<ChatLine[]>([])
  const busy = ref(false)
  const status = ref<AssistantStatus | null>(null)
  const lastQuestions = ref<string[]>([])
  const lastEngine = ref<AssistantEngine>('rules')
  let statusPromise: Promise<void> | null = null
  const runningCards = new Set<string>()

  const mood = computed<AssistantMood>(() => {
    if (busy.value) return 'thinking'
    for (let i = lines.value.length - 1; i >= 0; i -= 1) {
      const last = lines.value[i]
      if (last.from !== 'pet') continue
      if (last.cards?.some((c) => c.state === 'failed')) return 'warn'
      if (last.cards?.some((c) => c.state === 'pending') || last.notes?.length) return 'asking'
      if (last.cards?.some((c) => c.state === 'done')) return 'happy'
      return 'idle'
    }
    return 'idle'
  })

  /** 面板关着时的待处理角标数。 */
  const pendingCount = computed(() =>
    lines.value.reduce(
      (sum, l) => sum + (l.cards?.filter((c) => c.state === 'pending').length ?? 0),
      0,
    ),
  )

  const endpointReady = computed(() => status.value !== null)

  async function loadStatus(): Promise<void> {
    if (status.value) return
    if (statusPromise) return statusPromise
    statusPromise = (async () => {
      try {
        status.value = await apiFetch<AssistantStatus>('/api/assistant/status')
      } catch {
        status.value = {
          llm_ready: false,
          model: '',
          endpoint: '',
          max_chars: 600,
          speech_ready: false,
          speech_endpoint: '',
          speech_max_seconds: 90,
        }
      } finally {
        statusPromise = null
      }
    })()
    return statusPromise
  }

  function toggle(value?: boolean): void {
    open.value = value ?? !open.value
    if (open.value) void loadStatus()
  }

  function reset(): void {
    lines.value = []
    lastQuestions.value = []
    runningCards.clear()
  }

  function push(from: ChatLine['from'], text: string, extra: Partial<ChatLine> = {}): void {
    lines.value.push({ id: lineId(), from, text, ...extra })
    if (lines.value.length > 40) lines.value.splice(0, lines.value.length - 40)
  }

  const GREETING =
    '说一句话就能改行程：加地点、补清单、记开销、优化顺序都行。动手前会先列出要做的事，逐条确认。'

  function greeting(): string {
    return status.value?.llm_ready === false
      ? `${GREETING}当前为基础理解，请带上「哪天、哪个地点、多少钱」这类明确信息。`
      : GREETING
  }

  async function say(text: string): Promise<void> {
    const utterance = text.trim()
    const store = useTripStore()
    const originTripId = store.trip?.id
    if (!utterance || !originTripId || busy.value) return
    push('me', utterance)
    busy.value = true
    try {
      const reply = await apiFetch<AssistantReply>(
        `/api/trips/${originTripId}/assistant/parse`,
        postJson({
          text: utterance,
          day_id: store.currentDayId,
          history: lastQuestions.value,
        }),
      )
      // 解析往返期间若已切换行程，静默丢弃过期结果，避免将 A 的建议卡片插进 B
      if (store.trip?.id !== originTripId) return
      lastEngine.value = reply.engine
      lastQuestions.value = reply.questions
      const cards: ActionCard[] = reply.actions.map((action) => ({
        action,
        state: 'pending' as const,
        error: '',
      }))
      push('pet', reply.reply || '没有生成可执行的改动', {
        cards: cards.length ? cards : undefined,
        notes: [...reply.questions, ...reply.warnings],
        engine: reply.engine,
      })
    } catch (err) {
      if (store.trip?.id !== originTripId) return
      const e = err as ApiError
      lastQuestions.value = []
      push('pet', e?.message ? `这次没有成功：${e.message}` : '这次没有成功，行程没有被改动')
    } finally {
      busy.value = false
    }
  }

  /** 一句候选指令落到既有 store 方法，缺失目标时显式报错不伪造 done。 */
  async function runAction(action: AssistantAction): Promise<void> {
    const store = useTripStore()
    switch (action.kind) {
      case 'place_add': {
        const added = store.addPlace(
          {
            name: action.name,
            lng: action.lng,
            lat: action.lat,
            address: action.address,
            amap_poi_id: action.amap_poi_id,
            photo_url: action.photo_url,
            duration_min: action.duration_min,
            note: action.note,
            after_place_id: action.after_place_id,
          },
          action.day_id,
        )
        if (!added) throw new Error('目标天不存在，无法添加地点')
        return
      }
      case 'place_move':
        if (!store.placeById.has(action.place_id)) throw new Error('该地点已不存在')
        store.movePlaceToDay(action.place_id, action.day_id)
        return
      case 'place_update':
        if (!store.placeById.has(action.place_id)) throw new Error('该地点已不存在')
        store.updatePlace(action.place_id, action.patch)
        return
      case 'place_delete':
        if (!store.placeById.has(action.place_id)) throw new Error('该地点已不存在')
        store.deletePlaceWithUndo(action.place_id)
        return
      case 'place_lock':
        if (!store.placeById.has(action.place_id)) throw new Error('该地点已不存在')
        store.setPlaceLocked(action.place_id, action.locked)
        return
      case 'day_add':
        store.addDay(action.title, action.date)
        return
      case 'checklist_add':
        store.checklistAdd(action.texts)
        return
      case 'checklist_update':
        if (!store.checklist.some((i) => i.id === action.item_id)) throw new Error('该清单项已不存在')
        store.updateChecklist(action.item_id, action.patch)
        return
      case 'checklist_delete':
        if (!store.checklist.some((i) => i.id === action.item_id)) throw new Error('该清单项已不存在')
        store.deleteChecklistWithUndo(action.item_id)
        return
      case 'expense_add':
        store.addExpense({
          title: action.title,
          amount_cents: action.amount_cents,
          category: action.category,
        })
        return
      case 'trip_update':
        store.updateTripFields(action.patch as Partial<Trip>)
        return
      case 'run_optimize': {
        const before = store.opError
        await store.optimize(OPTIMIZE_COST_MODEL, action.day_id)
        if (store.opError && store.opError !== before) throw new Error(store.opError.message)
        return
      }
    }
  }

  async function confirm(cardLineId: string, index: number): Promise<void> {
    const key = `${cardLineId}:${index}`
    if (runningCards.has(key)) return
    const line = lines.value.find((l) => l.id === cardLineId)
    const card = line?.cards?.[index]
    if (!card || card.state === 'done') return
    runningCards.add(key)
    try {
      await runAction(card.action)
      card.state = 'done'
      card.error = ''
    } catch (err) {
      card.state = 'failed'
      card.error = (err as Error)?.message ?? '执行失败'
    } finally {
      runningCards.delete(key)
    }
  }

  function dismiss(cardLineId: string, index: number): void {
    const card = lines.value.find((l) => l.id === cardLineId)?.cards?.[index]
    if (card && card.state === 'pending') card.state = 'skipped'
  }

  return {
    open,
    lines,
    busy,
    status,
    mood,
    pendingCount,
    endpointReady,
    lastEngine,
    loadStatus,
    toggle,
    reset,
    greeting,
    say,
    confirm,
    dismiss,
  }
})
