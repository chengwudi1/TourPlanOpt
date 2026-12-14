<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import PlaceCard from '@/components/PlaceCard.vue'
import SegmentedControl from '@/components/SegmentedControl.vue'
import type { RailMark } from '@/components/TimeRail.vue'
import {
  BedDouble,
  Car,
  ChevronDown,
  Flag,
  Footprints,
  Navigation,
  Plus,
  Ruler,
  SlidersHorizontal,
  X,
  Zap,
} from '@/components/icons'
import { useDragSort } from '@/composables/useDragSort'
import { useFlipList } from '@/composables/useFlipList'
import { useNarrowView } from '@/composables/useNarrowView'
import { usePlaceDrag } from '@/composables/usePlaceDrag'
import { useSocketStore } from '@/stores/socket'
import { useTripStore } from '@/stores/trip'
import type { OptimizeResult } from '@/stores/trip'
import { useWeatherStore } from '@/stores/weather'
import type { Day, Place } from '@/types/domain'
import { formatDistance, haversineM } from '@/utils/coords'
import { formatDuration, formatMin } from '@/utils/time'
import {
  DAY_MODE_FOLLOW,
  DAY_TRAVEL_MODE_OPTIONS,
  effectiveTravelMode,
  isDayModeChoice,
} from '@/utils/tripmodes'
import type { DayModeChoice } from '@/utils/tripmodes'
import {
  castOnDate,
  dateSlash,
  dateWithWeekday,
  tempRange,
  weatherIcon,
  weatherNote,
  weatherSentence,
} from '@/utils/weather'
import { safeHexColor } from '@/utils/uuid'

const EMPTY_PLACES: Place[] = []
const EMPTY_MARKS: RailMark[] = []

const props = defineProps<{
  day: Day
  expanded: boolean
}>()

const emit = defineEmits<{
  select: []
  toggle: []
  rename: []
  remove: []
  menu: [place: Place, pos: { x: number; y: number }]
  addHere: []
  setCity: []
}>()

const store = useTripStore()
const socket = useSocketStore()
const weather = useWeatherStore()
const narrow = useNarrowView()

/** 首次展开才挂载内部地点列表 DOM，折叠天首帧零渲染开销。 */
const everExpanded = ref(props.expanded)
watch(
  () => props.expanded,
  (on) => {
    if (on) everExpanded.value = true
  },
)

/** 日期与交通方式收纳进可展开的轻设置行，平常让位给核心行程卡片流。 */
const showPrefs = ref(false)

/** O(1) 读取归一化索引，零重复 filter + sort。 */
const places = computed(() => store.placesByDay.get(props.day.id) ?? EMPTY_PLACES)

const timeline = computed(() => store.timelines[props.day.id] ?? null)
const warnings = computed(() => timeline.value?.warnings ?? [])
const result = computed(() =>
  store.optimizeResult?.day_id === props.day.id ? (store.optimizeResult as OptimizeResult) : null,
)
const dragger = computed(() => store.draggersByDay.get(props.day.id) ?? null)
const isSelected = computed(() => store.currentDayId === props.day.id)
const startPlace = computed(() =>
  props.day.start_place_id ? (store.placeById.get(props.day.start_place_id) ?? null) : null,
)
const endPlace = computed(() =>
  props.day.end_place_id ? (store.placeById.get(props.day.end_place_id) ?? null) : null,
)

const ramp = computed(() => (props.day.day_index % 6) + 1)

const rangeText = computed(() => {
  const list = places.value
  const start = list[0]?.start_min
  if (start === null || start === undefined) return ''
  let last: Place | undefined
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].start_min !== null) {
      last = list[i]
      break
    }
  }
  const end =
    endPlace.value?.arrive_min ??
    timeline.value?.end_min ??
    (last ? (last.start_min ?? 0) + last.duration_min : null)
  return end === null || end === undefined ? '' : `${formatMin(start)}–${formatMin(end)}`
})

// -- 日期与天气 -------------------------------------------------------------------------

