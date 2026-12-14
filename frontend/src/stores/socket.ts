import { acceptHMRUpdate, defineStore } from 'pinia'
import { ref } from 'vue'

import type { ClientFrame, OpSendFrame, PresenceSendFrame, ServerFrame } from '@/types/protocol'
import { ClientMsg, PROTOCOL_VERSION, ServerMsg } from '@/types/protocol'
import {
  colorForClient,
  regenerateClientId,
  useClientIdentity,
} from '@/composables/useClientIdentity'
import { useFeedbackStore } from '@/stores/feedback'
import { useTripStore } from '@/stores/trip'
import { safeUuid } from '@/utils/uuid'

export type SocketStatus = 'idle' | 'connecting' | 'online' | 'reconnecting'

const HEARTBEAT_MS = 25_000
const MAX_QUEUE = 50
const PONG_TIMEOUT_MS = 4_000
const SILENT_PROBE_MS = 5_000

interface QueuedOp {
  seq: number
  frame: OpSendFrame
}

/**
 * WebSocket 生命周期：握手 hello、心跳保活、抖动指数退避重连、有序离线队列与 seq 缺口检测。
 * 所有领域状态语义（乐观更新、回声过滤、rev 守卫）保留在 trip store。
 */
export const useSocketStore = defineStore('socket', () => {
  const status = ref<SocketStatus>('idle')
  /** 连接被服务端拒了一次：可以重试，走回执那条 danger toast。 */
  const lastError = ref<{ message: string; hint: string } | null>(null)
  /** 这一屏已经没有归宿了（行程不存在）：整栏给人话兜底，不是九秒后就消失的 toast。 */
  const fatalError = ref<{ message: string; hint: string } | null>(null)

  let ws: WebSocket | null = null
  let tripId = ''
  let attempt = 0
  let welcomed = false
  let lastSeq = 0
  let lastServerFrameAt = 0
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pongTimer: ReturnType<typeof setTimeout> | null = null
  let closedByUs = false
  let clientSeq = 0

  /** 离线或握手前的待发队列，按单调 clientSeq 严守 FIFO。 */
  const pendingQueue: QueuedOp[] = []
  /** 已发出、服务端尚未回执确认的 op（断线重连或限流拒回时按序回灌队列）。 */
  const inFlight = new Map<string, QueuedOp>()
  // 服务端普通消息上限 30 条/10 秒：分片补发避免一次倾巢撞限流。
  const FLUSH_BURST = 25
  const FLUSH_PAUSE_MS = 10_500
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  // -- presence 节流状态 -----------------------------------------------------------------
  let lastPresenceSent = 0
  let presenceTimer: ReturnType<typeof setTimeout> | null = null
  let latestPresence: PresenceSendFrame['data'] | null = null

  function clearPresenceState() {
    if (presenceTimer) {
      clearTimeout(presenceTimer)
      presenceTimer = null
    }
    latestPresence = null
    lastPresenceSent = 0
  }

  function insertOrdered(entry: QueuedOp) {
    let at = pendingQueue.length
    while (at > 0 && pendingQueue[at - 1].seq > entry.seq) at -= 1
    pendingQueue.splice(at, 0, entry)
    enforceQueueCap()
  }

  function enforceQueueCap() {
    while (pendingQueue.length > MAX_QUEUE) {
      const dropped = pendingQueue.shift()
      if (!dropped) break
      useTripStore().dropPendingOp(dropped.frame.op_id)
      useFeedbackStore().show({
        kind: 'danger',
        message: '离线改动超过缓存上限，最早一条未能保存',
        hint: '请检查网络连接并确认行程内容。',
      })
    }
  }

  function requeueInFlight() {
    if (!inFlight.size) return
    const items = [...inFlight.values()].sort((a, b) => a.seq - b.seq)
    inFlight.clear()
    for (const item of items) insertOrdered(item)
  }

  function connect(id: string) {
    if (
      tripId === id &&
      ws &&
      (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
    ) {
      return
    }
    dropSocket(ws)
    ws = null
    if (tripId !== id) {
      pendingQueue.length = 0
      inFlight.clear()
      clearPresenceState()
      lastSeq = 0
      useTripStore().chatBounced = null
    }
    tripId = id
    welcomed = false
    closedByUs = false
    fatalError.value = null
    attempt = 0
    openSocket()
  }

  /** 拆掉一条连接的全部钩子再关它，防止旧连接的 onclose 干扰新连接。 */
  function dropSocket(sock: WebSocket | null) {
    if (!sock) return
    sock.onclose = null
    sock.onmessage = null
    sock.onerror = null
    sock.onopen = null
    try {
      sock.close()
    } catch {
      /* 已经关了 */
    }
  }

  function openSocket() {
    teardownTimers()
    if (ws) {
      const stale = ws
      ws = null
      dropSocket(stale)
    }
    welcomed = false
    status.value = attempt === 0 ? 'connecting' : 'reconnecting'

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
    ws = new WebSocket(`${proto}://${window.location.host}/ws/trips/${encodeURIComponent(tripId)}`)

    ws.onopen = () => {
      const identity = useClientIdentity()
      lastServerFrameAt = Date.now()
      send({
        v: PROTOCOL_VERSION,
        type: ClientMsg.HELLO,
        data: {
          client_id: identity.client_id,
          name: identity.name,
          color: colorForClient(identity.client_id),
        },
      })
      heartbeatTimer = setInterval(
        () => send({ v: PROTOCOL_VERSION, type: ClientMsg.PING }),
        HEARTBEAT_MS,
      )
    }

    ws.onmessage = (event: MessageEvent) => {
      lastServerFrameAt = Date.now()
      let frame: ServerFrame
      try {
        frame = JSON.parse(event.data as string)
      } catch {
        requestResync()
        return
      }
      handleFrame(frame)
    }

    ws.onclose = (event: CloseEvent) => {
      if (event.target !== ws) return
      teardownTimers()
      ws = null
      welcomed = false
      if (closedByUs) {
        status.value = 'idle'
        return
      }
      if (event.code === 4404) {
        closedByUs = true
        status.value = 'idle'
        tripGone()
        return
      }
      // 4409：同浏览器复制标签页继承了相同 sessionStorage client_id 发生顶号。
      // 换一枚全新 client_id 再重连，彻底消除两标签互踢死循环。
      if (event.code === 4409) {
        regenerateClientId()
      }
      // 断线时把尚未确认的 inFlight 按原序回灌队列，重连后依赖服务端 op_id 幂等去重补发。
      requeueInFlight()
      scheduleReconnect()
    }

    ws.onerror = () => {
      // onclose 紧随其后触发退避重连。
    }
  }

  function scheduleReconnect() {
    status.value = 'reconnecting'
    const base = Math.min(8000, 500 * 2 ** attempt)
    const delay = Math.round(base * (0.8 + Math.random() * 0.4))
    attempt += 1
    reconnectTimer = setTimeout(() => openSocket(), delay)
  }

  /** 切回前台或网络恢复时：断线即刻重连；看似 OPEN 但静默超过 5 秒时发 PING 探测半开死链。 */
  function reconnectSoon() {
    if (!tripId || closedByUs) return
    if (ws && ws.readyState === WebSocket.CONNECTING) return
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (Date.now() - lastServerFrameAt >= SILENT_PROBE_MS && !pongTimer) {
        send({ v: PROTOCOL_VERSION, type: ClientMsg.PING })
        pongTimer = setTimeout(() => {
          pongTimer = null
          if (!closedByUs && tripId) reconnectForce()
        }, PONG_TIMEOUT_MS)
      }
      return
    }
    teardownTimers()
    openSocket()
  }

  function tripGone() {
    teardownTimers()
    const sock = ws
    ws = null
    dropSocket(sock)
    welcomed = false
    fatalError.value = {
      message: '这份行程已经打不开了',
      hint: '它可能刚被同伴删掉，或链接里的行程编号不对。',
    }
  }

  function reconnectForce() {
    if (!tripId) return
    closedByUs = false
    lastError.value = null
    const sock = ws
    ws = null
    dropSocket(sock)
    welcomed = false
    requeueInFlight()
    attempt = 0
    openSocket()
  }

  function requestResync() {
    if (ws && ws.readyState === WebSocket.OPEN && welcomed) {
      send({ v: PROTOCOL_VERSION, type: ClientMsg.RESYNC, data: { last_seq: lastSeq } })
    } else if (tripId && !closedByUs) {
      reconnectForce()
    }
  }

  function reportServerError(message: string, hint: string) {
    if (message.includes('这份行程不存在')) {
      closedByUs = true
      status.value = 'idle'
      tripGone()
      return
    }
    lastError.value = { message, hint }
    console.warn('[socket] 服务端报错：', message, hint)
    useFeedbackStore().show({
      kind: 'danger',
      message: '这一步没有同步出去',
      hint: '与房间的对接出了岔子，可以立刻重来一次。',
      action: { label: '重试', run: reconnectForce },
    })
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reconnectSoon()
    })
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', reconnectSoon)
  }

  function teardownTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (pongTimer) {
      clearTimeout(pongTimer)
      pongTimer = null
    }
  }

  function disconnect() {
    closedByUs = true
    welcomed = false
    lastSeq = 0
    teardownTimers()
    clearPresenceState()
    const sock = ws
    ws = null
    dropSocket(sock)
    pendingQueue.length = 0
    inFlight.clear()
    status.value = 'idle'
  }

  function send(frame: ClientFrame): boolean {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(frame))
      return true
    }
    return false
  }

  /** 发送变更 op。握手未完、队列非空或限流冷却期间一律入队保严格 FIFO。 */
  function sendOp(op: string, data: Record<string, unknown>): string {
    const op_id = safeUuid()
    const frame: OpSendFrame = { v: PROTOCOL_VERSION, type: ClientMsg.OP, op, op_id, data }
    const entry: QueuedOp = { seq: ++clientSeq, frame }
    const mustQueue = !welcomed || pendingQueue.length > 0 || flushTimer !== null
    if (mustQueue || !send(frame)) {
      pendingQueue.push(entry)
      enforceQueueCap()
    } else {
      inFlight.set(op_id, entry)
    }
    return op_id
  }

  /** 分片补发：一次最多 FLUSH_BURST 条，剩下的按限流窗口排下去。 */
  function flushQueue() {
    if (flushTimer || !welcomed) return
    const burst = pendingQueue.splice(0, FLUSH_BURST)
    for (let k = 0; k < burst.length; k += 1) {
      const entry = burst[k]
      if (!send(entry.frame)) {
        pendingQueue.unshift(...burst.slice(k))
        break
      }
      inFlight.set(entry.frame.op_id, entry)
    }
    if (pendingQueue.length) {
      flushTimer = setTimeout(() => {
        flushTimer = null
        flushQueue()
      }, FLUSH_PAUSE_MS)
    }
  }

  function sendPresence(
    currentDayId: string | null,
    focusingPlaceId: string | null,
    draggingDayId?: string | null,
  ) {
    latestPresence = {
      current_day_id: currentDayId,
      focusing_place_id: focusingPlaceId,
      dragging_day_id: draggingDayId ?? null,
    }
    if (presenceTimer) return
    const elapsed = Date.now() - lastPresenceSent
    const wait = Math.max(0, 250 - elapsed)
    presenceTimer = setTimeout(() => {
      presenceTimer = null
      lastPresenceSent = Date.now()
      if (latestPresence && welcomed) {
        send({ v: PROTOCOL_VERSION, type: ClientMsg.PRESENCE, data: latestPresence })
      }
    }, wait)
  }

  // -- 入站帧处理 ------------------------------------------------------------------------

  function handleFrame(frame: ServerFrame) {
    const trip = useTripStore()

    switch (frame.type) {
      case ServerMsg.WELCOME: {
        attempt = 0
        welcomed = true
        status.value = 'online'
        lastError.value = null
        fatalError.value = null
        const snap = frame.data.snapshot as { trip?: { seq?: number } } | undefined
        lastSeq = Number(frame.seq ?? snap?.trip?.seq ?? 0)
        trip.applySnapshot(frame.data.snapshot as never)
        trip.clearPendingOps()
        flushQueue()
        if (latestPresence) {
          lastPresenceSent = Date.now()
          send({ v: PROTOCOL_VERSION, type: ClientMsg.PRESENCE, data: latestPresence })
        }
        break
      }
      case ServerMsg.OP: {
        const opId = String(frame.op_id ?? '')
        inFlight.delete(opId)
        const seq = Number(frame.seq ?? 0)
        // 检测 seq 缺口（忽略进房首帧 timeline-join-*，它不推进 seq）：丢帧立刻补全量快照
        const isJoinDryRun = opId.startsWith('timeline-join-')
        if (!isJoinDryRun && seq > 0) {
          if (lastSeq > 0 && seq > lastSeq + 1) {
            requestResync()
          }
          if (seq > lastSeq) lastSeq = seq
        }
        trip.applyRemoteOp(frame)
        break
      }
      case ServerMsg.OP_REJECT: {
        const op_id = String(frame.op_id ?? '')
        if (frame.reason === 'rate_limited') {
          const queued = inFlight.get(op_id)
          inFlight.delete(op_id)
          if (queued) {
            insertOrdered(queued)
            if (!flushTimer) {
              flushTimer = setTimeout(() => {
                flushTimer = null
                flushQueue()
              }, FLUSH_PAUSE_MS)
            }
            break
          }
        }
        inFlight.delete(op_id)
        trip.applyReject(op_id, frame.reason, frame.data)
        break
      }
      case ServerMsg.PRESENCE_JOIN:
      case ServerMsg.PRESENCE_UPDATE: {
        trip.applyPresence(frame.data as never)
        break
      }
      case ServerMsg.PRESENCE_LEAVE: {
        trip.removePresence(String((frame.data as { client_id?: string }).client_id ?? ''))
        break
      }
      case ServerMsg.ERROR: {
        reportServerError(String(frame.message ?? ''), String(frame.hint ?? ''))
        break
      }
      case 'pong': {
        if (pongTimer) {
          clearTimeout(pongTimer)
          pongTimer = null
        }
        break
      }
      default:
        break
    }
  }

  return {
    status,
    lastError,
    fatalError,
    connect,
    disconnect,
    sendOp,
    sendPresence,
    /** 乐观写被拒且无权威回数组时，重取快照把本地收敛回服务端真相——统一回滚出口。 */
    resync: requestResync,
    reconnectForce,
  }
})

if (import.meta.hot) {
  acceptHMRUpdate(useSocketStore, import.meta.hot)
}
