<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useReduceMotion } from '@/composables/useReduceMotion'

/**
 * 轻量高性能全屏「满屏缓推」动态风景背景：
 * - 双缓冲 A/B 两图层交叉接力（替代原版 6 层常驻大图），显存占用降 67%；
 * - 作用域严格限定于首页与登录页，行程页彻底零负担；
 * - t=0 首屏仅请求第 1 张底图，后续风景照于空闲阶段预先异步解码再柔和淡入；
 * - 全程运行于 GPU transform/opacity 合成层，切后台或开启减动效自动暂停。
 */
const PHOTOS = [
  'bg-mist.jpg',
  'bg-lake.jpg',
  'bg-valley.jpg',
  'bg-coast.jpg',
  'bg-ridge.jpg',
  'bg-meadow.jpg',
].map((name) => `${import.meta.env.BASE_URL}bg/${name}`)

const SLIDE_INTERVAL_MS = 14_000
const PREFETCH_LEAD_MS = 2_500

interface SlotState {
  src: string
  active: boolean
  animKey: number
}

interface Props {
  /** 背景氛围档位：ambient=柔雾景深（默认）/ vivid=清晰实景 */
  mode?: 'ambient' | 'vivid'
}

const props = withDefaults(defineProps<Props>(), {
  mode: 'ambient',
})

const rootRef = ref<HTMLElement | null>(null)
const reduce = useReduceMotion()

const slots = ref<[SlotState, SlotState]>([
  { src: PHOTOS[0], active: true, animKey: 1 },
  { src: '', active: false, animKey: 0 },
])

let activeSlot: 0 | 1 = 0
let photoIdx = 0
let animSeq = 1
let disposed = false
let cycleTimer: ReturnType<typeof setTimeout> | null = null
let prefetchTimer: ReturnType<typeof setTimeout> | null = null
let rafId: number | null = null
let nextX = 0
let nextY = 0

function preloadImage(src: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      if (typeof img.decode === 'function') {
        img.decode().catch(() => undefined).finally(() => resolve(true))
      } else {
        resolve(true)
      }
    }
    img.onerror = () => resolve(false)
    img.src = src
  })
}

function clearTimers(): void {
  if (cycleTimer !== null) {
    clearTimeout(cycleTimer)
    cycleTimer = null
  }
  if (prefetchTimer !== null) {
    clearTimeout(prefetchTimer)
    prefetchTimer = null
  }
}

function scheduleNext(): void {
  clearTimers()
  if (disposed || reduce.value || document.hidden) return

  const nextIdx = (photoIdx + 1) % PHOTOS.length
  const nextSrc = PHOTOS[nextIdx]

  prefetchTimer = setTimeout(() => {
    if (disposed || reduce.value || document.hidden) return
    void preloadImage(nextSrc)
  }, Math.max(1000, SLIDE_INTERVAL_MS - PREFETCH_LEAD_MS))

  cycleTimer = setTimeout(async () => {
    if (disposed || reduce.value || document.hidden) return
    const ok = await preloadImage(nextSrc)
    if (disposed || reduce.value || document.hidden || !ok) {
      scheduleNext()
      return
    }
    const nextSlot: 0 | 1 = activeSlot === 0 ? 1 : 0
    const nextPair: [SlotState, SlotState] = [{ ...slots.value[0] }, { ...slots.value[1] }]
    nextPair[nextSlot] = {
      src: nextSrc,
      active: true,
      animKey: ++animSeq,
    }
    nextPair[activeSlot].active = false
    slots.value = nextPair
    activeSlot = nextSlot
    photoIdx = nextIdx
    scheduleNext()
  }, SLIDE_INTERVAL_MS)
}

function onVisibilityChange(): void {
  if (document.hidden) {
    clearTimers()
  } else {
    scheduleNext()
  }
}

function applyEcho(): void {
  rafId = null
  const el = rootRef.value
  if (!el || reduce.value) return
  el.style.setProperty('--mx', nextX.toFixed(4))
  el.style.setProperty('--my', nextY.toFixed(4))
}

