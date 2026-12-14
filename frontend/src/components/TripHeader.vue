<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

import type { Presence } from '@/types/domain'
import type { SocketStatus } from '@/stores/socket'
import {
  ArrowLeft,
  Copy,
  Ellipsis,
  ImageDown,
  ImagePlus,
  Link2,
  MapPin,
  MessageSquare,
  Pencil,
  Settings,
  ShieldCheck,
  Sparkles,
  User,
} from '@/components/icons'
import { useAmapHealth } from '@/composables/useAmapHealth'
import { useAssistantStore } from '@/stores/assistant'
import { useAuthStore } from '@/stores/auth'
import { useFeedbackStore } from '@/stores/feedback'
import { useSettingsStore } from '@/stores/settings'
import { useTripStore } from '@/stores/trip'
import { anchorMenu, type MenuPosition } from '@/utils/anchorMenu'
import { shareTripCard } from '@/utils/shareCard'
import { safeHexColor } from '@/utils/uuid'

const props = defineProps<{
  title: string
  city: string
  presence: Presence[]
  selfId: string
  status: SocketStatus
  chatUnread?: number
  opsUnread?: boolean
}>()

const emit = defineEmits<{
  share: []
  rename: []
  setCity: []
  cover: []
  copyText: []
  chat: []
  ledger: []
  goto: [placeId: string]
}>()

const auth = useAuthStore()
const store = useTripStore()
const settings = useSettingsStore()
const assistant = useAssistantStore()
const router = useRouter()
const feedback = useFeedbackStore()

const loginTo = computed(() => ({
  name: 'login' as const,
  query: store.trip ? { next: `/trip/${store.trip.id}` } : {},
}))

const {
  health: amapHealth,
  expanded: amapExpanded,
  toggle: toggleHealthPanel,
} = useAmapHealth()

function goBack() {
  if (window.history.state?.back) router.back()
  else router.push('/')
}

const sharing = ref(false)

async function shareImage() {
  if (!store.trip || sharing.value) return
  sharing.value = true
  try {
    const result = await shareTripCard(store.trip, store.currentPlaces)
    feedback.show({
      message: result === 'shared' ? '已调起系统分享' : '分享图已导出为图片文件',
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return
    feedback.show({
      kind: 'danger',
      message: '分享图生成失败',
      hint: '可以稍后重试，或改用复制协作链接',
    })
  } finally {
    sharing.value = false
  }
}

const chatBadge = computed(() =>
  (props.chatUnread ?? 0) > 9 ? '9+' : String(props.chatUnread ?? 0),
)

const initials = computed(() =>
  props.presence.map((p) => {
    const where = store.presenceWhere.get(p.client_id) ?? null
    const isSelf = p.client_id === props.selfId
    const whereText = where ? [where.dayLabel, where.placeName].filter(Boolean).join(' · ') : ''
    return {
      client_id: p.client_id,
      name: p.name,
      color: safeHexColor(p.color, '#2b6cb0'),
      letter: (p.name || '?').slice(0, 1).toUpperCase(),
      isSelf,
      placeId: where?.placeId ?? null,
      whereText,
      tip: isSelf
        ? `${p.name}（你）`
        : `${p.name || '同伴'} · ${whereText || '未选中任何一站'}`,
    }
  }),
)

const others = computed(() => initials.value.filter((p) => !p.isSelf))

function jumpTo(person: { placeId: string | null }) {
  if (!person.placeId) return
  emit('goto', person.placeId)
}

const presenceLabel = computed(() => {
  const n = props.presence.length
  if (!n) return '仅你在线'
  return n === 1 ? '1 人在线' : `${n} 人在线`
})

const statusLabel = computed(() => {
  switch (props.status) {
    case 'online':
      return '已连接'
    case 'connecting':
      return '连接中…'
    case 'reconnecting':
      return '重连中…'
    default:
      return '未连接'
  }
})

const healthLabel = computed(() =>
  amapHealth.value === 'good'
    ? '正常'
    : amapHealth.value === 'bad'
      ? '待检查'
      : '检查中',
)
const healthTitle = computed(() => `地图服务${healthLabel.value} · 点击查看详情`)
const healthDot = computed(() =>
  amapHealth.value === 'good' ? 'dot--ok' : amapHealth.value === 'bad' ? 'dot--warn' : '',
)

const coverLabel = computed(() =>
  store.coverSource === 'custom' ? '封面：自定义' : '封面：默认',
)

const menuOpen = ref(false)
const menuPos = ref<MenuPosition>({ left: 0, top: 0 })
const moreBtn = ref<HTMLElement | null>(null)
const menuEl = ref<HTMLElement | null>(null)

async function toggleMenu() {
  menuOpen.value = !menuOpen.value
  if (!menuOpen.value) return
  await nextTick()
  if (moreBtn.value && menuEl.value) {
    menuPos.value = anchorMenu(moreBtn.value.getBoundingClientRect(), menuEl.value, 'end')
  }
}

function closeMenu() {
  menuOpen.value = false
}

function run(fn: () => void) {
  closeMenu()
  fn()
}

function onDocClick(e: MouseEvent) {
  if (!menuOpen.value) return
  const el = e.target as HTMLElement | null
  if (el?.closest('.triphead__more') || el?.closest('.triphead__menu')) return
  closeMenu()
}

function onDocKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && menuOpen.value) closeMenu()
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onDocKeydown)
})
</script>

