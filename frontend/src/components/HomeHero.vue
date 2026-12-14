<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import {
  Archive,
  CalendarDays,
  Check,
  CheckCheck,
  ChevronRight,
  Clock,
  Copy,
  Ellipsis,
  Link2,
  ListChecks,
  MapPin,
  RotateCcw,
  Users,
  Wallet,
  X,
} from '@/components/icons'
import RouteArt from '@/components/RouteArt.vue'
import type { TripStatus, TripSummary } from '@/types/domain'
import { summaryCover } from '@/utils/builtinCovers'
import { formatMoney } from '@/utils/money'
import {
  countdownOf,
  formatDateRange,
  needsWrapUp,
  parseDateOnly,
  phaseOf,
} from '@/utils/tripstatus'
import { formatAgo } from '@/utils/time'
import { safeImgUrl } from '@/utils/uuid'

/**
 * 首页精选旅程 Hero 卡（Airbnb 杂志编辑版 · 左图右文一体装帧）：
 * - 封面与编辑信息区融合为同一张纯白画廊大卡，彻底告别「图条分离」与「空壳焦虑」；
 * - 补齐与 TripCard 对等的完整 `...` 管理菜单与「复制链接」主协同动作，
 *   确保单行程场景下分享、标记完成、归档、移除一个不缺；
 * - 仅在 3 天内出发且页面前台可见时启 1s 倒计时，其余时间零秒级定时器开销。
 */
const props = defineProps<{ trip: TripSummary }>()

const emit = defineEmits<{
  open: []
  finish: []
  status: [TripStatus]
  hide: []
  copy: []
}>()

const countdown = computed(() => countdownOf(props.trip.start_date, props.trip.end_date))
const range = computed(() => formatDateRange(props.trip.start_date, props.trip.end_date))
const cover = computed(() => safeImgUrl(summaryCover(props.trip)))
const wrapUp = computed(() =>
  needsWrapUp(props.trip.status, phaseOf(props.trip.start_date, props.trip.end_date)),
)

const subtitleLine = computed(() => {
  const parts: string[] = []
  if (range.value) parts.push(range.value)
  else parts.push('日期未定')
  if (props.trip.day_count) parts.push(`${props.trip.day_count} 天`)
  return parts.join(' · ')
})

const updatedLabel = computed(() => {
  const upd = formatAgo(props.trip.updated_at)
  return upd ? `最近编辑 ${upd}` : '刚刚创建'
})

const checklistStat = computed(() => {
  const { checklist_done, checklist_total } = props.trip
  if (!checklist_total) return { value: '未建清单', muted: true, done: false }
  const all = checklist_done >= checklist_total
  return {
    value: `${checklist_done}/${checklist_total} 已备好`,
    muted: false,
    done: all,
  }
})

const moneyStat = computed(() => {
  const { budget_cents, spent_cents } = props.trip
  if (budget_cents) {
    return {
      value: `${formatMoney(spent_cents)} / ${formatMoney(budget_cents)}`,
      muted: false,
    }
  }
  if (spent_cents) {
    return {
      value: `已记 ${formatMoney(spent_cents)}`,
      muted: false,
    }
  }
  return { value: '暂未记账', muted: true }
})

const placeStat = computed(() => {
  const n = props.trip.place_count
  if (!n) return { value: '暂未选点', muted: true }
  return { value: `${n} 个地点`, muted: false }
})

const companionStat = computed(() => {
  const n = props.trip.companion_count || 1
  return n === 1 ? '1 人规划' : `${n} 位同行`
})

const gentleTip = computed(() => {
  if (!props.trip.place_count) return '进入行程后可通过搜索、发现或地图选点快速添加地点'
  if (!props.trip.checklist_total && !props.trip.budget_cents && !props.trip.spent_cents) {
    return '行程内支持生成行前清单与多人 AA 记账，链接分享即可共同编辑'
  }
  return ''
})

/* ---------- 3 天内实时倒计时 ---------- */

const needsLiveTick = computed(() => {
  const cd = countdown.value
  return cd.phase === 'upcoming' && cd.days !== null && cd.days <= 3
})

const nowMs = ref(Date.now())
let tickTimer: ReturnType<typeof setInterval> | null = null

function syncTimer(active: boolean) {
  if (tickTimer !== null) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  if (!active) return
  nowMs.value = Date.now()
  tickTimer = setInterval(() => {
    if (!document.hidden) nowMs.value = Date.now()
  }, 1000)
}