const city = computed(() => store.trip?.city ?? '')
const cast = computed(() => castOnDate(weather.castsOf(city.value), props.day.date))
const wxIcon = computed(() => weatherIcon(cast.value))
const wxSentence = computed(() => weatherSentence(cast.value, props.day.date))
const wxTemp = computed(() => tempRange(cast.value))
const wxTitle = computed(() => wxSentence.value || dateWithWeekday(props.day.date))
const wxNote = computed(() =>
  weatherNote(weather.castsOf(city.value), props.day.date, {
    cityFilled: !!city.value.trim(),
    reason: weather.reasonOf(city.value),
  }),
)

function setDayDate(event: Event) {
  const raw = (event.target as HTMLInputElement).value
  store.updateDay(props.day.id, { date: raw || null })
}

// -- 路线与导航 -------------------------------------------------------------------------

const AMAP_URI_MODE = { driving: 'car', walking: 'walk', straight: 'car' } as const
const MODE_ICONS = { driving: Car, walking: Footprints, straight: Ruler } as const

const dayMode = computed(() => effectiveTravelMode(props.day, store.trip))
const modeIcon = computed(() => MODE_ICONS[dayMode.value])
const dayModeChoice = computed<DayModeChoice>(() => props.day.travel_mode ?? DAY_MODE_FOLLOW)

function setDayMode(value: string) {
  if (!isDayModeChoice(value)) return
  const next = value === DAY_MODE_FOLLOW ? null : value
  if ((props.day.travel_mode ?? null) === next) return
  store.updateDay(props.day.id, { travel_mode: next })
}

function legText(place: Place, index: number): string {
  const parts: string[] = []
  if (place.travel_min_before !== null) parts.push(`约 ${formatDuration(place.travel_min_before)}`)
  else parts.push('路程待算')
  if (index > 0) {
    const prev = places.value[index - 1]
    parts.push(formatDistance(haversineM(prev, place)))
  }
  return parts.join(' · ')
}

function dayNavUrl(): string | null {
  const list = places.value
  if (list.length < 2) return null
  const mode = AMAP_URI_MODE[dayMode.value]
  const common = `mode=${mode}&src=tourplanopt&coordinate=gaode&callnative=0`
  const point = (p: { lng: number; lat: number; name: string }) =>
    `${p.lng},${p.lat},${encodeURIComponent(p.name)}`
  const from = point(list[0])
  const to = point(list[list.length - 1])
  const via = list.length === 3 ? `&via=${point(list[1])}` : ''
  return `https://uri.amap.com/navigation?from=${from}&to=${to}${via}&${common}`
}

function navHref(place: Place, index: number): string | null {
  const mode = AMAP_URI_MODE[dayMode.value]
  const common = `mode=${mode}&src=tourplanopt&coordinate=gaode&callnative=0`
  const to = `${place.lng},${place.lat},${encodeURIComponent(place.name)}`
  if (index === 0) return `https://uri.amap.com/navigation?to=${to}&${common}`
  const prev = places.value[index - 1]
  const from = `${prev.lng},${prev.lat},${encodeURIComponent(prev.name)}`
  return `https://uri.amap.com/navigation?from=${from}&to=${to}&${common}`
}

/** 仅当卡片激活展开编辑器时才计算参照刻度，避免每次点击导致全列表无谓重建数组。 */
function marksFor(placeId: string): RailMark[] {
  if (store.selectedPlaceId !== placeId) return EMPTY_MARKS
  return places.value
    .filter((p) => p.id !== placeId && p.start_min !== null)
    .map((p) => ({ name: p.name, min: p.start_min as number }))
}

// -- 拖拽排序与跨天搬移 ------------------------------------------------------------------

const listEl = ref<HTMLElement | null>(null)
const { dragFromDay, dragOverDay, endPlaceDrag } = usePlaceDrag()

const isDropTarget = computed(
  () => dragOverDay.value === props.day.id && dragFromDay.value !== props.day.id,
)