<template>
  <header class="triphead">
    <button
      class="iconbtn triphead__back"
      type="button"
      title="返回首页"
      aria-label="返回首页"
      @click="goBack"
    >
      <ArrowLeft :size="17" />
    </button>

    <h1 class="triphead__name">
      <button
        class="triphead__title tap-pad"
        type="button"
        :title="title ? '点击重命名行程' : '点击设置行程名'"
        @click="emit('rename')"
      >
        <span class="triphead__text">{{ title || '未命名行程' }}</span>
        <Pencil class="ic triphead__pencil" :size="12" aria-hidden="true" />
      </button>
      <button
        class="triphead__city tiny"
        type="button"
        :title="city ? '点击修改目的地城市' : '点击设置目的地城市'"
        @click="emit('setCity')"
      >
        <MapPin class="ic" :size="11" />
        {{ city || '设城市' }}
      </button>
    </h1>

    <span class="triphead__spacer" />

    <button
      class="triphead__people tiny"
      type="button"
      :title="opsUnread ? `${presenceLabel} · 有新的改动` : `${presenceLabel} · 最近改动`"
      @click="emit('ledger')"
    >
      {{ presenceLabel }}
      <i v-if="opsUnread" class="triphead__people-dot" aria-hidden="true" />
    </button>

    <span
      v-if="status !== 'online'"
      class="triphead__status tiny"
      :title="statusLabel"
    >
      <span class="dot dot--pulse dot--warn" />
      <span>{{ statusLabel }}</span>
    </span>

    <div v-if="initials.length" class="avatars triphead__avatars" title="此刻在线">
      <button
        v-for="p in initials"
        :key="p.client_id"
        class="avatar"
        :class="{ 'avatar--jump': !p.isSelf && p.placeId }"
        :style="{ backgroundColor: p.color }"
        :title="p.tip"
        :aria-label="p.tip"
        :disabled="p.isSelf || !p.placeId"
        @click="jumpTo(p)"
      >
        {{ p.letter }}
      </button>
    </div>

    <!-- 精致 AI 行程助手入口：收纳卡通挂件后的常驻直达入口 -->
    <button
      class="triphead__ai"
      :class="{ 'triphead__ai--on': assistant.open }"
      type="button"
      title="AI 行程助手 · 一句话增删改查行程"
      aria-label="打开 AI 行程助手"
      :aria-expanded="assistant.open"
      @pointerdown="void assistant.loadStatus()"
      @click="assistant.toggle()"
    >
      <Sparkles class="ic" :size="15" />
      <span class="triphead__ai-label">AI 助手</span>
      <span v-if="assistant.pendingCount" class="triphead__ai-badge mono">
        {{ assistant.pendingCount }}
      </span>
    </button>

    <button
      class="iconbtn triphead__chat"
      type="button"
      :title="chatUnread ? `聊天 · ${chatBadge} 条未读` : '聊天'"
      :aria-label="chatUnread ? `聊天，有 ${chatBadge} 条未读` : '聊天'"
      @click="emit('chat')"
    >
      <MessageSquare :size="16" />
      <span v-if="chatUnread" class="triphead__chat-n mono">{{ chatBadge }}</span>
    </button>

    <button
      class="btn btn--primary btn--sm triphead__share"
      type="button"
      title="复制协作链接，邀请同伴一起编辑"
      @click="emit('share')"
    >
      <Link2 class="ic" :size="13" /> 分享
    </button>

    <button
      class="iconbtn triphead__health"
      type="button"
      :title="healthTitle"
      :aria-label="healthTitle"
      :aria-expanded="amapExpanded"
      @click="toggleHealthPanel"
    >
      <span class="dot" :class="healthDot" aria-hidden="true" />
    </button>

    <button
      ref="moreBtn"
      class="iconbtn triphead__more"
      type="button"
      title="更多操作"
      aria-label="更多操作"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      @click="toggleMenu"
    >
      <Ellipsis :size="17" />
    </button>

    <Teleport to="body">
      <div
        v-if="menuOpen"
        ref="menuEl"
        class="triphead__menu card"
        :style="{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }"
        role="menu"
        aria-label="行程操作"
      >
        <p class="tripmenu__meta tiny muted">{{ presenceLabel }} · {{ statusLabel }}</p>
        <button
          v-for="p in others"
          :key="p.client_id"
          class="tripmenu__item tripmenu__who"
          type="button"
          role="menuitem"
          :disabled="!p.placeId"
          @click="run(() => jumpTo(p))"
        >
          <span class="tripmenu__whodot" :style="{ backgroundColor: p.color }" />
          <span class="tripmenu__whoname">{{ p.name || '同伴' }}</span>
          <span class="tripmenu__whowhere tiny muted">
            {{ p.whereText || '未选中任何一站' }}
          </span>
        </button>
        <hr class="tripmenu__hr" />
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => emit('rename'))">
          <Pencil class="ic" :size="14" /> 重命名行程
        </button>
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => emit('setCity'))">
          <MapPin class="ic" :size="14" /> {{ city ? `目的地城市：${city}` : '设置目的地城市' }}
        </button>
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => emit('cover'))">
          <ImagePlus class="ic" :size="14" /> {{ coverLabel }}
        </button>
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => emit('share'))">
          <Link2 class="ic" :size="14" /> 复制协作链接
        </button>
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => emit('copyText'))">
          <Copy class="ic" :size="14" /> 复制文字版行程
        </button>
        <button
          class="tripmenu__item"
          type="button"
          role="menuitem"
          :disabled="sharing || !store.currentPlaces.length"
          @click="run(shareImage)"
        >
          <ImageDown class="ic" :size="14" /> {{ sharing ? '正在生成分享图…' : '导出分享图' }}
        </button>
        <hr class="tripmenu__hr" />
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(toggleHealthPanel)">
          <ShieldCheck class="ic" :size="14" /> 地图服务 · {{ healthLabel }}
        </button>
        <button class="tripmenu__item" type="button" role="menuitem" @click="run(() => settings.show())">
          <Settings class="ic" :size="14" /> 设置与偏好
        </button>
        <RouterLink v-if="!auth.user" class="tripmenu__item" :to="loginTo" role="menuitem">
          <User class="ic" :size="14" /> 登录账号（可选）
        </RouterLink>
        <button v-else class="tripmenu__item" type="button" role="menuitem" @click="run(() => auth.logout())">
          <User class="ic" :size="14" /> 退出 {{ auth.user.name }}
        </button>
      </div>
    </Teleport>
  </header>
