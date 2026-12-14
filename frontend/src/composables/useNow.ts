import { onScopeDispose, readonly, ref } from 'vue'

/**
 * 共享时钟：倒计时与「当前时刻」游标共用同节奏定时器。
 * 切到后台自动停表，切回前台立刻校时续跑，避免后台标签白烧 CPU 与电量。
 */
interface Clock {
  now: { value: number }
  timer: ReturnType<typeof setInterval> | null
  intervalMs: number
  subscribers: number
}

const clocks = new Map<number, Clock>()
let visBound = false

function startClock(clock: Clock) {
  if (clock.timer !== null) return
  if (typeof document !== 'undefined' && document.hidden) return
  clock.timer = setInterval(() => {
    clock.now.value = Date.now()
  }, clock.intervalMs)
}

function stopClock(clock: Clock) {
  if (clock.timer === null) return
  clearInterval(clock.timer)
  clock.timer = null
}

function ensureVisibilityHook() {
  if (visBound || typeof document === 'undefined') return
  visBound = true
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      for (const clock of clocks.values()) stopClock(clock)
    } else {
      const t = Date.now()
      for (const clock of clocks.values()) {
        clock.now.value = t
        startClock(clock)
      }
    }
  })
}

export function useNow(intervalMs = 1000) {
  ensureVisibilityHook()
  let clock = clocks.get(intervalMs)
  if (!clock) {
    clock = {
      now: ref(Date.now()),
      timer: null,
      intervalMs,
      subscribers: 0,
    }
    clocks.set(intervalMs, clock)
    startClock(clock)
  }
  clock.subscribers += 1
  const bound = clock
  onScopeDispose(() => {
    bound.subscribers -= 1
    if (bound.subscribers <= 0) {
      stopClock(bound)
      clocks.delete(intervalMs)
    }
  })
  return readonly(clock.now)
}
