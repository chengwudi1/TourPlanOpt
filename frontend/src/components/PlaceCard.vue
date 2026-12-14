<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import AppModal from '@/components/AppModal.vue'
import PlaceEditor from '@/components/PlaceEditor.vue'
import { Ellipsis, GripVertical, Lock, Trash2, X } from '@/components/icons'
import { useNarrowView } from '@/composables/useNarrowView'
import type { RailMark } from '@/components/TimeRail.vue'
import type { Place } from '@/types/domain'
import { formatDuration, formatMin } from '@/utils/time'
import { safeHexColor, safeImgUrl } from '@/utils/uuid'

const props = defineProps<{
  place: Place
  index: number
  active?: boolean
  editingBy?: { name: string; color: string } | null
  navHref?: string | null
  creatorColor?: string
  marks?: RailMark[]
}>()

const emit = defineEmits<{
  select: [place: Place]
  close: [place: Place]
  remove: [place: Place]
  lock: [place: Place, locked: boolean]
  patch: [
    place: Place,
    patch: { name?: string; duration_min?: number; note?: string; start_min?: number | null },
  ]
  menu: [place: Place, pos: { x: number; y: number }]
}>()

const narrow = useNarrowView()
const inlineOpen = computed(() => !!props.active && !narrow.value)
const sheetOpen = computed(() => !!props.active && narrow.value)

let pressTimer: ReturnType<typeof setTimeout> | null = null
function pressStart(e: PointerEvent) {
  if (e.pointerType === 'mouse') return
  const place = props.place
  const x = e.clientX
  const y = e.clientY
  pressTimer = setTimeout(() => emit('menu', place, { x, y }), 500)
}
function pressCancel() {
  if (pressTimer) {
    clearTimeout(pressTimer)
    pressTimer = null
  }
}

const nameDraft = ref(props.place.name)
const nameTyping = ref(false)

watch(
  () => props.active,
  (active) => {
    if (active) nameDraft.value = props.place.name
  },
)
watch(
  () => props.place.name,
  (v) => {
    if (!nameTyping.value) nameDraft.value = v
  },
)

function onNameEnter(e: KeyboardEvent) {
  if (e.isComposing) return
  e.preventDefault()
  commitName()
}

function commitName() {
  nameTyping.value = false
  const next = nameDraft.value.trim()
  if (next && next !== props.place.name) emit('patch', props.place, { name: next })
  else nameDraft.value = props.place.name
}

function cancelName(e: KeyboardEvent) {
  nameDraft.value = props.place.name
  ;(e.target as HTMLElement).blur()
}

const safeEditorColor = computed(() =>
  props.editingBy ? safeHexColor(props.editingBy.color, '#55606d') : '',
)

const safeCreatorColor = computed(() =>
  props.creatorColor ? safeHexColor(props.creatorColor, '') : '',
)

const safePhoto = computed(() => safeImgUrl(props.place.photo_url))

const ringStyle = computed(() =>
  props.editingBy
    ? {
        borderColor: safeEditorColor.value,
        boxShadow: `0 0 0 3px ${safeEditorColor.value}29`,
      }
    : undefined,
)

const clock = computed(() =>
  props.place.start_min === null ? '—' : formatMin(props.place.start_min),
)
const stayText = computed(() => formatDuration(props.place.duration_min))

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') emit('close', props.place)
}

let escOn = false
function esc(on: boolean) {
  if (on === escOn) return
  escOn = on
  if (on) window.addEventListener('keydown', onKeydown)
  else window.removeEventListener('keydown', onKeydown)
}

watch(inlineOpen, (on) => esc(on), { immediate: true })
onBeforeUnmount(() => {
  esc(false)
  pressCancel()
})

function onCardKeydown(e: KeyboardEvent) {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    emit('select', props.place)
  }
}
</script>