</template>

<style scoped>
.triphead {
  position: relative;
  z-index: var(--z-nav);
  display: flex;
  gap: 8px;
  align-items: center;
  flex: 0 0 var(--header-total-h);
  height: var(--header-total-h);
  padding: var(--sat) 14px 0;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

.triphead__back {
  color: var(--text);
  border-radius: var(--radius-pill);
}

.triphead__name {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  margin: 0;
  font-size: calc(16px * var(--fs-scale));
  font-weight: 700;
}

.triphead__title {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  min-width: 0;
  max-width: 280px;
  padding: 4px 6px;
  margin-left: -6px;
  color: var(--text);
  background: none;
  border: 0;
  border-radius: var(--radius-xs);
  transition: background var(--dur-fast) var(--ease);
}
.triphead__title:hover {
  background: var(--surface-2);
}

.triphead__text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.triphead__pencil {
  color: var(--text-faint);
  opacity: 0;
  transition: opacity var(--dur-fast) var(--ease);
}
.triphead__title:hover .triphead__pencil {
  opacity: 1;
}

.triphead__city {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 3px;
  align-items: center;
  padding: 3px 9px;
  font-weight: 500;
  color: var(--text-2);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  transition:
    color var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease);
}
.triphead__city:hover {
  color: var(--text);
  border-color: var(--hairline);
}