useDragSort(
  listEl,
  (orderedIds) => {
    if (orderedIds.some((id) => id.startsWith('tmp-'))) return false
    store.reorderDay(props.day.id, orderedIds)
  },
  (dragging) => {
    if (dragging) dragFromDay.value = props.day.id
    else endPlaceDrag()
    socket.sendPresence(props.day.id, store.selectedPlaceId, dragging ? props.day.id : null)
  },
  {
    group: 'trip-places',
    filter: 'button, input, textarea, select',
    onTransfer: (placeId, _fromDay, toDay, beforeId) =>
      store.movePlaceToDay(placeId, toDay, beforeId),
    onHoverList: (dayId) => {
      dragOverDay.value = dayId
    },
  },
)
useFlipList(
  listEl,
  () => places.value.map((p) => p.id),
)

const precise = ref(false)
function runOptimize() {
  void store.optimize(precise.value ? 'amap' : 'haversine', props.day.id)
}
</script>

<template>
  <section
    class="daysec"
    :class="{ 'daysec--open': expanded, 'daysec--on': isSelected }"
    :style="{
      '--dc': `var(--ramp-${ramp})`,
      '--dc-soft': `var(--ramp-${ramp}-soft)`,
      '--dc-deep': `var(--ramp-${ramp}-deep)`,
    }"
  >
    <header
      class="daysec__head"
      :title="isSelected ? '双击重命名这一天' : '点击选中这一天'"
      @click="emit('select')"
      @dblclick.prevent="emit('rename')"
    >
      <button
        class="daysec__arrow tap-pad"
        type="button"
        :aria-label="expanded ? '折叠这一天' : '展开这一天'"
        @click.stop="emit('toggle')"
      >
        <ChevronDown :size="15" />
      </button>

      <span class="daysec__num" aria-hidden="true">D{{ day.day_index + 1 }}</span>

      <div class="daysec__headline">
        <div class="daysec__hrow">
          <span class="daysec__badge">第 {{ day.day_index + 1 }} 天</span>
          <span v-if="day.title" class="daysec__title">{{ day.title }}</span>
          <span v-if="day.date" class="daysec__when tiny" :title="wxTitle">
            <span>{{ dateSlash(day.date) }}</span>
            <template v-if="cast">
              <component :is="wxIcon" class="daysec__wxicon" :size="12" />
              <span>{{ wxTemp }}</span>
            </template>
          </span>
          <span v-if="warnings.length && !expanded" class="daysec__warnbit" title="这一天有排程提醒">
            !
          </span>
        </div>
        <div class="daysec__meta tiny">
          {{ places.length }} 个地点<template v-if="rangeText"> · {{ rangeText }}</template>
          <template v-if="day.travel_mode"> · {{ day.travel_mode === 'walking' ? '步行' : day.travel_mode === 'straight' ? '直线' : '驾车' }}</template>
        </div>
      </div>

      <span
        v-if="dragger"
        class="daysec__drag tiny"
        :style="{ borderColor: safeHexColor(dragger.color, '#e02849') }"
      >
        {{ dragger.name }} 调序中…
      </span>

      <button
        v-if="expanded"
        class="iconbtn daysec__prefbtn"
        :class="{ 'daysec__prefbtn--on': showPrefs }"
        type="button"
        title="调整当天日期与交通方式"
        aria-label="调整当天日期与交通方式"
        :aria-expanded="showPrefs"
        @click.stop="showPrefs = !showPrefs"
      >
        <SlidersHorizontal :size="14" />
      </button>

      <button
        v-if="!places.length && store.days.length > 1"
        class="iconbtn daysec__del"
        type="button"
        title="删除该空白天"
        aria-label="删除该空白天"
        @click.stop="emit('remove')"
      >
        <X :size="13" />
      </button>
    </header>

    <div v-if="everExpanded" class="daysec__fold" :class="{ 'is-open': expanded }">
      <div class="daysec__foldclip">
        <div class="daysec__body">
          <!-- 日期与交通方式按需展开，平常零占位，首屏直接展示地点画廊流 -->
          <div v-if="showPrefs" class="daysec__prefs">
            <div class="daysec__when-row">
              <span class="daysec__rowlabel tiny">日期</span>
              <input
                class="input daysec__dateinput"
                type="date"
                :value="day.date ?? ''"
                :aria-label="`第 ${day.day_index + 1} 天的日期`"
                @change="setDayDate"
              />
              <span v-if="cast" class="daysec__wxline tiny">{{ wxSentence }}</span>
              <span v-else-if="wxNote.text" class="daysec__wxnote tiny muted">
                {{ wxNote.text }}
                <button
                  v-if="wxNote.action === 'city'"
                  class="daysec__wxact"
                  type="button"
                  @click="emit('setCity')"
                >
                  填写城市
                </button>
                <button
                  v-else-if="wxNote.action === 'retry'"
                  class="daysec__wxact"
                  type="button"
                  @click="weather.refresh(city)"
                >
                  重试
                </button>
              </span>
            </div>

            <div class="daysec__mode">
              <span class="daysec__modelabel tiny">交通方式</span>
              <SegmentedControl
                :model-value="dayModeChoice"
                :options="DAY_TRAVEL_MODE_OPTIONS"
                label="这一天的交通方式"
                @update:model-value="setDayMode"
              />
            </div>
          </div>

          <div v-if="startPlace" class="bookend tiny">
            <Flag class="ic" :size="12" />
            从「{{ startPlace.name }}」出发
          </div>

          <ul
            ref="listEl"
            class="daysec__list"
            :class="{ 'daysec__list--locked': !!dragger, 'daysec__list--over': isDropTarget }"
            :data-day-id="day.id"
          >
            <template v-for="(place, index) in places" :key="place.id">
              <li v-if="index > 0" class="leg" :data-flip-key="`leg:${place.id}`">
                <span class="leg__line" aria-hidden="true" />
                <span class="leg__chip">
                  <component :is="modeIcon" class="leg__icon" :size="11" />
                  <span class="leg__text tiny">{{ legText(place, index) }}</span>
                </span>
              </li>
              <PlaceCard
                :place="place"
                :index="index"
                :active="place.id === store.selectedPlaceId"
                :editing-by="store.viewersByPlace.get(place.id) ?? null"
                :nav-href="navHref(place, index)"
                :creator-color="store.creatorColorOf(place.added_by)"
                :marks="marksFor(place.id)"
                @select="store.selectPlace(place.id)"
                @close="store.selectPlace(null)"
                @remove="store.deletePlaceWithUndo(place.id)"
                @lock="(p, locked) => store.setPlaceLocked(p.id, locked)"
                @patch="(p, patch) => store.updatePlace(p.id, patch)"
                @menu="(p, pos) => emit('menu', p, pos)"
              />
            </template>

            <li v-if="!places.length" class="daysec__empty tiny">
              <template v-if="isDropTarget">松手即移到本天</template>
              <button v-else class="daysec__add" type="button" @click.stop="emit('addHere')">
                <Plus class="ic" :size="14" /> 添加第一个地点
              </button>
              <span v-if="!isDropTarget" class="daysec__emptyhint">
                {{ narrow ? '也可切到下方「地图」长按空白处直接选点' : '也可在右侧地图空白处右键直接选点' }}
              </span>
            </li>
          </ul>

          <div v-if="endPlace" class="bookend bookend--end tiny">
            <BedDouble class="ic" :size="12" />
            <template v-if="endPlace.arrive_min !== null">
              预计 {{ formatMin(endPlace.arrive_min) }} 到「{{ endPlace.name }}」
            </template>
            <template v-else>到「{{ endPlace.name }}」收尾</template>
          </div>

          <div v-if="warnings.length" class="daysec__warnings tiny">
            <div v-for="(w, i) in warnings" :key="i">{{ w }}</div>
          </div>

          <div v-if="places.length >= 2" class="daysec__actions">
            <template v-if="result">
              <span class="tiny muted daysec__summary">
                全程交通 {{ formatDuration(result.summary.after_min) }}
                <template v-if="result.summary.saved_min > 0">
                  · 省 {{ formatDuration(result.summary.saved_min) }}
                </template>
                <template v-if="!result.exact">（近似）</template>
              </span>
              <button class="btn btn--sm" type="button" @click="store.undoOptimize()">撤销</button>
              <button class="btn btn--sm btn--ghost" type="button" @click="store.dismissOptimizeResult()">
                好的
              </button>
            </template>
            <template v-else>
              <button
                class="btn btn--primary btn--sm"
                type="button"
                :disabled="store.optimizing || places.length < 3"
                :title="places.length < 3 ? '至少 3 个地点方可优化' : '自动寻找最顺路的游览顺序'"
                @click="runOptimize"
              >
                <Zap class="ic" :size="13" /> {{ store.optimizing ? '优化中…' : '顺路优化' }}
              </button>
              <label
                class="daysec__precise tiny muted"
                title="按高德真实路况计算距离（消耗配额）；不勾选则即时直线优化"
              >
                <input v-model="precise" type="checkbox" :disabled="store.optimizing" />
                实时路况
              </label>
              <a
                v-if="dayNavUrl()"
                class="btn btn--sm btn--ghost daysec__nav"
                :href="dayNavUrl()!"
                target="_blank"
                rel="noopener noreferrer"
                title="在高德地图中打开当天导航"
              >
                <Navigation class="ic" :size="13" /> 导航
              </a>
            </template>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.daysec {
  position: relative;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: clip;
  transition: border-color var(--dur-fast) var(--ease);
}