watch(needsLiveTick, syncTimer, { immediate: true })
onBeforeUnmount(() => syncTimer(false))

const liveCountdown = computed(() => {
  if (!needsLiveTick.value) return ''
  const start = parseDateOnly(props.trip.start_date)
  if (!start) return ''
  const left = Math.floor((start.getTime() - nowMs.value) / 1000)
  if (left <= 0) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const d = Math.floor(left / 86400)
  const rest = left - d * 86400
  const hms = `${pad(Math.floor(rest / 3600))}:${pad(Math.floor(rest / 60) % 60)}:${pad(rest % 60)}`
  return d ? `${d} 天 ${hms}` : hms
})

/* ---------- 复制按钮瞬时回执 ---------- */

const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null

function onCopyClick() {
  emit('copy')
  copied.value = true
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    copied.value = false
    copyTimer = null
  }, 1600)
}

/* ---------- 操作菜单（与 TripCard 对齐） ---------- */

const menuOpen = ref(false)
const menuEl = ref<HTMLElement | null>(null)
const triggerEl = ref<HTMLElement | null>(null)
const menuPos = ref({ top: 0, left: 0 })
const MENU_W = 168
const MENU_ITEM_H = 34
const MENU_PAD = 16

const menuItems = computed(() => {
  const status = props.trip.status ?? 'planning'
  const list: { key: string; label: string; icon: typeof Archive; onClick: () => void; danger?: boolean }[] = []
  if (status === 'planning') {
    list.push({ key: 'finish', label: '标记为已完成', icon: CheckCheck, onClick: () => emit('status', 'finished') })
  } else {
    list.push({ key: 'reopen', label: '恢复为规划中', icon: RotateCcw, onClick: () => emit('status', 'planning') })
  }
  if (status !== 'archived') {
    list.push({ key: 'archive', label: '归档', icon: Archive, onClick: () => emit('status', 'archived') })
  }
  list.push({ key: 'copy', label: '复制分享链接', icon: Copy, onClick: () => onCopyClick() })
  list.push({ key: 'hide', label: '从首页移除', icon: X, onClick: () => emit('hide'), danger: true })
  return list
})

function closeMenu() {
  menuOpen.value = false
  document.removeEventListener('pointerdown', onOutside, true)
  document.removeEventListener('keydown', onKey, true)
  window.removeEventListener('scroll', closeMenu, true)
  window.removeEventListener('resize', closeMenu)
}

function onOutside(evt: Event) {
  const el = evt.target as Node | null
  if (el && (menuEl.value?.contains(el) || triggerEl.value?.contains(el))) return
  closeMenu()
}

function onKey(evt: KeyboardEvent) {
  if (evt.key === 'Escape') closeMenu()
}

function openMenu(evt: MouseEvent) {
  const rect = (evt.currentTarget as HTMLElement).getBoundingClientRect()
  const h = MENU_ITEM_H * menuItems.value.length + MENU_PAD
  const below = rect.bottom + 6
  menuPos.value = {
    top: below + h > window.innerHeight ? Math.max(8, rect.top - 6 - h) : below,
    left: Math.max(8, Math.min(rect.right - MENU_W, window.innerWidth - MENU_W - 8)),
  }
  menuOpen.value = true
  document.addEventListener('pointerdown', onOutside, true)
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('scroll', closeMenu, true)
  window.addEventListener('resize', closeMenu)
}

function pick(item: { onClick: () => void }) {
  closeMenu()
  item.onClick()
}

onBeforeUnmount(() => {
  closeMenu()
  if (copyTimer) clearTimeout(copyTimer)
})
</script>

