import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

// `base` 与 backend/app/config.py 的 frontend_prefix 保持严格一致（test_url_prefix.py 校验）。
export default defineConfig({
  base: '/tourplanopt/',
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/uploads': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/covers': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:8000',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    cssCodeSplit: true,
    rollupOptions: {
      output: {
        // 拆出稳定框架库与按需第三方包，提高浏览器长期缓存命中并大幅缩减首屏入口体积
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (id.includes('vue-router') || id.includes('pinia') || id.includes('/vue/') || id.includes('@vue/')) {
            return 'vendor-vue'
          }
          if (id.includes('lucide-vue-next')) return 'vendor-icons'
          if (id.includes('sortablejs')) return 'vendor-sortable'
          if (id.includes('@amap')) return 'vendor-amap'
        },
      },
    },
  },
})
