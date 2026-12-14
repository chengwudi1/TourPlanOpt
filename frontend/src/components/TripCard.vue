<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'

import {
  Archive,
  CalendarDays,
  CheckCheck,
  ChevronRight,
  Clock,
  Copy,
  Ellipsis,
  ListChecks,
  MapPin,
  RotateCcw,
  Wallet,
  X,
} from '@/components/icons'
import type { TripStatus, TripSummary } from '@/types/domain'
import { summaryCover } from '@/utils/builtinCovers'
import { formatMoney } from '@/utils/money'
import { countdownOf, formatDateRange } from '@/utils/tripstatus'
import { formatAgo } from '@/utils/time'
import { safeImgUrl } from '@/utils/uuid'

/**
 * 首页行程画廊卡。`trip` 为 null 表示摘要还没回来，渲染成骨架避免首屏跳版。
 *
 * 整卡可点用 RouterLink：支持中键新开、右键复制链接；底部对齐（flex: 1 + margin-top: auto）
 * 保证同一行无论有没有标签，卡片底缘信息严格齐平。
 */
const props = defineProps<{ trip: TripSummary | null; tripId: string }>()

const emit = defineEmits<{
  status: [TripStatus]
  hide: []
  copy: []
}>()

const countdown = computed(() => countdownOf(props.trip?.start_date, props.trip?.end_date))
const range = computed(() => formatDateRange(props.trip?.start_date, props.trip?.end_date))
const cover = computed(() => (props.trip ? safeImgUrl(summaryCover(props.trip)) : ''))

const tags = computed(() => {
  const t = props.trip
  if (!t) return []
  const list: { icon: typeof CalendarDays; text: string }[] = []
  if (t.checklist_total) list.push({ icon: ListChecks, text: `清单 ${t.checklist_done}/${t.checklist_total}` })
  if (t.budget_cents) list.push({ icon: Wallet, text: `${formatMoney(t.spent_cents)} / ${formatMoney(t.budget_cents)}` })
  else if (t.spent_cents) list.push({ icon: Wallet, text: `已花 ${formatMoney(t.spent_cents)}` })
  return list
})

function meta(trip: TripSummary): string {
  const bits = [trip.city]
  if (trip.day_count) bits.push(`${trip.day_count} 天`)
  bits.push(trip.place_count ? `${trip.place_count} 个地点` : '暂未选点')
  return bits.filter(Boolean).join(' · ')
}

/* ---------- 菜单 ---------- */

const menuOpen = ref(false)
const menuEl = ref<HTMLElement | null>(null)
const triggerEl = ref<HTMLElement | null>(null)
const menuPos = ref({ top: 0, left: 0 })
const MENU_W = 168
const MENU_ITEM_H = 34
const MENU_PAD = 16

const items = computed(() => {
  const status = props.trip?.status ?? 'planning'
  const list: { key: string; label: string; icon: typeof Archive; onClick: () => void; danger?: boolean }[] = []
  if (status === 'planning') {
    list.push({ key: 'finish', label: '标记为已完成', icon: CheckCheck, onClick: () => emit('status', 'finished') })
  } else {
    list.push({ key: 'reopen', label: '恢复为规划中', icon: RotateCcw, onClick: () => emit('status', 'planning') })
  }
  if (status !== 'archived') {
    list.push({ key: 'archive', label: '归档', icon: Archive, onClick: () => emit('status', 'archived') })
  }
  list.push({ key: 'copy', label: '复制分享链接', icon: Copy, onClick: () => emit('copy') })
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
  const h = MENU_ITEM_H * items.value.length + MENU_PAD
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

onBeforeUnmount(closeMenu)
</script>

<template>
  <article class="tripcard card">
    <RouterLink class="tripcard__hit" :to="{ name: 'trip', params: { tripId } }">
      <div class="tripcard__cover" :class="{ 'tripcard__cover--photo': cover }">
        <img
          v-if="cover"
          :src="cover"
          :alt="`${trip?.title || '未命名行程'}的封面`"
          loading="lazy"
          decoding="async"
          referrerpolicy="no-referrer"
        />
        <svg v-else class="tripcard__art" viewBox="0 0 120 56" aria-hidden="true">
          <path
            d="M8 42C22 42 24 16 40 16s18 24 32 24 14-18 28-18"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-dasharray="1 6"
          />
          <circle cx="8" cy="42" r="3" fill="currentColor" />
          <circle cx="100" cy="26" r="3" fill="currentColor" />
        </svg>
        <span v-if="!trip" class="skeleton tripcard__skeleton" />

        <span
          v-if="trip && countdown.label"
          class="tripcard__count"
          :class="`tripcard__count--${countdown.tone}`"
        >{{ countdown.label }}</span>
      </div>

      <div class="tripcard__body">
        <h3 class="tripcard__title">{{ trip ? trip.title || '未命名行程' : '载入中…' }}</h3>
        <p class="tiny muted tripcard__meta">
          <MapPin class="ic" :size="12" />
          {{ trip ? meta(trip) : '　' }}
        </p>
        <div v-if="trip && (range || tags.length)" class="tripcard__tags">
          <span v-if="range" class="tripcard__tag"><CalendarDays class="ic" :size="11" /> {{ range }}</span>
          <span v-for="t in tags" :key="t.text" class="tripcard__tag">
            <component :is="t.icon" class="ic" :size="11" /> {{ t.text }}
          </span>
        </div>
        <p class="tiny tripcard__foot">
          <span class="tripcard__ago"><Clock class="ic" :size="12" /> {{ trip ? formatAgo(trip.updated_at) : '' }}</span>
          <span class="tripcard__go">打开 <ChevronRight class="ic" :size="13" /></span>
        </p>
      </div>
    </RouterLink>

    <button
      v-if="trip"
      ref="triggerEl"
      class="tripcard__more"
      type="button"
      aria-label="更多操作"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      @click="menuOpen ? closeMenu() : openMenu($event)"
    >
      <Ellipsis :size="15" />
    </button>

    <Teleport to="body">
      <div
        v-if="menuOpen"
        ref="menuEl"
        class="tripcard__menu card"
        role="menu"
        :style="{ top: `${menuPos.top}px`, left: `${menuPos.left}px` }"
      >
        <button
          v-for="item in items"
          :key="item.key"
          class="tripcard__menu-item"
          :class="{ 'tripcard__menu-item--danger': item.danger }"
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
.tripcard {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-lg);
  transition:
    border-color var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease),
    transform var(--dur) var(--ease);
}
.tripcard:hover {
  border-color: var(--hairline);
  box-shadow: var(--shadow-lg);
  transform: translateY(-2px);
}

