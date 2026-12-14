<script setup lang="ts">
/**
 * 自绘分段控件。原生 <select> 在 Windows 上会带一套系统箭头与下拉皮肤，跟 token 体系
 * 完全不搭，所以凡是「三选一」这种有限选项都用它。
 *
 * modelValue 走 string 而不是泛型：调用方拿的是 'driving' | 'walking' 这类联合类型，
 * 传进来时收窄、发出去时由调用方断言回去，比在 SFC 上开 generic 省事。
 */
export interface SegOption {
  value: string
  label: string
  hint?: string
}

defineProps<{
  modelValue: string
  options: readonly SegOption[]
  label: string
}>()

const emit = defineEmits<{ 'update:modelValue': [string] }>()
</script>

<template>
  <div class="seg" role="radiogroup" :aria-label="label">
    <button
      v-for="opt in options"
      :key="opt.value"
      class="seg__opt"
      :class="{ 'seg__opt--on': opt.value === modelValue }"
      type="button"
      role="radio"
      :aria-checked="opt.value === modelValue"
      @click="emit('update:modelValue', opt.value)"
    >
      <span class="seg__label">{{ opt.label }}</span>
      <span v-if="opt.hint" class="seg__hint tiny">{{ opt.hint }}</span>
    </button>
  </div>
</template>

<style scoped>
/* Airbnb / 现代画廊分段器：温润浅槽 + 纯白微影激活片，彻底去除多余模糊与沉重黑块 */
.seg {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 3px;
  padding: 3px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
}

.seg__opt {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  min-width: 0;
  padding: 6px 10px;
  color: var(--text-2);
  text-align: center;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease);
}

.seg__opt:hover:not(.seg__opt--on) {
  color: var(--text);
}

.seg__opt--on {
  color: var(--text);
  background: var(--surface);
  border-color: var(--border);
  box-shadow: var(--shadow-sm);
}

:global(:root[data-theme='dark']) .seg__opt--on {
  background: var(--surface-3);
  border-color: var(--hairline);
}

.seg__label {
  font-size: calc(13px * var(--fs-scale));
  font-weight: 600;
}

.seg__hint {
  color: var(--text-3);
}

.seg__opt--on .seg__hint {
  color: var(--text-2);
}

@media (max-width: 860px) {
  .seg__opt {
    min-height: 36px;
  }
  .seg__hint {
    overflow-wrap: anywhere;
  }
}
</style>