function onPointerMove(e: PointerEvent): void {
  if (reduce.value || e.pointerType !== 'mouse') return
  nextX = (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1
  nextY = (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1
  if (rafId === null) {
    rafId = requestAnimationFrame(applyEcho)
  }
}

function clearEcho(): void {
  if (rafId !== null) {
    cancelAnimationFrame(rafId)
    rafId = null
  }
  const el = rootRef.value
  el?.style.removeProperty('--mx')
  el?.style.removeProperty('--my')
}

watch(reduce, (off) => {
  if (off) {
    clearTimers()
    clearEcho()
  } else {
    scheduleNext()
  }
})

onMounted(() => {
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pointermove', onPointerMove, { passive: true })
  document.documentElement.addEventListener('pointerleave', clearEcho)
  scheduleNext()
})

onBeforeUnmount(() => {
  disposed = true
  clearTimers()
  clearEcho()
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('pointermove', onPointerMove)
  document.documentElement.removeEventListener('pointerleave', clearEcho)
})
</script>

<template>
  <div ref="rootRef" :class="['pback', `pback--${props.mode}`]" aria-hidden="true">
    <div
      v-for="(slot, idx) in slots"
      :key="idx"
      class="pback__slot"
      :class="{ 'pback__slot--on': slot.active }"
    >
      <div
        v-if="slot.src"
        :key="slot.animKey"
        class="pback__img"
        :style="{ backgroundImage: `url('${slot.src}')` }"
      />
    </div>
    <div class="pback__veil" />
  </div>
</template>

<style scoped>
.pback {
  position: fixed;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;
  background: var(--bg);
}

.pback__slot {
  position: absolute;
  inset: -6%;
  opacity: 0;
  transition: opacity 2.6s cubic-bezier(0.32, 0.08, 0.24, 1);
  will-change: opacity;
}

.pback__slot--on {
  opacity: 1;
}

.pback__img {
  position: absolute;
  inset: 0;
  background-position: center;
  background-size: cover;
  translate: calc(var(--mx, 0) * 10px) calc(var(--my, 0) * 6px);
  transition: translate 700ms var(--ease-out), filter 480ms var(--ease-out);
  animation: pback-kb 18s ease-out forwards;
  will-change: transform;
}

.pback--ambient .pback__img {
  filter: blur(8px) saturate(110%);
}

.pback--vivid .pback__img {
  filter: none;
}

.pback__veil {
  position: absolute;
  inset: 0;
  transition: background 480ms var(--ease-out);
  /* 柔雾氛围（默认）：保留远山云雾与色温流动，同时托住暖白画廊字距与留白感 */
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--bg) 56%, transparent) 0%,
    color-mix(in srgb, var(--bg) 34%, transparent) 34%,
    color-mix(in srgb, var(--bg) 46%, transparent) 68%,
    color-mix(in srgb, var(--bg) 68%, transparent) 100%
  );
}

:root[data-theme='dark'] .pback__veil {
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--bg) 68%, transparent) 0%,
    color-mix(in srgb, var(--bg) 44%, transparent) 34%,
    color-mix(in srgb, var(--bg) 52%, transparent) 68%,
    color-mix(in srgb, var(--bg) 74%, transparent) 100%
  );
}

.pback--vivid .pback__veil {
  /* 清晰风景：极淡薄纱过渡，还原完整山林光线细节 */
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--bg) 32%, transparent) 0%,
    color-mix(in srgb, var(--bg) 8%, transparent) 32%,
    color-mix(in srgb, var(--bg) 12%, transparent) 66%,
    color-mix(in srgb, var(--bg) 46%, transparent) 100%
  );
}

:root[data-theme='dark'] .pback--vivid .pback__veil {
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--bg) 58%, transparent) 0%,
    color-mix(in srgb, var(--bg) 32%, transparent) 32%,
    color-mix(in srgb, var(--bg) 28%, transparent) 66%,
    color-mix(in srgb, var(--bg) 64%, transparent) 100%
  );
}

@keyframes pback-kb {
  from {
    transform: scale3d(1.03, 1.03, 1) translate3d(0, 0, 0);
  }
  to {
    transform: scale3d(1.1, 1.1, 1) translate3d(-1%, -0.6%, 0);
  }
}

:root[data-motion='off'] .pback__img {
  animation: none;
  transform: scale3d(1.03, 1.03, 1);
}

@media (prefers-reduced-motion: reduce) {
  .pback__img {
    animation: none;
    transform: scale3d(1.03, 1.03, 1);
  }
}
</style>
