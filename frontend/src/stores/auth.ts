import { acceptHMRUpdate, defineStore } from 'pinia'
import { ref } from 'vue'

import { apiFetch, postJson } from '@/utils/api'

export interface User {
  id: string
  name: string
}

export interface MyTrip {
  id: string
  title: string
  city: string
  last_seen: string
  place_count: number
  owned: number
}

/**
 * 可选账号态。游客仍完整支持分享链接协同；账号用于同步「我的行程」与个人偏好。
 * 内置并发去重与代际防旧覆写，避免多组件同时挂载重复打 /api/auth/me。
 */
export const useAuthStore = defineStore('auth', () => {
  const user = ref<User | null>(null)
  const loaded = ref(false)
  const busy = ref(false)
  const error = ref<{ message: string } | null>(null)

  let inFlightLoad: Promise<void> | null = null
  let authGen = 0

  async function load(force = false) {
    if (loaded.value && !force) return
    if (inFlightLoad && !force) return inFlightLoad
    const gen = ++authGen
    let task: Promise<void> | null = null
    task = (async () => {
      try {
        const res = await apiFetch<{ user: User | null }>('/api/auth/me')
        if (gen === authGen) user.value = res.user
      } catch {
        if (gen === authGen) user.value = null
      } finally {
        if (gen === authGen) loaded.value = true
        if (inFlightLoad === task) inFlightLoad = null
      }
    })()
    inFlightLoad = task
    return task
  }

  async function register(name: string, password: string) {
    busy.value = true
    error.value = null
    const gen = ++authGen
    try {
      const res = await apiFetch<{ user: User }>(
        '/api/auth/register',
        postJson({ name, password }),
      )
      if (gen === authGen) {
        user.value = res.user
        loaded.value = true
      }
    } catch (err) {
      error.value = { message: (err as Error).message }
      throw err
    } finally {
      busy.value = false
    }
  }

  async function login(name: string, password: string) {
    busy.value = true
    error.value = null
    const gen = ++authGen
    try {
      const res = await apiFetch<{ user: User }>('/api/auth/login', postJson({ name, password }))
      if (gen === authGen) {
        user.value = res.user
        loaded.value = true
      }
    } catch (err) {
      error.value = { message: (err as Error).message }
      throw err
    } finally {
      busy.value = false
    }
  }

  async function logout() {
    authGen += 1
    try {
      await apiFetch('/api/auth/logout', postJson({}))
    } catch {
      // 网络断开时本地依然清理会话视图，不抛出未捕获拒绝
    } finally {
      user.value = null
      loaded.value = true
    }
  }

  async function myTrips(): Promise<MyTrip[]> {
    return (await apiFetch<{ trips: MyTrip[] }>('/api/auth/trips')).trips
  }

  return { user, loaded, busy, error, load, register, login, logout, myTrips }
})

if (import.meta.hot) {
  acceptHMRUpdate(useAuthStore, import.meta.hot)
}
