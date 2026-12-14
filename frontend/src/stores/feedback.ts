import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * 全站唯一的瞬时反馈通道（M26a）。
 * 统一在屏幕固定位置渲染通知，且自动清理被挤出旧通知的定时器。
 */

export type ToastKind = 'ok' | 'info' | 'danger'

export interface ToastAction {
  label: string
  run: () => void
}

export interface Toast {
  id: number
  kind: ToastKind
  message: string
  hint: string
  action: ToastAction | null
}

const MAX_TOASTS = 3
const OK_MS = 2600
const DANGER_MS = 9000

export const useFeedbackStore = defineStore('feedback', () => {
  const toasts = ref<Toast[]>([])
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  let seq = 0

  function clearTimer(id: number) {
    const timer = timers.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.delete(id)
    }
  }

  function dismiss(id: number) {
    clearTimer(id)
    toasts.value = toasts.value.filter((t) => t.id !== id)
  }

  /** 切换行程时清理尚未点掉的撤销条，避免把上一份行程的已删项误还回当前行程。 */
  function clearUndo() {
    const keep: Toast[] = []
    for (const t of toasts.value) {
      if (t.action?.label === '撤销') clearTimer(t.id)
      else keep.push(t)
    }
    toasts.value = keep
  }

  /** 回执一律不带焦点：抢焦点会把用户从正在输入的字段里拽出来。 */
  function show(input: {
    message: string
    kind?: ToastKind
    hint?: string
    action?: ToastAction
    durationMs?: number
  }): number {
    const id = ++seq
    const kind = input.kind ?? 'ok'
    // 挤出超限旧通知前同步清理其定时器，防止定时器与 Map 泄漏
    const excess = toasts.value.length - (MAX_TOASTS - 1)
    if (excess > 0) {
      for (const dropped of toasts.value.slice(0, excess)) clearTimer(dropped.id)
    }
    toasts.value = [
      ...toasts.value.slice(-(MAX_TOASTS - 1)),
      {
        id,
        kind,
        message: input.message,
        hint: input.hint ?? '',
        action: input.action ?? null,
      },
    ]
    const ms = input.durationMs ?? (kind === 'danger' ? DANGER_MS : OK_MS)
    if (ms > 0) timers.set(id, setTimeout(() => dismiss(id), ms))
    return id
  }

  return { toasts, show, dismiss, clearUndo }
})