.daysec--on {
  border-color: color-mix(in srgb, var(--accent) 42%, var(--border));
}

.daysec__head {
  display: flex;
  gap: 8px;
  align-items: center;
  padding: 11px 12px;
  cursor: pointer;
  user-select: none;
  background: var(--surface);
  transition: background var(--dur-fast) var(--ease);
}

.daysec__head:hover {
  background: var(--surface-hover);
}

@media (min-width: 768px) {
  .daysec__head {
    position: sticky;
    top: calc(var(--pane-pad) * -1);
    z-index: 4;
    border-bottom: 1px solid transparent;
  }
  .daysec--open .daysec__head {
    border-bottom-color: var(--border-faint);
  }
}

.daysec__arrow {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  color: var(--text-3);
  background: none;
  border: 0;
  border-radius: var(--radius-xs);
}
.daysec__arrow svg {
  transition: transform var(--dur) var(--ease-inout);
}
.daysec--open .daysec__arrow svg {
  transform: rotate(180deg);
}

.daysec__num {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  min-width: 30px;
  height: 26px;
  padding: 0 6px;
  font-family: var(--font-display);
  font-size: calc(12px * var(--fs-scale));
  font-weight: 700;
  color: var(--dc-deep);
  background: var(--dc-soft);
  border-radius: 8px;
}