<template>
  <article class="hero card">
    <RouterLink
      class="hero__media"
      :class="{ 'hero__media--nophoto': !cover }"
      :to="{ name: 'trip', params: { tripId: trip.id } }"
    >
      <img
        v-if="cover"
        class="hero__img"
        :src="cover"
        :alt="`${trip.title || '未命名行程'}的封面`"
        decoding="async"
        fetchpriority="high"
        referrerpolicy="no-referrer"
      />
      <div v-else class="hero__fallback" aria-hidden="true">
        <RouteArt />
      </div>

      <div class="hero__pills">
        <span class="hero__badge">{{ trip.city || '目的地待定' }}</span>
        <span
          v-if="liveCountdown || countdown.label"
          class="hero__status tiny"
          :class="`hero__status--${countdown.tone}`"
        >
          {{ liveCountdown ? `距出发 ${liveCountdown}` : countdown.label }}
        </span>
      </div>
    </RouterLink>

    <div class="hero__content">
      <div class="hero__eyebrow">
        <span class="hero__ago tiny">
          <Clock class="ic" :size="12" />
          {{ updatedLabel }}
        </span>
        <button
          ref="triggerEl"
          class="iconbtn hero__more"
          type="button"
          title="更多操作"
          aria-label="更多操作"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          @click="menuOpen ? closeMenu() : openMenu($event)"
        >
          <Ellipsis :size="16" />
        </button>
      </div>

      <div class="hero__heading">
        <h2 class="hero__title">
          <RouterLink class="hero__title-link" :to="{ name: 'trip', params: { tripId: trip.id } }">
            {{ trip.title || '未命名行程' }}
          </RouterLink>
        </h2>
        <p class="hero__sub">
          <CalendarDays class="ic" :size="13" />
          <span>{{ subtitleLine }}</span>
        </p>
      </div>

      <div class="hero__stats">
        <div class="stat">
          <span class="stat__k tiny"><Users class="ic" :size="12" /> 旅伴</span>
          <span class="stat__v">{{ companionStat }}</span>
        </div>
        <div class="stat">
          <span class="stat__k tiny"><MapPin class="ic" :size="12" /> 地点</span>
          <span class="stat__v" :class="{ 'stat__v--muted': placeStat.muted }">
            {{ placeStat.value }}
          </span>
        </div>
        <div class="stat">
          <span class="stat__k tiny"><ListChecks class="ic" :size="12" /> 清单</span>
          <span
            class="stat__v"
            :class="{ 'stat__v--muted': checklistStat.muted, 'stat__v--ok': checklistStat.done }"
          >
            {{ checklistStat.value }}
          </span>
        </div>
        <div class="stat">
          <span class="stat__k tiny"><Wallet class="ic" :size="12" /> 费用</span>
          <span class="stat__v" :class="{ 'stat__v--muted': moneyStat.muted }" :title="moneyStat.value">
            {{ moneyStat.value }}
          </span>
        </div>
      </div>

      <p v-if="gentleTip" class="hero__tip tiny">{{ gentleTip }}</p>

      <div class="hero__actions">
        <button class="btn btn--primary hero__open" type="button" @click="emit('open')">
          打开行程 <ChevronRight class="ic" :size="15" />
        </button>
        <button class="btn hero__copy" type="button" @click="onCopyClick">
          <Check v-if="copied" class="ic" :size="14" />
          <Link2 v-else class="ic" :size="14" />
          {{ copied ? '已复制' : '复制链接' }}
        </button>
        <button v-if="wrapUp" class="btn btn--ghost btn--sm hero__finish" type="button" @click="emit('finish')">
          <CheckCheck class="ic" :size="13" /> 标记完成
        </button>
      </div>
    </div>

    <Teleport to="body">
      <div
        v-if="menuOpen"
        ref="menuEl"
        class="hero__menu card"
        role="menu"
        :style="{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }"
      >
        <button
          v-for="item in menuItems"
          :key="item.key"
          class="hero__menu-item"
          :class="{ 'hero__menu-item--danger': item.danger }"
          type="button"
          role="menuitem"
          @click="pick(item)"
        >
          <component :is="item.icon" class="ic" :size="13" /> {{ item.label }}
        </button>
      </div>
    </Teleport>
  </article>
</template>

<style scoped>
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1.32fr) minmax(300px, 1fr);
  overflow: hidden;
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-md);
  transition:
    border-color var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}
.hero:hover {
  border-color: var(--hairline);
  box-shadow: var(--shadow-lg);
}

/* ---------- 左：高清画幅摄影区 ---------- */
.hero__media {
  position: relative;
  display: block;
  min-height: 296px;
  overflow: hidden;
  background: var(--surface-2);
  text-decoration: none;
}

.hero__img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.55s var(--ease-out);
}
.hero:hover .hero__img {
  transform: scale(1.03);
}

/* 顶部极轻微压暗，只负责兜住白字胶囊可读性，不污染下方风光主体 */
.hero__media::after {
  position: absolute;
  inset: 0 0 auto 0;
  height: 84px;
  content: '';
  pointer-events: none;
  background: linear-gradient(180deg, rgba(16, 18, 22, 0.38) 0%, transparent 100%);
}
.hero__media--nophoto::after {
  display: none;
}

