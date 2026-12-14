import { acceptHMRUpdate, defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { useAuthStore } from '@/stores/auth'
import { apiFetch, putJson } from '@/utils/api'
import {
  applyPrefs,
  dirtyPayload,
  readPrefs,
  readSynced,
  reconcile,
  resolveBasemapDark,
  resolveReduceMotion,
  resolveTheme,
  writePrefs,
  writeSynced,
  type Prefs,
  type ResolvedTheme,
  type SparsePrefs,
} from '@/utils/prefs'

/**
 * 个人偏好：主题、字号、动效、底图、桌面宠物挂件。
 * 亮/暗底色常量直写 meta[name="theme-color"]，避免调用 getComputedStyle 触发首屏同步回流。
 */

const SYNC_DEBOUNCE_MS = 300
const THEME_BG: Record<ResolvedTheme, string> = {
  light: '#F7F6F3',
  dark: '#0F1115',
}

export const useSettingsStore = defineStore('settings', () => {
  const prefs = ref<Prefs>(readPrefs())
  const syncing = ref(false)
  const open = ref(false)

  const darkMq = window.matchMedia('(prefers-color-scheme: dark)')
  const reduceMq = window.matchMedia('(prefers-reduced-motion: reduce)')
  const systemDark = ref(darkMq.matches)
  const systemReduce = ref(reduceMq.matches)
  darkMq.addEventListener('change', (e) => (systemDark.value = e.matches))
  reduceMq.addEventListener('change', (e) => (systemReduce.value = e.matches))

  const theme = computed<ResolvedTheme>(() => resolveTheme(prefs.value.theme, systemDark.value))
  const reduceMotion = computed(() => resolveReduceMotion(prefs.value.motion, systemReduce.value))
  /** 地图要不要换夜航底图。单一真源：MapPanel 只读这一项。 */
  const basemapDark = computed(() => resolveBasemapDark(prefs.value, theme.value))

  // ---------- 生效 ----------

  function apply(): void {
    applyPrefs(prefs.value, { systemDark: systemDark.value, systemReduce: systemReduce.value })
    writePrefs(prefs.value)
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', THEME_BG[theme.value])
  }

  // set() 总是替换整个对象引用，浅 watch 足够且省去深遍历开销
  watch([prefs, systemDark, systemReduce], apply, { immediate: true })

  function set<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
    if (prefs.value[key] === value) return
    prefs.value = { ...prefs.value, [key]: value }
  }

  function show(): void {
    open.value = true
  }

  function hide(): void {
    open.value = false
  }

  // ---------- 与账号对齐 ----------

  const auth = useAuthStore()
  let syncedFor: string | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  async function pushDirty(userId: string): Promise<void> {
    if (auth.user?.id !== userId) return
    const body = dirtyPayload(prefs.value, readSynced(userId))
    if (Object.keys(body).length === 0) return
    try {
      const res = await apiFetch<{ prefs: SparsePrefs }>('/api/auth/prefs', putJson(body))
      if (auth.user?.id === userId) writeSynced(userId, res.prefs)
    } catch (err) {
      console.warn('[settings] 偏好没存上，本机改动照样生效', err)
    }
  }

  async function pull(userId: string): Promise<void> {
    syncing.value = true
    try {
      const res = await apiFetch<{ prefs: SparsePrefs }>('/api/auth/prefs')
      // 响应返回期间若账号已登出或切号，绝不把旧账号偏好写进当前界面
      if (auth.user?.id !== userId) return
      const { prefs: merged, push } = reconcile(prefs.value, res.prefs, readSynced(userId))
      writeSynced(userId, { ...res.prefs, ...push })
      prefs.value = merged
      syncedFor = userId
      await pushDirty(userId)
    } catch (err) {
      console.warn('[settings] 没读到账号上的偏好，先用本机这份', err)
      if (auth.user?.id === userId) syncedFor = userId
    } finally {
      syncing.value = false
    }
  }

  watch(
    () => auth.user?.id ?? null,
    (userId) => {
      if (!userId) {
        // 登出后必须重置同步标记与防抖定时器，再登回同账号才能重新拉取云端偏好
        syncedFor = null
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        return
      }
      if (userId === syncedFor) return
      void pull(userId)
    },
    { immediate: true },
  )

  watch(prefs, () => {
    const userId = auth.user?.id
    if (!userId || userId !== syncedFor) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void pushDirty(userId)
    }, SYNC_DEBOUNCE_MS)
  })

  return { prefs, theme, reduceMotion, basemapDark, syncing, open, set, show, hide }
})

if (import.meta.hot) {
  acceptHMRUpdate(useSettingsStore, import.meta.hot)
}