.daysec--on .daysec__num {
  color: var(--accent-ink);
  background: var(--accent);
}

.daysec__headline {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.daysec__hrow {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
}

.daysec__badge {
  flex: 0 0 auto;
  font-family: var(--font-display);
  font-size: calc(15px * var(--fs-scale));
  font-weight: 700;
  color: var(--text);
}

.daysec__title {
  min-width: 0;
  overflow: hidden;
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 500;
  color: var(--text-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.daysec__when {
  display: inline-flex;
  flex: 0 0 auto;
  gap: 4px;
  align-items: center;
  padding: 1px 7px;
  font-size: calc(11.5px * var(--fs-scale));
  color: var(--text-2);
  background: var(--surface-2);
  border-radius: var(--radius-pill);
  font-variant-numeric: tabular-nums;
}

.daysec__wxicon {
  flex: 0 0 auto;
  color: var(--text-2);
}

.daysec__warnbit {
  display: inline-grid;
  place-items: center;
  width: 15px;
  height: 15px;
  font-size: calc(10px * var(--fs-scale));
  font-weight: 700;
  color: var(--warn);
  background: var(--warn-soft);
  border: 1px solid var(--warn-border);
  border-radius: 50%;
}

.daysec__meta {
  font-size: calc(12px * var(--fs-scale));
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.daysec__drag {
  flex: 0 0 auto;
  padding: 2px 8px;
  background: var(--surface-2);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius-xs);
}

.daysec__prefbtn {
  width: 28px;
  height: 28px;
  color: var(--text-3);
}
.daysec__prefbtn--on {
  color: var(--accent);
  background: var(--accent-soft);
}

.daysec__del {
  width: 26px;
  height: 26px;
  color: var(--text-3);
}
.daysec__del:hover {
  color: var(--danger);
  background: var(--danger-soft);
}

.daysec__fold {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows var(--dur-slow) var(--ease-inout);
}
.daysec__fold.is-open {
  grid-template-rows: 1fr;
}

.daysec__foldclip {
  min-height: 0;
  overflow: clip;
  visibility: hidden;
  transition: visibility 0s linear var(--dur-slow);
}
.daysec__fold.is-open .daysec__foldclip {
  visibility: visible;
  transition-delay: 0s;
}

.daysec__body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
}

.daysec__prefs {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  background: var(--surface-2);
  border-radius: var(--radius-sm);
}

.daysec__when-row,
.daysec__mode {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 8px;
  align-items: center;
}

.daysec__rowlabel,
.daysec__modelabel {
  min-width: 48px;
  color: var(--text-3);
  font-weight: 500;
}

.daysec__dateinput {
  width: 146px;
  min-height: 30px;
  padding: 4px 8px;
  font-size: calc(12.5px * var(--fs-scale));
}

.daysec__wxline {
  color: var(--text-2);
}

.daysec__wxnote {
  display: inline-flex;
  gap: 6px;
  align-items: center;
}

.daysec__wxact {
  padding: 2px 8px;
  color: var(--accent);
  background: var(--accent-soft);
  border: 0;
  border-radius: var(--radius-pill);
  font-weight: 600;
}

.daysec__mode :deep(.seg) {
  flex: 0 1 auto;
}

.bookend {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  padding: 2px 4px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.bookend--end {
  justify-content: flex-end;
}

.daysec__list {
  display: flex;
  flex-direction: column;
  gap: 0;
  padding: 0;
  margin: 0;
  list-style: none;
}

.daysec__list--over {
  outline: 2px dashed var(--accent);
  outline-offset: 4px;
  background: var(--accent-soft);
  border-radius: var(--radius-sm);
}

.daysec__list--locked {
  opacity: 0.6;
  pointer-events: none;
}

/* 静态极细连线 + 精致轻胶囊：彻底消除 60fps 主线程 Paint 动画 */
.leg {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 0 5px 28px;
  list-style: none;
}

.leg__line {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 33px;
  width: 1.5px;
  background: var(--border);
}

.leg__chip {
  position: relative;
  z-index: 1;
  display: inline-flex;
  gap: 4px;
  align-items: center;
  margin-left: 16px;
  padding: 2px 8px;
  background: var(--surface-2);
  border-radius: var(--radius-pill);
}

.leg__icon {
  flex: 0 0 auto;
  color: var(--text-3);
}

.leg__text {
  font-size: calc(11.5px * var(--fs-scale));
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}

.daysec__empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
  padding: 18px 12px;
  text-align: center;
  color: var(--text-3);
  background: var(--surface-2);
  border: 1px dashed var(--hairline);
  border-radius: var(--radius-sm);
}

.daysec__add {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  padding: 6px 14px;
  font-weight: 600;
  color: var(--accent);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-sm);
}
.daysec__add:hover {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.daysec__warnings {
  padding: 8px 10px;
  color: var(--warn);
  background: var(--warn-soft);
  border: 1px solid var(--warn-border);
  border-radius: var(--radius-sm);
}

.daysec__actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid var(--border-faint);
}

.daysec__summary {
  flex: 1 1 auto;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}

.daysec__precise {
  display: inline-flex;
  gap: 5px;
  align-items: center;
  min-height: 28px;
  cursor: pointer;
}

.daysec__nav {
  margin-left: auto;
  text-decoration: none;
}

@media (max-width: 860px) {
  .daysec__head {
    padding: 10px;
  }
  .daysec__body {
    padding: 8px 10px 10px;
  }
  .daysec__del,
  .daysec__prefbtn {
    width: 32px;
    height: 32px;
  }
}
</style>