.hero__media--nophoto {
  background: linear-gradient(145deg, var(--accent-soft) 0%, var(--surface) 60%, var(--surface-2) 100%);
}
.hero__fallback {
  position: absolute;
  inset: 0;
  color: var(--accent);
  opacity: 0.35;
}

.hero__pills {
  position: absolute;
  top: 14px;
  right: 14px;
  left: 14px;
  z-index: 1;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  pointer-events: none;
}

.hero__badge {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 12px;
  font-size: calc(12.5px * var(--fs-scale));
  font-weight: 600;
  color: #ffffff;
  background: rgba(18, 20, 24, 0.56);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
  border-radius: var(--radius-pill);
}
.hero__media--nophoto .hero__badge {
  color: var(--accent-strong);
  background: var(--surface);
  border: 1px solid var(--border);
}

.hero__status {
  display: inline-flex;
  align-items: center;
  height: 28px;
  padding: 0 12px;
  margin-left: auto;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: #ffffff;
  background: var(--photo-scrim);
  border-radius: var(--radius-pill);
}
.hero__status--soon {
  background: var(--photo-soon);
}
.hero__status--live {
  background: var(--photo-live);
}
.hero__status--past {
  background: var(--photo-past);
}

/* ---------- 右：杂志编辑信息区 ---------- */
.hero__content {
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  padding: 20px 24px 22px;
  background: var(--surface);
}

.hero__eyebrow {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.hero__ago {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  color: var(--text-3);
}

.hero__more {
  width: 30px;
  height: 30px;
  margin: -4px -6px -4px auto;
  border-radius: 50%;
}

.hero__heading {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hero__title {
  margin: 0;
  font-family: var(--font-display);
  font-size: clamp(22px, 2.5vw, 30px);
  font-weight: 700;
  line-height: 1.22;
  letter-spacing: var(--ls-display);
  color: var(--text);
}

.hero__title-link {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  color: inherit;
  text-decoration: none;
  transition: color var(--dur-fast) var(--ease);
}
.hero__title-link:hover {
  color: var(--accent);
}

.hero__sub {
  display: flex;
  gap: 6px;
  align-items: center;
  margin: 0;
  font-size: calc(13.5px * var(--fs-scale));
  color: var(--text-2);
}

/* 2×2 紧凑数据微格：每项在同一水平基线，告别「未填写」重复强调 */
.hero__stats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 9px 12px;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
}

.stat__k {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  font-size: calc(11.5px * var(--fs-scale));
  color: var(--text-3);
}

.stat__v {
  overflow: hidden;
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.stat__v--muted {
  font-weight: 500;
  color: var(--text-3);
}
.stat__v--ok {
  color: var(--ok);
}

.hero__tip {
  margin: -4px 0 0;
  color: var(--text-3);
  line-height: 1.5;
}

.hero__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-top: auto;
  padding-top: 2px;
}

.hero__open {
  padding: 9px 18px;
  border-radius: var(--radius-pill);
}

.hero__copy {
  padding: 8px 14px;
  border-radius: var(--radius-pill);
}

.hero__finish {
  margin-left: auto;
}

/* 弹出菜单 */
.hero__menu {
  position: fixed;
  z-index: var(--z-notice);
  display: flex;
  flex-direction: column;
  width: 168px;
  padding: 4px;
  box-shadow: var(--shadow-pop);
  animation: rise-in var(--dur) var(--ease-out) backwards;
}

.hero__menu-item {
  display: flex;
  gap: 7px;
  align-items: center;
  padding: 7px 9px;
  font-size: calc(13px * var(--fs-scale));
  color: var(--text);
  text-align: left;
  background: none;
  border: 0;
  border-radius: var(--radius-sm);
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
.hero__menu-item:hover {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.hero__menu-item .ic {
  color: var(--text-3);
}
.hero__menu-item--danger {
  color: var(--danger);
}
.hero__menu-item--danger .ic {
  color: var(--danger);
}

@media (max-width: 860px) {
  .hero {
    grid-template-columns: minmax(0, 1fr);
    border-radius: var(--radius-lg);
  }
  .hero__media {
    min-height: 196px;
    aspect-ratio: 16 / 9;
  }
  .hero__content {
    gap: 12px;
    padding: 16px 16px 18px;
  }
  .hero__open,
  .hero__copy {
    flex: 1 1 auto;
    justify-content: center;
  }
  .hero__menu {
    width: min(180px, calc(100vw - 16px));
  }
  .hero__menu-item {
    min-height: 40px;
    padding: 8px 9px;
  }
}
</style>
