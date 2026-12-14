<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import AppModal from '@/components/AppModal.vue'
import HomeHero from '@/components/HomeHero.vue'
import NoticeBar from '@/components/NoticeBar.vue'
import PhotoBackdrop from '@/components/PhotoBackdrop.vue'
import TripCard from '@/components/TripCard.vue'

const CreateTripDialog = defineAsyncComponent(() => import('@/components/CreateTripDialog.vue'))
import {
  ArrowRight,
  CalendarClock,
  CheckCheck,
  CircleHelp,
  Compass,
  Link2,
  LogIn,
  Plus,
  Route,
  Search,
  Settings,
  X,
  Zap,
} from '@/components/icons'
import { useCopy } from '@/composables/useCopy'
import {
  hideTrip,
  hiddenRev,
  pruneRecentTrips,
  readHiddenTrips,
  readRecentTrips,
  recordRecentTrip,
  type RecentTrip,
} from '@/composables/useRecentTrips'
import { useAuthStore, type MyTrip } from '@/stores/auth'
import { useDialogStore } from '@/stores/dialog'
import { useFeedbackStore } from '@/stores/feedback'
import { useSettingsStore } from '@/stores/settings'
import type { TripStatus, TripSummary } from '@/types/domain'
import { apiFetch } from '@/utils/api'
import { tripUrl } from '@/utils/shareUrl'
import { formatMoney } from '@/utils/money'
import { HOME_TABS, type Countdown, countdownOf, formatDateRange, needsWrapUp, phaseOf } from '@/utils/tripstatus'

/**
 * 首页＝暖白画廊仪表盘：极简顶部状态页签 + 行动看板 + 编辑风精装焦点卡 + 行程网格。
 *
 * 数据来源两份合并：本地「最近打开」（匿名唯一来源）与服务端 `GET /api/auth/trips`
 * （登录后才有），内容一律走只读 `GET /api/trips/summary` 批量拉取，避免污染最近访问顺序。
 */
const router = useRouter()
const route = useRoute()
const auth = useAuthStore()
const feedback = useFeedbackStore()
const dialog = useDialogStore()
const settings = useSettingsStore()
const copy = useCopy()

interface HomeTrip {
  id: string
  openedAt: string
  summary: TripSummary | null
}

const recent = ref<RecentTrip[]>([])
const hidden = ref<string[]>([])
const serverTrips = ref<MyTrip[]>([])
const summaries = ref<Record<string, TripSummary>>({})
const summaryError = ref('')
const loading = ref(true)
const tab = ref<TripStatus>('planning')

const showCreate = ref(false)
const showGuide = ref(false)

const backdropMode = computed(() => settings.prefs.backdrop)
const showBackdrop = computed(() => backdropMode.value !== 'solid')
const showJoinLink = ref(false)
const rawJoinLink = ref('')

const backend = ref<{ ok: boolean; detail: string }>({ ok: true, detail: '' })

async function checkBackend() {
  try {
    const data = await apiFetch<{ version: string; uptime_s: number }>('/api/health')
    backend.value = { ok: true, detail: `v${data.version}` }
  } catch (err) {
    backend.value = { ok: false, detail: String(err) }
  }
}

const merged = computed<HomeTrip[]>(() => {
  const openedAt = new Map<string, string>()
  for (const r of recent.value) openedAt.set(r.id, r.openedAt)
  for (const t of serverTrips.value) {
    const prev = openedAt.get(t.id)
    if (!prev || t.last_seen > prev) openedAt.set(t.id, t.last_seen)
  }
  const drop = new Set(hidden.value)
  return Array.from(openedAt.entries())
    .filter(([id]) => !drop.has(id))
    .map(([id, at]) => ({ id, openedAt: at, summary: summaries.value[id] ?? null }))
    .sort((a, b) => (Date.parse(b.openedAt) || 0) - (Date.parse(a.openedAt) || 0))
})

const trips = computed(() => merged.value)

function statusOf(t: HomeTrip): TripStatus {
  return t.summary?.status ?? 'planning'
}

const counts = computed(() => {
  const c: Record<TripStatus, number> = { planning: 0, finished: 0, archived: 0 }
  for (const t of merged.value) c[statusOf(t)] += 1
  return c
})

const inTab = computed(() => merged.value.filter((t) => statusOf(t) === tab.value))

function daysOut(trip: TripSummary): number | null {
  return countdownOf(trip.start_date, trip.end_date).days
}

function byDeparture(a: TripSummary, b: TripSummary): number {
  const dates = (a.start_date ?? '').localeCompare(b.start_date ?? '')
  if (dates) return dates
  return (b.updated_at ?? '').localeCompare(a.updated_at ?? '')
}

/**
 * 焦点卡只属于「规划中」档：14 天内出发优先，其次最近有地点内容的，再退回最新一条。
 */
