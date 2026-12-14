<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue'
import { RouterView, useRoute } from 'vue-router'

import DialogHost from '@/components/DialogHost.vue'
import ToastHost from '@/components/ToastHost.vue'
import { useSettingsStore } from '@/stores/settings'

const SettingsPanel = defineAsyncComponent(() => import('@/components/SettingsPanel.vue'))

const route = useRoute()
const settings = useSettingsStore()

// 设置面板按需懒挂载：用户首次打开前不下载也不挂载它
const settingsMounted = ref(false)
watch(
  () => settings.open,
  (open) => {
    if (open) settingsMounted.value = true
  },
  { immediate: true },
)
</script>

<template>
  <RouterView v-slot="{ Component }">
    <Transition name="view" mode="out-in">
      <component :is="Component" :key="route.path" />
    </Transition>
  </RouterView>
  <ToastHost />
  <DialogHost />
  <SettingsPanel v-if="settingsMounted" />
</template>
