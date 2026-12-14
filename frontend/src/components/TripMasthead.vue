<script setup lang="ts">
import { computed, ref } from 'vue'

import RouteArt from '@/components/RouteArt.vue'
import { ImagePlus, Pencil } from '@/components/icons'
import { useTripStore } from '@/stores/trip'
import type { CoverSource } from '@/types/domain'
import { formatMoney } from '@/utils/money'
import { countdownOf, formatDateRange } from '@/utils/tripstatus'
import { safeImgUrl } from '@/utils/uuid'

/**
 * 行程封面 Hero 卡片（Airbnb 暖白画廊版）：
 * 位于左栏滚动流顶部，自然随列表上滚，绝不挤压地图容器引发 WebGL 重绘闪烁；
 * 彻底移除 GSAP 与 OGL 30fps shader，改用极轻纯 CSS 入场与高质感渐变遮罩。
 */
const emit = defineEmits<{ rename: []; pickCover: [] }>()

const store = useTripStore()

const title = computed(() => store.trip?.title ?? '')
const city = computed(() => store.trip?.city ?? '')
const cover = computed(() => safeImgUrl(store.coverPhoto))
const brokenUrl = ref('')
const hasPhoto = computed(() => !!cover.value && brokenUrl.value !== cover.value)
const coverSource = computed<CoverSource>(() => store.coverSource)

function onImgError() {
  brokenUrl.value = cover.value
}

const dateSpan = computed(() => {
  const dates = store.days
    .map((d) => d.date)
    .filter((x): x is string => !!x)
    .sort()
  return { start: dates[0] ?? null, end: dates.at(-1) ?? null }
})
const dateRange = computed(() => formatDateRange(dateSpan.value.start, dateSpan.value.end))
const countdown = computed(() => countdownOf(dateSpan.value.start, dateSpan.value.end))

const metaLine = computed(() => {
  const parts: string[] = []
  if (store.days.length) parts.push(`${store.days.length} 天`)
  if (dateRange.value) parts.push(dateRange.value)
  if (store.places.length) parts.push(`${store.places.length} 个地点`)
  if (store.participants.length > 1) parts.push(`${store.participants.length} 人同行`)
  if (store.spentCents) parts.push(`已记 ${formatMoney(store.spentCents)}`)
  return parts.join(' · ')
})
</script>

<template>
  <section
    class="mast"
    :class="{ 'mast--photo': hasPhoto, 'mast--nophoto': !hasPhoto }"
    :data-cover-source="coverSource"
    aria-label="行程封面与概要"
  >
    <div v-if="hasPhoto" class="mast__ph">
      <img
        class="mast__img"
        :src="cover"
        alt=""
        decoding="async"
        fetchpriority="high"
        referrerpolicy="no-referrer"
        @error="onImgError"
      />
    </div>
    <div v-else class="mast__art" aria-hidden="true">
      <RouteArt />
    </div>

    <div class="mast__top">
      <div class="mast__badges">
        <span v-if="city" class="mast__city">{{ city }}</span>
        <span v-if="countdown.label" class="mast__pill" :class="`mast__pill--${countdown.tone}`">
          {{ countdown.label }}
        </span>
      </div>
      <button
        class="mast__cchip tap-pad"
        type="button"
        title="更换行程封面"
        @click="emit('pickCover')"
      >
        <ImagePlus class="ic" :size="13" /> 换封面
      </button>
    </div>

    <div class="mast__stack">
      <h2 class="mast__title">
        <button
          class="mast__name tap-pad"
          type="button"
          :title="title ? '点击重命名行程' : '点击设置行程名'"
          @click="emit('rename')"
        >
          <span class="mast__nametext">{{ title || '未命名行程' }}</span>
          <Pencil class="mast__pencil" :size="13" aria-hidden="true" />
        </button>
      </h2>
      <p v-if="metaLine" class="mast__meta">{{ metaLine }}</p>
    </div>
  </section>
</template>

<style scoped>
.mast {
  position: relative;
  isolation: isolate;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 168px;
  padding: 12px 14px 14px;
  overflow: hidden;
  background: var(--surface-2);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-sm);
}

.mast__ph,
.mast__art {
  position: absolute;
  inset: 0;
  z-index: -2;
}

.mast__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  transition: transform 0.6s var(--ease-out);
}
.mast:hover .mast__img {
  transform: scale(1.03);
}

.mast--photo::after {
  position: absolute;
  inset: 0;
  z-index: -1;
  content: '';
  background: var(--scrim-hero);
  pointer-events: none;
}

.mast--nophoto {
  background: linear-gradient(145deg, var(--accent-soft) 0%, var(--surface-2) 100%);
  border: 1px solid var(--border);
}
.mast--nophoto .mast__art {
  color: var(--accent);
  opacity: 0.4;
}

.mast__top {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.mast__badges {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
}

.mast__city,
.mast__pill {
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 9px;
  font-size: calc(12px * var(--fs-scale));
  font-weight: 600;
  border-radius: var(--radius-pill);
  letter-spacing: 0.01em;
}

.mast--photo .mast__city {
  color: #ffffff;
  background: rgba(18, 20, 24, 0.56);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
.mast--nophoto .mast__city {
  color: var(--accent-strong);
  background: var(--surface);
  border: 1px solid var(--border);
}

.mast__pill {
  color: #ffffff;
  background: var(--photo-scrim);
}
.mast__pill--soon {
  background: var(--photo-soon);
}
.mast__pill--live {
  background: var(--photo-live);
}
.mast__pill--past {
  background: var(--photo-past);
}

.mast__cchip {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  height: 26px;
  padding: 0 10px;
  font-size: calc(12px * var(--fs-scale));
  font-weight: 500;
  color: #ffffff;
  background: rgba(18, 20, 24, 0.52);
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: var(--radius-pill);
  transition: background var(--dur-fast) var(--ease);
}
.mast__cchip:hover {
  background: rgba(18, 20, 24, 0.74);
}
.mast--nophoto .mast__cchip {
  color: var(--text-2);
  background: var(--surface);
  border-color: var(--border);
}
.mast--nophoto .mast__cchip:hover {
  color: var(--text);
  background: var(--surface-hover);
}

.mast__stack {
  display: flex;
  flex-direction: column;
  gap: 4px;
  animation: rise-in var(--dur-reveal) var(--ease-out) backwards;
}

.mast__title {
  margin: 0;
  font-size: calc(20px * var(--fs-scale));
  font-weight: 700;
  line-height: 1.25;
}

.mast__name {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  max-width: 100%;
  padding: 0;
  color: #ffffff;
  text-align: left;
  background: none;
  border: 0;
}
.mast--nophoto .mast__name {
  color: var(--text);
}

.mast__nametext {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mast__pencil {
  flex: 0 0 auto;
  opacity: 0.65;
  transition: opacity var(--dur-fast) var(--ease);
}
.mast__name:hover .mast__pencil {
  opacity: 1;
}

.mast__meta {
  margin: 0;
  font-size: calc(12.5px * var(--fs-scale));
  color: rgba(255, 255, 255, 0.88);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mast--nophoto .mast__meta {
  color: var(--text-2);
}

@media (max-width: 860px) {
  .mast {
    min-height: 144px;
    padding: 10px 12px 12px;
    border-radius: var(--radius);
  }
  .mast__title {
    font-size: calc(18px * var(--fs-scale));
  }
}
</style>