<template>
  <li
    class="place"
    :class="{ 'place--active': active }"
    :style="ringStyle"
    :data-place-id="place.id"
    tabindex="0"
    :aria-label="`第 ${index + 1} 站：${place.name}`"
    @click="emit('select', place)"
    @keydown="onCardKeydown"
    @contextmenu.prevent="emit('menu', place, { x: $event.clientX, y: $event.clientY })"
    @pointerdown="pressStart"
    @pointerup="pressCancel"
    @pointermove="pressCancel"
    @pointercancel="pressCancel"
  >
    <div class="place__row">
      <span class="place__drag" title="拖动排序" aria-hidden="true">
        <GripVertical :size="14" />
      </span>

      <span v-if="safePhoto" class="place__lead">
        <img
          class="place__photo"
          :src="safePhoto"
          :alt="`${place.name} 的照片`"
          loading="lazy"
          decoding="async"
          referrerpolicy="no-referrer"
        />
        <span
          class="place__order"
          :class="{ 'place__order--colored': !!safeCreatorColor }"
          :style="safeCreatorColor ? { backgroundColor: safeCreatorColor } : undefined"
        >
          {{ index + 1 }}
        </span>
      </span>
      <span
        v-else
        class="place__badge"
        :class="{ 'place__badge--colored': !!safeCreatorColor }"
        :style="safeCreatorColor ? { backgroundColor: safeCreatorColor } : undefined"
        aria-hidden="true"
      >
        {{ index + 1 }}
      </span>

      <div class="place__body">
        <div class="place__title">
          <input
            v-if="inlineOpen"
            v-model="nameDraft"
            class="place__name place__name--edit"
            type="text"
            maxlength="60"
            aria-label="这一站的名字"
            @click.stop
            @dblclick.stop
            @pointerdown.stop
            @focus="nameTyping = true"
            @keydown.enter="onNameEnter"
            @keydown.esc.stop.prevent="cancelName"
            @blur="commitName"
          />
          <span v-else class="place__name">{{ place.name }}</span>
          <span
            v-if="place.locked"
            class="place__pin tiny"
            :title="
              place.user_start_min === null
                ? '顺序：不参与优化——一键优化会把它留在原位'
                : `时刻：钉在 ${formatMin(place.user_start_min)}——顺序也跟着不参与优化`
            "
          >
            <Lock :size="11" />
          </span>
          <span v-if="place.status === 'confirmed'" class="place__confirmed tiny">已确认</span>
          <span v-if="editingBy" class="place__editor tiny" :style="{ color: safeEditorColor }">
            {{ editingBy.name }} 正在看
          </span>
        </div>

        <div v-if="place.address" class="place__address tiny">{{ place.address }}</div>
        <div v-if="place.note && !active" class="place__note tiny">{{ place.note }}</div>
      </div>

      <div class="place__time">
        <span class="place__clock">{{ clock }}</span>
        <span class="place__stay tiny">{{ stayText }}</span>
      </div>

      <div class="place__side">
        <button
          v-if="active"
          class="iconbtn place__act place__close"
          type="button"
          title="收起详情"
          aria-label="收起详情"
          @click.stop="emit('close', place)"
        >
          <X :size="14" />
        </button>
        <button
          class="iconbtn place__act place__menu"
          type="button"
          title="更多操作"
          aria-label="更多操作"
          @click.stop="emit('menu', place, { x: $event.clientX, y: $event.clientY })"
        >
          <Ellipsis :size="14" />
        </button>
        <button
          class="iconbtn place__act place__delete"
          type="button"
          title="删除这个地点"
          aria-label="删除这个地点"
          @click.stop="emit('remove', place)"
        >
          <Trash2 :size="14" />
        </button>
      </div>
    </div>

    <div v-if="inlineOpen" class="place__edit" @click.stop>
      <PlaceEditor
        :place="place"
        :marks="marks"
        :nav-href="navHref"
        @patch="(p, patch) => emit('patch', p, patch)"
        @lock="(p, locked) => emit('lock', p, locked)"
        @close="emit('close', place)"
      />
    </div>
  </li>

  <AppModal
    v-if="sheetOpen"
    class="place-sheet"
    :style="{ '--sheet-h': 'var(--place-sheet-h)' }"
    variant="sheet"
    :title="place.name"
    :sub="`第 ${index + 1} 站 · 停留 ${stayText}`"
    @close="emit('close', place)"
  >
    <PlaceEditor
      :place="place"
      :marks="marks"
      :nav-href="navHref"
      with-name
      @patch="(p, patch) => emit('patch', p, patch)"
      @lock="(p, locked) => emit('lock', p, locked)"
      @close="emit('close', place)"
    />
  </AppModal>