.tripcard__hit {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  width: 100%;
  height: 100%;
  color: inherit;
  text-decoration: none;
  text-align: left;
}

.tripcard__cover {
  position: relative;
  display: grid;
  place-items: center;
  aspect-ratio: 16 / 10;
  overflow: hidden;
  color: var(--accent);
  background: linear-gradient(135deg, var(--accent-soft), var(--surface-2));
}

.tripcard__cover--photo {
  color: transparent;
  background: var(--surface-2);
}

.tripcard__cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.5s var(--ease-out);
}
.tripcard:hover .tripcard__cover img {
  transform: scale(1.04);
}

.tripcard__art {
  width: 68%;
  opacity: 0.45;
}

.tripcard__skeleton {
  position: absolute;
  inset: 0;
  border-radius: 0;
}

.tripcard__count {
  position: absolute;
  top: 10px;
  left: 10px;
  padding: 2px 9px;
  font-size: var(--t-micro);
  font-weight: 600;
  line-height: 1.6;
  color: #ffffff;
  background: var(--photo-scrim);
  border-radius: var(--radius-pill);
}
.tripcard__count--soon {
  background: var(--photo-soon);
}
.tripcard__count--live {
  background: var(--photo-live);
}
.tripcard__count--past {
  background: var(--photo-past);
}

.tripcard__body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 5px;
  padding: 13px 15px 14px;
}

.tripcard__title {
  overflow: hidden;
  font-size: calc(15.5px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tripcard__meta {
  display: flex;
  gap: 4px;
  align-items: center;
  margin: 0;
  overflow: hidden;
  color: var(--text-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tripcard__tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 2px;
}
.tripcard__tag {
  display: inline-flex;
  gap: 3px;
  align-items: center;
  padding: 2px 8px;
  font-size: var(--t-micro);
  color: var(--text-2);
  background: var(--surface-2);
  border-radius: var(--radius-pill);
}

.tripcard__foot {
  display: flex;
  align-items: center;
  margin: auto 0 0;
  padding-top: 8px;
  color: var(--text-3);
}

.tripcard__ago {
  display: inline-flex;
  gap: 4px;
  align-items: center;
}

.tripcard__go {
  display: inline-flex;
  gap: 1px;
  align-items: center;
  margin-left: auto;
  font-weight: 600;
  color: var(--accent);
  opacity: 0;
  transform: translateX(-4px);
  transition:
    opacity var(--dur) var(--ease),
    transform var(--dur) var(--ease);
}

.tripcard__hit:hover .tripcard__go,
.tripcard__hit:focus-visible .tripcard__go {
  opacity: 1;
  transform: none;
}

.tripcard__more {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: var(--z-pop);
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  color: #ffffff;
  background: rgba(18, 20, 24, 0.56);
  border: 0;
  border-radius: 50%;
  transition:
    background var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}
.tripcard__more:hover {
  background: rgba(18, 20, 24, 0.78);
}
.tripcard__more:active {
  transform: scale(0.92);
}

.tripcard__menu {
  position: fixed;
  z-index: var(--z-notice);
  display: flex;
  flex-direction: column;
  width: 168px;
  padding: 4px;
  box-shadow: var(--shadow-pop);
  animation: rise-in var(--dur) var(--ease-out) backwards;
}

.tripcard__menu-item {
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
.tripcard__menu-item:hover {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.tripcard__menu-item .ic {
  color: var(--text-3);
}
.tripcard__menu-item--danger {
  color: var(--danger);
}
.tripcard__menu-item--danger .ic {
  color: var(--danger);
}

@media (hover: none) {
  .tripcard__go {
    opacity: 1;
    transform: none;
  }
  .tripcard:hover {
    transform: none;
  }
  .tripcard:hover .tripcard__cover img {
    transform: none;
  }
}

@media (max-width: 860px) {
  .tripcard__more {
    width: 32px;
    height: 32px;
  }
  .tripcard__menu {
    width: min(180px, calc(100vw - 16px));
  }
  .tripcard__menu-item {
    min-height: 40px;
    padding: 8px 9px;
  }
}
</style>