const hero = computed<TripSummary | null>(() => {
  if (tab.value !== 'planning') return null
  const ready = inTab.value.flatMap((t) => (t.summary ? [t.summary] : []))
  const soon = ready
    .filter((s) => phaseOf(s.start_date, s.end_date) === 'upcoming' && (daysOut(s) ?? 99) <= 14)
    .sort(byDeparture)
  return soon[0] ?? ready.find((s) => s.place_count > 0) ?? ready[0] ?? null
})
const grid = computed(() => inTab.value.filter((t) => t.summary?.id !== hero.value?.id))

interface BoardRow {
  trip: TripSummary
  cd: Countdown
  range: string
  money: string
  readiness: string
}

function toRow(trip: TripSummary): BoardRow {
  const checklist = trip.checklist_total ? `清单 ${trip.checklist_done}/${trip.checklist_total}` : '未建清单'
  return {
    trip,
    cd: countdownOf(trip.start_date, trip.end_date),
    range: formatDateRange(trip.start_date, trip.end_date) || '日期未定',
    money: trip.budget_cents
      ? `${formatMoney(trip.spent_cents)} / ${formatMoney(trip.budget_cents)}`
      : trip.spent_cents
        ? `已花 ${formatMoney(trip.spent_cents)}`
        : '未设预算',
    readiness: checklist,
  }
}

const upcomingRest = computed<TripSummary[]>(() => {
  if (tab.value !== 'planning') return []
  return inTab.value
    .map((t) => t.summary)
    .filter(
      (s): s is TripSummary =>
        !!s && s.id !== hero.value?.id && phaseOf(s.start_date, s.end_date) === 'upcoming',
    )
    .sort(byDeparture)
})
const upcoming = computed(() => upcomingRest.value.slice(0, 3).map(toRow))

const wrapUps = computed<BoardRow[]>(() =>
  tab.value !== 'planning'
    ? []
    : merged.value
        .map((t) => t.summary)
        .filter((s): s is TripSummary => !!s && needsWrapUp(s.status, phaseOf(s.start_date, s.end_date)))
        .slice(0, 4)
        .map(toRow),
)

const pastedJoinId = computed(() => {
  const s = rawJoinLink.value.trim()
  const m = s.match(/\/trip\/([A-Za-z0-9]+)/)
  return (m ? m[1] : s).toUpperCase()
})

function submitJoinLink() {
  if (!pastedJoinId.value) return
  showJoinLink.value = false
  const id = pastedJoinId.value
  rawJoinLink.value = ''
  go(id)
}

function onJoinEnter(e: KeyboardEvent) {
  if (e.isComposing) return
  e.preventDefault()
  submitJoinLink()
}

let hydrateSeq = 0

async function hydrate() {
  const seq = ++hydrateSeq
  const ids = [...new Set([...recent.value.map((r) => r.id), ...serverTrips.value.map((t) => t.id)])].filter(
    (id) => !hidden.value.includes(id),
  )
  if (!ids.length) return
  const requestedSet = new Set(ids)
  summaryError.value = ''
  try {
    const res = await apiFetch<{ trips: TripSummary[] }>(`/api/trips/summary?ids=${encodeURIComponent(ids.join(','))}`)
    if (seq !== hydrateSeq) return
    const next: Record<string, TripSummary> = {}
    for (const s of res.trips) next[s.id] = s
    summaries.value = next
    if (ids.length <= 24) {
      const alive = new Set(res.trips.map((t) => t.id))
      const keep = new Set<string>(alive)
      for (const r of recent.value) {
        if (!requestedSet.has(r.id)) keep.add(r.id)
      }
      if (recent.value.some((r) => !keep.has(r.id))) recent.value = pruneRecentTrips(keep)
    }
  } catch (err) {
    if (seq === hydrateSeq) summaryError.value = err instanceof Error ? err.message : String(err)
  }
}

async function refresh() {
  recent.value = readRecentTrips()
  hidden.value = readHiddenTrips()
  try {
    await auth.load()
    serverTrips.value = auth.user ? await auth.myTrips().catch(() => [] as MyTrip[]) : []
    await hydrate()
  } finally {
    loading.value = false
  }
}

watch(hiddenRev, () => {
  hidden.value = readHiddenTrips()
  void hydrate()
})

function say(message: string) {
  feedback.show({ message })
}

function go(tripId: string) {
  recordRecentTrip(tripId)
  router.push({ name: 'trip', params: { tripId } })
}

function onCreated(tripId: string) {
  showCreate.value = false
  if (tripId) go(tripId)
}

function onTripCreated(tripId: string) {
  if (!tripId) return
  recordRecentTrip(tripId)
  void refresh()
}

/* ---------- 卡片菜单：状态、分享链接、从首页移除 ---------- */

const busy = ref<Record<string, boolean>>({})

const STATUS_RECEIPT: Record<TripStatus, string> = {
  planning: '已放回规划中',
  finished: '已标记为已完成',
  archived: '已归档',
}

