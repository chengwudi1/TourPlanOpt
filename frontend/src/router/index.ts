import { createRouter, createWebHistory } from 'vue-router'

export const router = createRouter({
  // BASE_URL 即 vite.config.ts 的 base（/tourplanopt/），三路由全部按需懒加载。
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'home', component: () => import('@/views/HomeView.vue') },
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue') },
    {
      path: '/trip/:tripId',
      name: 'trip',
      component: () => import('@/views/TripView.vue'),
      props: true,
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})
