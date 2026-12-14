import { createPinia } from 'pinia'
import { createApp } from 'vue'

import App from './App.vue'
import { useSettingsStore } from './stores/settings'
import { router } from './router'
import './styles/fonts.css'
import './styles/main.css'

const pinia = createPinia()
const app = createApp(App).use(pinia).use(router)

useSettingsStore(pinia)

app.mount('#app')

// PWA：仅在生产构建注册 service worker，开发期 HMR 不受干扰。
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* 注册失败不致命 */
    })
  })
}