function setStatus(tripId: string, next: TripStatus, receipt: string | null = STATUS_RECEIPT[next]) {
  const card = summaries.value[tripId]
  if (!card || card.status === next || busy.value[tripId]) return
  busy.value[tripId] = true
  summaries.value = { ...summaries.value, [tripId]: { ...card, status: next } }
  apiFetch(`/api/trips/${encodeURIComponent(tripId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: next }),
  })
    .then(() => {
      if (receipt) say(receipt)
    })
    .catch((err: Error) => {
      const cur = summaries.value[tripId] ?? card
      summaries.value = { ...summaries.value, [tripId]: { ...cur, status: card.status } }
      summaryError.value = err.message
    })
    .finally(() => {
      busy.value[tripId] = false
    })
}

async function copyLink(tripId: string) {
  const url = tripUrl(tripId)
  await copy(url, {
    receipt: '分享链接已复制，同行者打开即可共同编辑',
    fallbackTitle: '分享链接',
  })
}

async function removeFromHome(tripId: string) {
  const ok = await dialog.confirm({
    title: '从首页移除这段行程？',
    message:
      '仅影响当前设备的首页，行程本身与分享链接保持不变；再次打开该行程会重新出现在首页。',
    confirmLabel: '移除',
    danger: true,
  })
  if (!ok) return
  hidden.value = hideTrip(tripId)
  if (auth.user) {
    apiFetch(`/api/auth/trips/${encodeURIComponent(tripId)}`, { method: 'DELETE' }).catch(() => {
      /* 本地过滤已生效 */
    })
  }
  say('已从首页移除')
}

function finishAllWrapUps() {
  const rows = wrapUps.value
  for (const row of rows) setStatus(row.trip.id, 'finished', null)
  if (rows.length) say(`已将 ${rows.length} 段行程标记为完成`)
}

async function logout() {
  await auth.logout()
  await refresh()
}

onMounted(() => {
  checkBackend()
  refresh()
  if (route.query.create) {
    showCreate.value = true
    router.replace({ name: 'home' })
  }
})
</script>

<template>
  <div
    class="home"
    :class="{
      'home--backdrop': showBackdrop,
      [`home--${backdropMode}`]: true,
    }"
  >
    <PhotoBackdrop v-if="showBackdrop" :mode="backdropMode === 'vivid' ? 'vivid' : 'ambient'" />
    <header class="homebar">
      <div class="homebar__inner">
        <RouterLink class="homebar__brand" to="/">
          <span class="homebar__mark" aria-hidden="true">
            <Compass :size="15" />
          </span>
          <span>TourPlanOpt</span>
        </RouterLink>

        <div class="homebar__right">
          <button
            class="iconbtn"
            type="button"
            title="使用指南"
            aria-label="查看使用指南"
            @click="showGuide = true"
          >
            <CircleHelp :size="16" />
          </button>
          <button
            class="iconbtn"
            type="button"
            title="设置与偏好"
            aria-label="设置与偏好"
            @click="settings.show()"
          >
            <Settings :size="16" />
          </button>
          <template v-if="auth.user">
            <span class="homebar__who">
              <span class="homebar__avatar" :title="auth.user.name">{{ auth.user.name.slice(0, 1) }}</span>
              <span class="homebar__uname">{{ auth.user.name }}</span>
            </span>
            <button class="iconbtn" type="button" title="退出登录" aria-label="退出登录" @click="logout">
              <X :size="15" />
            </button>
          </template>
          <RouterLink v-else class="btn btn--sm homebar__auth" :to="{ name: 'login' }">
            <LogIn class="ic" :size="13" /> 登录
          </RouterLink>
          <button class="btn btn--sm btn--primary homebar__create" type="button" @click="showCreate = true">
            <Plus class="ic" :size="13" /> 新建行程
          </button>
        </div>
      </div>
    </header>

    <main class="home__wrap">
      <NoticeBar show-login-action class="reveal reveal--fade" />

      <div v-if="loading && !trips.length" class="home__loading" aria-label="正在加载行程" aria-busy="true">
        <div class="skeleton" style="height: 296px; border-radius: var(--radius-xl)" />
        <div class="sec__grid">
          <div v-for="i in 3" :key="i" class="skeleton" style="height: 240px; border-radius: var(--radius-lg)" />
        </div>
      </div>

      <template v-else-if="trips.length">
        <!-- 顶部画廊导航条：Airbnb 极简细线 Tabs + 分享链接快速加入 -->
        <div class="home__bar reveal reveal--fade" :style="{ '--base': '30ms' }">
          <nav class="hometabs" role="tablist" aria-label="行程状态">
            <button
              v-for="item in HOME_TABS"
              :key="item.key"
              class="hometabs__btn"
              :class="{ 'hometabs__btn--on': tab === item.key }"
              type="button"
              role="tab"
              :aria-selected="tab === item.key"
              @click="tab = item.key"
            >
              <span>{{ item.label }}</span>
              <span class="hometabs__n tiny">{{ counts[item.key] }}</span>
            </button>
          </nav>

          <button
            class="btn btn--sm btn--ghost home__joinbtn"
            :class="{ 'home__joinbtn--on': showJoinLink }"
            type="button"
            @click="showJoinLink = !showJoinLink"
          >
            <Link2 class="ic" :size="13" />
            <span>打开<span class="home__join-long">分享</span>链接</span>
          </button>
        </div>

        <form v-if="showJoinLink" class="joinbar card" @submit.prevent="submitJoinLink">
          <Link2 class="ic joinbar__ic" :size="15" />
          <input
            v-model="rawJoinLink"
            class="joinbar__input"
            type="text"
            placeholder="粘贴朋友发来的分享链接或行程 ID，直接进入协同编辑"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter="onJoinEnter"
          />
          <button class="btn btn--sm btn--primary" type="submit" :disabled="!pastedJoinId">
            打开 <ArrowRight class="ic" :size="13" />
          </button>
        </form>

        <!-- 行动看板：待收尾 & 即将出发 -->
        <section v-if="wrapUps.length" class="board board--warn card reveal" :style="{ '--base': '80ms' }">
          <div class="board__head">
            <h2 class="board__title"><CheckCheck class="ic" :size="14" /> 已结束，待收尾</h2>
            <button v-if="wrapUps.length > 1" class="btn btn--sm" type="button" @click="finishAllWrapUps">
              全部标记完成
            </button>
          </div>
          <ul class="board__list">
            <li v-for="row in wrapUps" :key="row.trip.id" class="board__item">
              <button class="board__row" type="button" @click="go(row.trip.id)">
                <span class="board__name">{{ row.trip.title || '未命名行程' }}</span>
                <span class="tiny muted board__meta">{{ row.range }} · {{ row.trip.place_count }} 个地点</span>
              </button>
              <button class="btn btn--sm btn--ghost" type="button" @click="setStatus(row.trip.id, 'finished')">
                标记完成
              </button>
            </li>
          </ul>
        </section>

        <section v-if="upcoming.length" class="board card reveal" :style="{ '--base': '110ms' }">
          <div class="board__head">
            <h2 class="board__title"><CalendarClock class="ic" :size="14" /> 接下来要走</h2>
            <span class="tiny muted">另有 {{ upcomingRest.length }} 段在排队</span>
          </div>
          <ul class="board__list">
            <li v-for="row in upcoming" :key="row.trip.id" class="board__item">
              <button class="board__row" type="button" @click="go(row.trip.id)">
                <span class="board__count" :class="`board__count--${row.cd.tone}`">{{ row.cd.label }}</span>
                <span class="board__name">{{ row.trip.title || '未命名行程' }}</span>
                <span class="tiny muted board__meta">{{ row.range }} · {{ row.readiness }} · {{ row.money }}</span>
              </button>
              <ArrowRight class="ic board__go" :size="14" />
            </li>
          </ul>
        </section>

        <!-- 焦点精选大卡 -->
        <HomeHero
          v-if="hero"
          :trip="hero"
          class="reveal reveal--lg"
          :style="{ '--base': '60ms' }"
          @open="go(hero.id)"
          @finish="setStatus(hero.id, 'finished')"
          @status="setStatus(hero.id, $event)"
          @hide="removeFromHome(hero.id)"
          @copy="copyLink(hero.id)"
        />

        <!-- 其余行程画廊网格 -->
        <section v-if="grid.length" class="sec">
          <div class="sec__head reveal reveal--fade" :style="{ '--base': '160ms' }">
            <h2>{{ hero ? '其余行程' : '行程列表' }}</h2>
            <span class="tiny muted">{{ grid.length }} 段</span>
          </div>
          <div class="sec__grid">
            <TripCard
              v-for="(t, i) in grid"
              :key="t.id"
              :trip="t.summary"
              :trip-id="t.id"
              class="reveal"
              :style="{ '--i': i > 6 ? 6 : i, '--base': '180ms' }"
              @status="setStatus(t.id, $event)"
              @hide="removeFromHome(t.id)"
              @copy="copyLink(t.id)"
            />
            <button
              v-if="tab === 'planning'"
              class="newcard reveal"
              type="button"
              :style="{ '--i': grid.length > 6 ? 7 : grid.length, '--base': '180ms' }"
              @click="showCreate = true"
            >
              <span class="newcard__plus"><Plus :size="18" /></span>
              <span class="newcard__label">再建一段行程</span>
              <span class="tiny muted">支持多人链接协同</span>
            </button>
          </div>
        </section>

        <!-- 单行程时下方自然衔接条：防止页面底部悬空，并保留快速新建/加入入口 -->
        <section v-else-if="hero" class="nextbar reveal reveal--fade" :style="{ '--base': '160ms' }">
          <div class="nextbar__text">
            <strong>准备下一段旅行，或加入同伴的行程？</strong>
            <span class="tiny muted">每一段行程都有独立分享链接，发给好友即可实时共编</span>
          </div>
          <div class="nextbar__acts">
            <button class="btn btn--sm" type="button" @click="showJoinLink = true">
              <Link2 class="ic" :size="13" /> 打开链接
            </button>
            <button class="btn btn--sm btn--primary" type="button" @click="showCreate = true">
              <Plus class="ic" :size="13" /> 新建一段行程
            </button>
          </div>
        </section>

        <!-- 当前分类为空（例如已完成 / 已归档暂无条目） -->
        <section v-else class="sec__empty card reveal reveal--fade">
          <p class="sec__empty-title">
            {{ tab === 'archived' ? '归档区暂无行程' : tab === 'finished' ? '暂无已完成的行程' : '暂无规划中的行程' }}
          </p>
          <p class="tiny muted">
            {{
              tab === 'archived'
                ? '行程结束后可先标记完成，再归档以保持首页清爽。'
                : tab === 'finished'
                  ? '旅途结束后在卡片菜单中选择「标记为已完成」，它会收藏在这里。'
                  : '创建一段新行程，或通过分享链接加入同行者的规划。'
            }}
          </p>
          <button
            v-if="tab === 'planning'"
            class="btn btn--sm btn--primary"
            type="button"
            @click="showCreate = true"
          >
            <Plus class="ic" :size="13" /> 新建行程
          </button>
          <button v-else class="btn btn--sm" type="button" @click="tab = 'planning'">
            回到规划中 ({{ counts.planning }})
          </button>
        </section>
      </template>

      <!-- 0 行程首次欢迎态 -->
      <template v-else-if="!loading && !trips.length">
        <section class="welcome card reveal reveal--lg" :style="{ '--base': '0ms' }">
          <div class="welcome__text">
            <span class="welcome__eyebrow tiny">多人协同旅行画册</span>
            <h1>把想去的地方，<br />变成走得完的行程</h1>
            <p class="muted">创建一个行程，把链接分享给同行的人。多人可同时添加地点，路线自动计算、时间线实时同步。</p>
            <div class="welcome__acts">
              <button class="btn btn--primary welcome__cta" type="button" @click="showCreate = true">
                <Plus class="ic" :size="15" /> 新建第一段行程
              </button>
              <button class="btn" type="button" @click="showJoinLink = !showJoinLink">
                <Link2 class="ic" :size="14" /> 已有分享链接？
              </button>
            </div>
          </div>
          <svg class="welcome__art" viewBox="0 0 240 132" aria-hidden="true">
            <path
              d="M16 112C50 112 56 36 94 36s42 68 78 68 34-48 52-48"
              fill="none"
              stroke="currentColor"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-dasharray="2 9"
            />
            <circle cx="16" cy="112" r="5" fill="currentColor" />
            <circle cx="94" cy="36" r="4" fill="currentColor" opacity="0.55" />
            <circle cx="172" cy="104" r="5" fill="currentColor" />
            <circle cx="224" cy="56" r="5" fill="currentColor" />
          </svg>
        </section>

        <form v-if="showJoinLink" class="joinbar card" @submit.prevent="submitJoinLink">
          <Link2 class="ic joinbar__ic" :size="15" />
          <input
            v-model="rawJoinLink"
            class="joinbar__input"
            type="text"
            placeholder="粘贴完整的分享链接或行程 ID"
            autocomplete="off"
            spellcheck="false"
            @keydown.enter="onJoinEnter"
          />
          <button class="btn btn--sm btn--primary" type="submit" :disabled="!pastedJoinId">
            打开 <ArrowRight class="ic" :size="13" />
          </button>
        </form>

        <section class="steps reveal reveal--fade" :style="{ '--base': '60ms' }">
          <div class="steps__item card">
            <span class="steps__no">1</span>
            <div>
              <h3 class="steps__title">创建行程</h3>
              <p class="steps__desc">只需填写标题，城市与天数可后续随时补充。</p>
            </div>
          </div>
          <div class="steps__item card">
            <span class="steps__no">2</span>
            <div>
              <h3 class="steps__title">分享链接</h3>
              <p class="steps__desc">同行者打开链接即可加入，无需注册账号。</p>
            </div>
          </div>
          <div class="steps__item card">
            <span class="steps__no">3</span>
            <div>
              <h3 class="steps__title">协同排线</h3>
              <p class="steps__desc">地点汇总后自动生成时间线，支持一键顺路优化。</p>
            </div>
          </div>
        </section>
      </template>

      <p v-if="summaryError" class="tiny home__note">
        {{ summaryError }}，行程内容加载失败。
        <button class="btn btn--sm btn--ghost" type="button" @click="hydrate">重试</button>
      </p>

      <!-- 仅在后端未连接时才出现诊断提示，服务正常时保持画布完全纯净 -->
      <section v-if="!backend.ok" class="home__foot card">
        <div class="home__foot-row">
          <span class="dot dot--pulse dot--warn" />
          <span class="tiny">后端服务暂时未响应，列表与实时协同暂不可用</span>
          <button class="btn btn--sm" type="button" @click="checkBackend">重新检测</button>
        </div>
        <details class="home__foot-tech">
          <summary class="tiny muted">开发者诊断详情</summary>
          <p class="tiny home__foot-hint">
            在 backend/ 目录执行 <code>uv run uvicorn app.main:app --reload</code>
          </p>
          <p class="tiny home__foot-hint mono">{{ backend.detail }}</p>
        </details>
      </section>
    </main>

    <button class="fab reveal reveal--pop" type="button" :style="{ '--base': '360ms' }" @click="showCreate = true">
      <Plus class="ic" :size="16" /> 新建行程
    </button>

    <AppModal
      v-if="showGuide"
      :autofocus="false"
      title="怎么使用 TourPlanOpt"
      sub="从定下目的地到一起出发，只需三步"
      @close="showGuide = false"
    >
      <div class="guide">
        <ol class="guide__list">
          <li>
            <span class="guide__ic"><Search :size="15" /></span>
            <div>
              <strong>快速收集想去的地方</strong>
              <p class="tiny muted">在行程中搜索地点，或打开「发现」挑热门景点与美食；在地图空白处右键（手机长按）也可直接落点。</p>
            </div>
          </li>
          <li>
            <span class="guide__ic"><Zap :size="15" /></span>
            <div>
              <strong>自动排程与顺路优化</strong>
              <p class="tiny muted">添加地点后自动推算路途耗时与时间线，可随时拖动调整或固定某站时刻，点击「顺路优化」减少折返。</p>
            </div>
          </li>
          <li>
            <span class="guide__ic"><Route :size="15" /></span>
            <div>
              <strong>一条链接多人实时共编</strong>
              <p class="tiny muted">复制行程分享链接发给同行者，无需登录即可同步增删景点、勾选行前清单、AA 记账和聊天。</p>
            </div>
          </li>
        </ol>
      </div>
    </AppModal>

    <CreateTripDialog v-if="showCreate" @created="onTripCreated" @done="onCreated" @cancel="showCreate = false" />
  </div>
</template>

<style scoped>
.home {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background:
    radial-gradient(ellipse 90% 320px at 50% 0%, color-mix(in srgb, var(--surface) 72%, transparent), transparent),
    var(--bg);
}

.home--backdrop {
  background: transparent;
}

.home--backdrop .homebar {
  border-bottom-color: var(--glass-border);
}

.home--backdrop .home__wrap {
  position: relative;
  z-index: 1;
}

/* 有动态背景时统一用高密度清透微磨砂融底，兼顾自然光影呼吸与正文可读性 */
.home.home--backdrop :deep(.card),
.home.home--backdrop :deep(.notice) {
  background: color-mix(in srgb, var(--surface) 88%, transparent);
  border-color: var(--glass-border);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  box-shadow: var(--shadow-sm), var(--edge);
}

.home.home--vivid :deep(.card),
.home.home--vivid :deep(.notice) {
  background: color-mix(in srgb, var(--surface) 91%, transparent);
  -webkit-backdrop-filter: blur(14px);
  backdrop-filter: blur(14px);
}

.home.home--backdrop :deep(.board--warn) {
  border-color: var(--warn-border);
}

.home.home--backdrop :deep(.hero) {
  box-shadow: var(--shadow-md), var(--edge);
}

.home.home--backdrop :deep(.hero__content) {
  background: transparent;
}

.home.home--backdrop :deep(.stat) {
  background: color-mix(in srgb, var(--surface-2) 78%, transparent);
}

.home--backdrop .home__bar {
  padding: 0 10px 0 6px;
  background: var(--glass);
  border: 1px solid var(--glass-border);
  border-radius: var(--radius-lg);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  box-shadow: var(--shadow-sm), var(--edge);
}

.home--backdrop .hometabs__btn {
  height: 44px;
}

.home--backdrop .hometabs__btn--on::after {
  bottom: 0;
}

.home--backdrop .sec__head {
  padding: 7px 14px;
  background: color-mix(in srgb, var(--surface) 84%, transparent);
  border: 1px solid var(--glass-border);
  border-radius: var(--radius);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  box-shadow: var(--shadow-sm);
}

.home--backdrop .nextbar,
.home--backdrop .newcard {
  background: color-mix(in srgb, var(--surface) 86%, transparent);
  border-color: color-mix(in srgb, var(--text) 18%, transparent);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
}

.home--backdrop .newcard:hover {
  background: var(--surface);
  border-color: var(--accent);
}

/* ---------- 顶栏：通栏细底线 + 内芯对齐主内容宽 ---------- */
.homebar {
  position: sticky;
  top: 0;
  z-index: var(--z-nav);
  flex: 0 0 var(--header-total-h);
  height: var(--header-total-h);
  padding: var(--sat) 24px 0;
  background: var(--glass);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}

.homebar__inner {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  max-width: 1120px;
  height: 100%;
  margin: 0 auto;
}

.homebar__brand {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  font-family: var(--font-display);
  font-size: calc(16px * var(--fs-scale));
  font-weight: 700;
  letter-spacing: var(--ls-tight);
  color: var(--text);
  text-decoration: none;
}

.homebar__mark {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  color: var(--accent-ink);
  background: var(--accent);
  border-radius: 50%;
}

.homebar__right {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-left: auto;
}

.homebar__auth {
  color: inherit;
  text-decoration: none;
}

.homebar__create {
  border-radius: var(--radius-pill);
  padding-inline: 14px;
}

.homebar__who {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text-2);
}

.homebar__avatar {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  font-size: calc(12px * var(--fs-scale));
  color: var(--accent-ink);
  font-weight: 700;
  background: var(--accent);
  border-radius: 50%;
}

/* ---------- 居中单栏画廊主体 ---------- */
.home__wrap {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 20px;
  width: 100%;
  max-width: 1168px;
  margin: 0 auto;
  padding: 24px 24px 48px;
}

/* ---------- 顶部状态页签栏（与 TripView.panebar 同源的细线指示语言） ---------- */
.home__bar {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--border);
}

.hometabs {
  display: flex;
  gap: 4px;
}

.hometabs__btn {
  position: relative;
  display: inline-flex;
  gap: 6px;
  align-items: center;
  height: 40px;
  padding: 0 12px;
  font-size: calc(14px * var(--fs-scale));
  font-weight: 500;
  color: var(--text-3);
  background: transparent;
  border: 0;
  white-space: nowrap;
  transition: color var(--dur-fast) var(--ease);
}

.hometabs__btn:hover:not(.hometabs__btn--on) {
  color: var(--text);
}

.hometabs__btn--on {
  font-weight: 700;
  color: var(--text);
}

.hometabs__btn--on::after {
  position: absolute;
  right: 8px;
  bottom: -1px;
  left: 8px;
  height: 2px;
  content: '';
  background: var(--accent);
  border-radius: 2px 2px 0 0;
}

.hometabs__n {
  padding: 1px 6px;
  font-size: calc(11px * var(--fs-scale));
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  background: var(--surface-2);
  border-radius: var(--radius-pill);
}

.hometabs__btn--on .hometabs__n {
  color: var(--accent-strong);
  background: var(--accent-soft);
}

.home__joinbtn {
  flex: 0 0 auto;
  color: var(--text-2);
  white-space: nowrap;
}
.home__joinbtn--on {
  color: var(--accent-strong);
  background: var(--accent-soft);
}

/* 快速加入分享链接条 */
.joinbar {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 10px 8px 14px;
  border-radius: var(--radius);
  --rise: 6px;
  animation: rise-in var(--dur) var(--ease-out) backwards;
}

.joinbar__ic {
  color: var(--text-3);
}

.joinbar__input {
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px 0;
  font-size: calc(13.5px * var(--fs-scale));
  background: transparent;
  border: 0;
  outline: none;
}

/* ---------- 行动看板 ---------- */
.board {
  padding: 14px 18px 8px;
  border-radius: var(--radius-lg);
}
.board__head {
  display: flex;
  gap: 8px;
  align-items: center;
}
.board__title {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
}
.board__head .muted {
  margin-left: auto;
}
.board--warn {
  border-color: var(--warn-border);
}
.board--warn .board__title .ic {
  color: var(--warn);
}

.board__list {
  display: flex;
  flex-direction: column;
  padding: 0;
  margin: 10px 0 0;
  list-style: none;
}
.board__item {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 9px 0;
  border-top: 1px dashed var(--border);
}
.board__row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
  padding: 0;
  text-align: left;
  background: none;
  border: 0;
}
.board__name {
  overflow: hidden;
  font-size: calc(14px * var(--fs-scale));
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board__meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board__count {
  align-self: flex-start;
  padding: 1px 8px;
  margin-bottom: 2px;
  font-size: var(--t-micro);
  font-weight: 600;
  color: var(--text-2);
  background: var(--surface-2);
  border-radius: var(--radius-pill);
}
.board__count--soon {
  color: var(--ember-deep-ink);
  background: var(--ember-deep);
}
.board__go {
  flex: 0 0 auto;
  color: var(--text-3);
  opacity: 0;
  transition:
    opacity var(--dur) var(--ease),
    transform var(--dur) var(--ease);
}
.board__item:hover .board__go {
  opacity: 1;
  transform: translateX(3px);
}
@media (hover: none) {
  .board__go {
    opacity: 1;
  }
  .board__item:hover .board__go {
    transform: none;
  }
}

/* ---------- 行程网格 ---------- */
.sec {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.sec__head {
  display: flex;
  gap: 8px;
  align-items: baseline;
}
.sec__head h2 {
  font-size: calc(16px * var(--fs-scale));
}
.sec__head .muted {
  margin-left: auto;
}

.sec__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 20px;
}

/* 单行程衔接行动条 */
.nextbar {
  display: flex;
  flex-wrap: wrap;
  gap: 14px 20px;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  background: color-mix(in srgb, var(--surface) 65%, transparent);
  border: 1.5px dashed var(--hairline);
  border-radius: var(--radius-lg);
}
.nextbar__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.nextbar__text strong {
  font-size: calc(14px * var(--fs-scale));
  color: var(--text);
}
.nextbar__acts {
  display: flex;
  gap: 8px;
  align-items: center;
}

.sec__empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  padding: 40px 24px;
  text-align: center;
  border-radius: var(--radius-lg);
}
.sec__empty-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: calc(16px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
}
.sec__empty p {
  margin: 0 0 6px;
}

/* 新建卡 */
.newcard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: center;
  justify-content: center;
  min-height: 220px;
  padding: 20px;
  color: var(--text-2);
  background: color-mix(in srgb, var(--surface) 65%, transparent);
  border: 1.5px dashed var(--hairline);
  border-radius: var(--radius-lg);
  transition:
    color var(--dur) var(--ease),
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    transform var(--dur) var(--ease);
}
.newcard:hover {
  color: var(--accent-strong);
  background: var(--surface);
  border-color: var(--accent);
  transform: translateY(-2px);
}
.newcard__plus {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: var(--surface-2);
  transition: background var(--dur) var(--ease), color var(--dur) var(--ease);
}
.newcard:hover .newcard__plus {
  color: var(--accent-ink);
  background: var(--accent);
}
.newcard__label {
  font-size: calc(14px * var(--fs-scale));
  font-weight: 600;
}

/* ---------- 首次欢迎态 ---------- */
.welcome {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) 240px;
  gap: 24px;
  align-items: center;
  padding: 36px 36px;
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-md);
}

.welcome__text {
  display: flex;
  flex-direction: column;
  gap: 12px;
  align-items: flex-start;
}
.welcome__eyebrow {
  padding: 3px 10px;
  font-weight: 600;
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-radius: var(--radius-pill);
}
.welcome__text h1 {
  font-size: clamp(24px, 3.4vw, 34px);
  line-height: 1.22;
}
.welcome__text p {
  margin: 0;
  max-width: 48ch;
  line-height: 1.65;
}
.welcome__acts {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 6px;
}
.welcome__cta {
  padding: 10px 20px;
  border-radius: var(--radius-pill);
}

.welcome__art {
  width: 100%;
  color: var(--accent);
  opacity: 0.55;
}

.steps {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}
.steps__item {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 18px 20px;
  border-radius: var(--radius-lg);
}
.steps__no {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-family: var(--font-display);
  font-size: calc(13px * var(--fs-scale));
  font-weight: 700;
}
.steps__title {
  margin: 0 0 4px;
  font-size: calc(14.5px * var(--fs-scale));
  font-weight: 700;
}
.steps__desc {
  margin: 0;
  font-size: calc(12.5px * var(--fs-scale));
  line-height: 1.55;
  color: var(--text-2);
}

/* ---------- 异常提示与加载 ---------- */
.home__note {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 10px 14px;
  color: var(--warn);
  background: var(--warn-soft);
  border: 1px solid var(--warn-border);
  border-radius: var(--radius);
}

.home__foot {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 16px;
  border-color: var(--warn-border);
}
.home__foot-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
.home__foot-row .btn {
  margin-left: auto;
}
.home__foot-hint {
  margin: 3px 0 0;
  color: var(--text-3);
}
.home__foot-tech summary {
  width: fit-content;
  cursor: pointer;
  list-style: none;
}
.home__foot-tech summary::-webkit-details-marker {
  display: none;
}

.home__loading {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

/* ---------- 指南弹层 ---------- */
.guide {
  padding: 6px 18px 20px;
}
.guide__list {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 0;
  margin: 0;
  list-style: none;
}
.guide__list li {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}
.guide__ic {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 32px;
  height: 32px;
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-radius: 50%;
}
.guide__list strong {
  display: block;
  margin-bottom: 2px;
  font-size: calc(14px * var(--fs-scale));
}
.guide__list p {
  margin: 0;
  line-height: 1.55;
}

/* ---------- 手机端 FAB ---------- */
.fab {
  position: fixed;
  right: 20px;
  bottom: calc(20px + var(--sab));
  z-index: var(--z-bar);
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 11px 20px;
  color: var(--accent-ink);
  font-weight: 600;
  background: var(--accent);
  border: 0;
  border-radius: var(--radius-pill);
  box-shadow: 0 8px 22px rgba(224, 40, 73, 0.34);
  transition:
    background var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}
.fab:hover {
  background: var(--accent-strong);
}
.fab:active {
  transform: scale(0.96);
}

@media (min-width: 861px) {
  .fab {
    display: none;
  }
}

@media (max-width: 900px) {
  .welcome {
    grid-template-columns: minmax(0, 1fr);
    padding: 24px 20px;
  }
  .welcome__art {
    display: none;
  }
  .steps {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (max-width: 860px) {
  .home__wrap {
    gap: 16px;
    padding: 16px 14px 80px;
  }
  .home__bar {
    gap: 6px;
  }
  .hometabs__btn {
    padding: 0 10px;
    font-size: calc(13.5px * var(--fs-scale));
  }
  .home__joinbtn {
    padding: 4px 8px;
  }
  .nextbar {
    padding: 14px 16px;
  }
  .nextbar__acts {
    width: 100%;
  }
  .nextbar__acts .btn {
    flex: 1 1 auto;
    justify-content: center;
  }
}

@media (max-width: 620px) {
  .homebar {
    padding: var(--sat) 14px 0;
  }
  .home--backdrop .home__bar {
    padding: 0 6px 0 4px;
  }
  .homebar__create,
  .homebar__uname,
  .home__join-long {
    display: none;
  }
}
</style>