</template>

<style scoped>
.place {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 10px 10px 10px 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  cursor: pointer;
  transition:
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease);
}

.place:hover:not(.place--ghost) {
  border-color: var(--hairline);
  box-shadow: var(--shadow-md);
}

.place--active {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft), var(--shadow-sm);
}

.place--ghost {
  opacity: 0.45;
}

.place__row {
  display: flex;
  gap: 10px;
  align-items: center;
}

.place__drag {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  align-self: stretch;
  padding: 0 1px;
  color: var(--text-faint);
  cursor: grab;
  user-select: none;
  touch-action: none;
  transition: color var(--dur-fast) var(--ease);
}
.place:hover .place__drag {
  color: var(--text-3);
}
.place__drag:active {
  cursor: grabbing;
}

.place__lead {
  position: relative;
  flex: 0 0 auto;
}

/* Airbnb 风格圆角摄影缩略图：比旧 34px 小圆更有画廊呼吸感与辨识度 */
.place__photo {
  display: block;
  width: 48px;
  height: 48px;
  object-fit: cover;
  border-radius: 10px;
  background: var(--surface-2);
}

.place__badge {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 32px;
  height: 32px;
  font-size: calc(13px * var(--fs-scale));
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 10px;
}

.place__badge--colored {
  color: #ffffff;
  border-color: transparent;
}

.place--active .place__badge:not(.place__badge--colored) {
  color: var(--accent-ink);
  background: var(--accent);
  border-color: transparent;
}

.place__order {
  position: absolute;
  right: -5px;
  bottom: -4px;
  display: grid;
  place-items: center;
  min-width: 19px;
  height: 19px;
  padding: 0 4px;
  font-size: calc(10.5px * var(--fs-scale));
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--chip-on-ink);
  background: var(--chip-on);
  border: 2px solid var(--surface);
  border-radius: var(--radius-pill);
}

.place__order--colored {
  color: #ffffff;
}

.place__body {
  flex: 1 1 0;
  min-width: 0;
}

.place__title {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  align-items: center;
}

.place__name {
  min-width: 4em;
  overflow: hidden;
  font-size: calc(14px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.place__name--edit {
  flex: 1 1 8em;
  min-width: 8em;
  padding: 2px 6px;
  margin-left: -6px;
  font-family: inherit;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  cursor: text;
}
.place__name--edit:focus {
  background: var(--surface);
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
  outline: none;
}

.place__pin {
  display: inline-flex;
  color: var(--warn);
}

.place__confirmed {
  padding: 1px 6px;
  font-size: calc(11px * var(--fs-scale));
  font-weight: 600;
  color: var(--ok);
  background: var(--ok-soft);
  border-radius: var(--radius-pill);
}

.place__editor {
  white-space: nowrap;
  font-weight: 500;
}

.place__address {
  margin-top: 2px;
  overflow: hidden;
  color: var(--text-3);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.place__note {
  margin-top: 4px;
  padding: 4px 7px;
  color: var(--text-2);
  background: var(--surface-2);
  border-radius: var(--radius-xs);
  white-space: pre-wrap;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.place__time {
  display: flex;
  flex: 0 0 auto;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.place__clock {
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
}

.place__stay {
  font-size: calc(11.5px * var(--fs-scale));
  color: var(--text-3);
}

.place__side {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
  align-items: center;
}

.place__act {
  width: 28px;
  height: 28px;
  color: var(--text-3);
}
.place__delete:hover {
  color: var(--danger);
  background: var(--danger-soft);
}

/* 宽屏未悬停时淡化操作图标，保持画廊视觉纯净；激活态或悬停时立刻显现 */
@media (hover: hover) {
  .place:not(:hover):not(.place--active) .place__menu,
  .place:not(:hover):not(.place--active) .place__delete {
    opacity: 0.35;
  }
}

.place__edit {
  padding-top: 10px;
  border-top: 1px solid var(--border-faint);
}

@media (max-width: 860px) {
  .place {
    padding: 10px 8px;
  }
  .place__photo {
    width: 44px;
    height: 44px;
  }
  .place__act {
    width: 30px;
    height: 30px;
  }
}
</style>
