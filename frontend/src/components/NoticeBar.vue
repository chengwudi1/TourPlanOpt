<script setup lang="ts">
/**
 * 站内公告条：未登录行程的保留期（政策与判据在 backend/app/retention.py，天数在
 * settings.guest_trip_retention_days——改那个数必须回来改这里的文案，两处说的是同一件事）。
 *
 * 首屏出现、可关掉，关掉记在本机：公告不是弹窗，读过一次的人不该每次回首页都被拦一下。
 * 已登录状态下不会显示（账号下行程长期保留）。
 */
import { computed, ref } from 'vue'

import { Timer, X } from '@/components/icons'
import { useAuthStore } from '@/stores/auth'

const props = withDefaults(
  defineProps<{
    /** 在首页展示时附带「立即登录」快捷入口；登录页自身无需展示该链接。 */
    showLoginAction?: boolean
  }>(),
  { showLoginAction: false },
)

const auth = useAuthStore()
const KEY = 'tourplanopt.notice.guest-retention.v1'

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

const off = ref(wasDismissed())
const visible = computed(() => !off.value && !(auth.loaded && auth.user))

function dismiss() {
  off.value = true
  try {
    localStorage.setItem(KEY, '1')
  } catch {
    // 隐私模式写不进只影响下次回来再看到，不阻碍关闭动作
  }
}
</script>

<template>
  <aside v-if="visible" class="notice" role="note" aria-label="公告">
    <span class="notice__badge" aria-hidden="true">
      <Timer :size="14" />
    </span>
    <p class="notice__body">
      <b class="notice__title">未登录行程保留 7 天</b>
      <span>未登录创建的行程若超过 7 天未打开或编辑会自动清理；登录后打开一次即可长期保留。</span>
      <RouterLink v-if="props.showLoginAction" class="notice__link" :to="{ name: 'login' }">
        去登录
      </RouterLink>
    </p>
    <button
      class="notice__close tap-pad"
      type="button"
      title="不再提示"
      aria-label="不再提示这条公告"
      @click="dismiss"
    >
      <X :size="14" />
    </button>
  </aside>
</template>

<style scoped>
.notice {
  display: flex;
  gap: var(--s3);
  align-items: center;
  padding: 10px 10px 10px 14px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
}

.notice__badge {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 26px;
  height: 26px;
  color: var(--ember-deep);
  background: var(--ember-soft);
  border-radius: 50%;
}

.notice__body {
  flex: 1 1 auto;
  min-width: 0;
  margin: 0;
  color: var(--text-2);
  font-size: var(--t-meta);
  line-height: 1.5;
}

.notice__title {
  margin-right: 6px;
  color: var(--text);
  font-weight: 600;
}

.notice__link {
  display: inline-block;
  margin-left: 8px;
  font-weight: 600;
  color: var(--accent-strong);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--accent-strong) 36%, transparent);
  transition: border-color var(--dur-fast) var(--ease);
}
.notice__link:hover {
  border-bottom-color: currentColor;
}

.notice__close {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.notice__close:hover {
  background: var(--surface-2);
  color: var(--text);
}

@media (max-width: 860px) {
  .notice {
    align-items: flex-start;
  }
  .notice__badge {
    margin-top: 2px;
  }
}
</style>