.triphead__spacer {
  flex: 1 1 auto;
}

.triphead__people {
  position: relative;
  display: none;
  align-items: center;
  gap: 4px;
  padding: 4px 9px;
  color: var(--text-2);
  background: var(--surface-2);
  border: 0;
  border-radius: var(--radius-pill);
}
.triphead__people-dot {
  width: 6px;
  height: 6px;
  background: var(--accent);
  border-radius: 50%;
}

.triphead__status {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 4px 10px;
  color: var(--warn);
  background: var(--warn-soft);
  border-radius: var(--radius-pill);
  font-weight: 600;
}

.avatar--jump {
  cursor: pointer;
}

/* AI 助手入口按钮 */
.triphead__ai {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  gap: 5px;
  align-items: center;
  height: 32px;
  padding: 0 11px;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  transition:
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}
.triphead__ai:hover:not(.triphead__ai--on) {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}
.triphead__ai.triphead__ai--on,
.triphead__ai.triphead__ai--on:hover {
  color: #ffffff;
  background: var(--accent);
  border-color: transparent;
}
.triphead__ai.triphead__ai--on:hover {
  background: var(--accent-strong);
}

.triphead__ai-badge {
  display: inline-grid;
  place-items: center;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  font-size: 10px;
  font-weight: 700;
  color: #ffffff;
  background: var(--accent);
  border-radius: var(--radius-pill);
}
.triphead__ai--on .triphead__ai-badge {
  color: var(--accent);
  background: #ffffff;
}

.triphead__chat {
  position: relative;
  display: none;
}

.triphead__chat-n {
  position: absolute;
  top: 2px;
  right: 2px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  font-size: 10px;
  line-height: 16px;
  font-weight: 700;
  color: #ffffff;
  background: var(--accent);
  border-radius: var(--radius-pill);
}

.triphead__health {
  width: 28px;
  height: 28px;
}

.triphead__menu {
  position: fixed;
  z-index: var(--z-pop);
  display: flex;
  flex-direction: column;
  min-width: 210px;
  max-width: min(290px, calc(100vw - 16px));
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-pop);
  animation: pop-in var(--dur) var(--ease-out);
}

.tripmenu__meta {
  margin: 0;
  padding: 6px 10px 4px;
}

.tripmenu__hr {
  margin: 4px 6px;
  border: 0;
  border-top: 1px solid var(--border-faint);
}

.tripmenu__item {
  display: flex;
  gap: 8px;
  align-items: center;
  min-height: 36px;
  padding: 7px 10px;
  font-size: calc(13.5px * var(--fs-scale));
  color: var(--text);
  text-align: left;
  text-decoration: none;
  background: none;
  border: 0;
  border-radius: 8px;
}
.tripmenu__item:hover:not(:disabled) {
  background: var(--surface-2);
}
.tripmenu__item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tripmenu__whodot {
  width: 8px;
  height: 8px;
  flex: 0 0 auto;
  border-radius: 50%;
}
.tripmenu__whoname {
  font-weight: 600;
}
.tripmenu__whowhere {
  margin-left: auto;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 860px) {
  .triphead {
    gap: 4px;
    padding: var(--sat) 8px 0;
  }
  .triphead__title {
    max-width: 150px;
  }
  .triphead__city,
  .triphead__avatars,
  .triphead__share,
  .triphead__health,
  .triphead__ai-label {
    display: none;
  }
  .triphead__people {
    display: inline-flex;
  }
  .triphead__chat {
    display: inline-grid;
  }
  .triphead__ai {
    width: 34px;
    height: 34px;
    padding: 0;
    justify-content: center;
  }
  .triphead__ai-badge {
    position: absolute;
    top: -3px;
    right: -3px;
  }
}
</style>
