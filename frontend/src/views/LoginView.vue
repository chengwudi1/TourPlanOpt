<script setup lang="ts">
/**
 * 登录 / 注册页：延续首页「自然风景 + 暖白微磨砂画廊」统一视觉体系。
 *
 * 构图结构与首页 HomeHero 一脉相承：
 * - 底层复用 PhotoBackdrop（遵循设置里的「首页背景」档位，默认清晰风景），消除首页 ↔ 登录页跨页割裂；
 * - 顶部保留同源轻玻璃导航条，居中陈列双栏精装大卡：左栏为暖调行程时间线手账预览，右栏为账号表单；
 * - 所有入场动画均采用「自然态 = 终态 + backwards」，减动效下直接保持完整可读状态。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'

import { ArrowLeft, CalendarDays, Compass, Eye, EyeOff, LoaderCircle, LogIn, Lock, MapPin, User, Users } from '@/components/icons'
import NoticeBar from '@/components/NoticeBar.vue'
import PhotoBackdrop from '@/components/PhotoBackdrop.vue'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'

type Mode = 'login' | 'register'

const PINS = [
  { time: '09:20', name: '茅家埠茶肆', meta: '落脚歇脚 · 本地人清茶座', tone: 1 },
  { time: '10:50', name: '杨公堤 · 里虹桥', meta: '林荫慢行 18 分钟', tone: 2 },
  { time: '13:00', name: '花港观鱼', meta: '红鱼池畔 · 无需预约', tone: 3 },
  { time: '15:30', name: '雷峰塔 · 夕照', meta: '建议 16:30 前入园看日落', tone: 6 },
] as const

const auth = useAuthStore()
const settings = useSettingsStore()
const route = useRoute()
const router = useRouter()

const mode = ref<Mode>('login')
const name = ref('')
const password = ref('')
const showPwd = ref(false)
const done = ref(false)
const frozen = ref(false)
const cardEl = ref<HTMLElement | null>(null)
let stampTimer = 0

const backdropMode = computed(() => settings.prefs.backdrop)
const showBackdrop = computed(() => backdropMode.value !== 'solid')

const isRegister = computed(() => mode.value === 'register')
const heading = computed(() => (isRegister.value ? '欢迎加入' : '登录账号'))
const sub = computed(() =>
  isRegister.value
    ? '注册后自动同步当前设备行程，换设备登录即可找回。'
    : '登录后可跨设备找回行程；未登录也随时创建与多人协同。',
)
const goLabel = computed(() => (isRegister.value ? '注册并登录' : '登录'))
const pwdLabel = computed(() => (isRegister.value ? '密码（至少 6 位）' : '密码'))
const errText = computed(() => auth.error?.message ?? '')
const canSubmit = computed(
  () => name.value.trim() !== '' && password.value.length >= 6 && !auth.busy && !done.value,
)

/** next 只接受站内绝对路径，拦截 //host 类协议相对开放重定向。 */
function safeNext(): string {
  const raw = route.query.next
  const v = Array.isArray(raw) ? raw[0] : raw
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') ? v : ''
}

function leave() {
  const next = safeNext()
  if (next) {
    router.replace(next)
    return
  }
  if (typeof router.options.history.state.back === 'string') router.back()
  else router.replace({ name: 'home' })
}

async function submit() {
  if (!canSubmit.value) return
  try {
    if (isRegister.value) await auth.register(name.value.trim(), password.value)
    else await auth.login(name.value.trim(), password.value)
    password.value = ''
    done.value = true
    stampTimer = window.setTimeout(leave, 620)
  } catch {
    /* 报错内容由 auth.error 提供，watch 负责触发轻微晃动反馈 */
  }
}

watch(
  () => auth.error,
  (err) => {
    const el = cardEl.value
    if (!err || !el) return
    el.classList.remove('authsheet--shake')
    void el.offsetWidth
    el.classList.add('authsheet--shake')
  },
)

watch(mode, () => {
  auth.error = null
})

function onVisibility() {
  frozen.value = document.hidden
}

onMounted(async () => {
  document.addEventListener('visibilitychange', onVisibility)
  onVisibility()
  if (!auth.loaded) await auth.load()
  if (auth.user) leave()
})

onBeforeUnmount(() => {
  window.clearTimeout(stampTimer)
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <div
    class="login"
    :class="{
      'login--backdrop': showBackdrop,
      [`login--${backdropMode}`]: true,
      'login--frozen': frozen,
    }"
  >
    <PhotoBackdrop v-if="showBackdrop" :mode="backdropMode === 'vivid' ? 'vivid' : 'ambient'" />

    <!-- 同源轻玻璃顶栏：保证从首页进入时空间连续不断裂 -->
    <header class="logbar">
      <div class="logbar__inner">
        <RouterLink class="logbar__brand" to="/">
          <span class="logbar__mark" aria-hidden="true">
            <Compass :size="15" />
          </span>
          <span>TourPlanOpt</span>
        </RouterLink>
        <button class="btn btn--sm btn--ghost logbar__back" type="button" @click="leave">
          <ArrowLeft class="ic" :size="14" /> 返回行程列表
        </button>
      </div>
    </header>

    <main class="login__main">
      <div class="login__stage">
        <NoticeBar class="login__notice" />

        <div ref="cardEl" class="authsheet card reveal reveal--lg">
          <!-- ============ 左：暖白画廊旅程手账预览 ============ -->
          <section class="showcase" aria-label="周末行程示例预览">
            <div class="showcase__top">
              <span class="showcase__badge">周末参考路线 · 杭州西湖</span>
              <h1 class="showcase__title">让一趟周末行程安排明白</h1>
              <p class="showcase__sub">分享链接即可协同编辑，账号仅用于跨设备同步与安全找回。</p>
            </div>

            <ol class="timeline" aria-hidden="true">
              <li
                v-for="(pin, idx) in PINS"
                :key="pin.time"
                class="tstop"
                :class="`tstop--t${pin.tone}`"
                :style="{ '--i': idx }"
              >
                <span class="tstop__dot" />
                <div class="tstop__card">
                  <span class="tstop__time">{{ pin.time }}</span>
                  <div class="tstop__info">
                    <strong class="tstop__name">{{ pin.name }}</strong>
                    <span class="tstop__meta">{{ pin.meta }}</span>
                  </div>
                </div>
              </li>
            </ol>

            <div class="showcase__stats">
              <span><MapPin class="ic" :size="13" /> <b>4</b> 个地点</span>
              <span><CalendarDays class="ic" :size="13" /> <b>1</b> 天行程</span>
              <span><Users class="ic" :size="13" /> <b>3</b> 人协同</span>
            </div>
          </section>

          <!-- ============ 右：登录 / 注册表单 ============ -->
          <section class="authpanel">
            <div class="seg" role="radiogroup" aria-label="账号操作">
              <button
                class="seg__opt"
                :class="{ 'seg__opt--on': !isRegister }"
                type="button"
                role="radio"
                :aria-checked="!isRegister"
                @click="mode = 'login'"
              >
                登录
              </button>
              <button
                class="seg__opt"
                :class="{ 'seg__opt--on': isRegister }"
                type="button"
                role="radio"
                :aria-checked="isRegister"
                @click="mode = 'register'"
              >
                注册
              </button>
            </div>

            <div class="authpanel__heading">
              <h2>{{ heading }}</h2>
              <p>{{ sub }}</p>
            </div>

            <form class="authform" @submit.prevent="submit">
              <div class="field">
                <input
                  id="login-name"
                  v-model="name"
                  class="field__input"
                  type="text"
                  placeholder=" "
                  maxlength="20"
                  autocomplete="username"
                  :disabled="done"
                />
                <label class="field__label" for="login-name">昵称</label>
                <span class="field__icon" aria-hidden="true"><User :size="16" /></span>
              </div>

              <div class="field" :class="{ 'field--error': !!errText }">
                <input
                  id="login-pwd"
                  v-model="password"
                  class="field__input"
                  :type="showPwd ? 'text' : 'password'"
                  placeholder=" "
                  :autocomplete="isRegister ? 'new-password' : 'current-password'"
                  :disabled="done"
                />
                <label class="field__label" for="login-pwd">{{ pwdLabel }}</label>
                <span class="field__icon" aria-hidden="true"><Lock :size="16" /></span>
                <button
                  class="field__eye"
                  type="button"
                  :title="showPwd ? '隐藏密码' : '显示密码'"
                  :aria-label="showPwd ? '隐藏密码' : '显示密码'"
                  @click="showPwd = !showPwd"
                >
                  <Eye v-if="showPwd" :size="16" />
                  <EyeOff v-else :size="16" />
                </button>
              </div>

              <p v-if="errText" class="err" role="alert">{{ errText }}</p>

              <button class="btn btn--primary go" type="submit" :disabled="!canSubmit">
                <LoaderCircle v-if="auth.busy" class="go__spin" :size="15" />
                <LogIn v-else :size="15" />
                <span>{{ goLabel }}</span>
              </button>

              <p class="exit">
                <RouterLink class="exit__link" :to="{ name: 'home' }">暂不登录，返回行程列表</RouterLink>
              </p>
            </form>

            <div v-if="done" class="stamp" aria-hidden="true"><span>已登录</span></div>
          </section>
        </div>
      </div>
    </main>
  </div>
</template>

<style scoped>
.login {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 100%;
  background:
    radial-gradient(ellipse 90% 340px at 50% 0%, color-mix(in srgb, var(--surface) 74%, transparent), transparent),
    var(--bg);
}

.login--backdrop {
  background: transparent;
}

/* ---------- 顶栏（与首页 homebar 保持严格同源） ---------- */
.logbar {
  position: sticky;
  top: 0;
  z-index: var(--z-nav);
  flex: 0 0 var(--header-total-h);
  height: var(--header-total-h);
  padding: var(--sat) 24px 0;
  background: var(--glass);
  -webkit-backdrop-filter: blur(10px);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}

.login--backdrop .logbar {
  border-bottom-color: var(--glass-border);
}

.logbar__inner {
  display: flex;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  max-width: 1120px;
  height: 100%;
  margin: 0 auto;
}

.logbar__brand {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  font-family: var(--font-display);
  font-size: calc(16px * var(--fs-scale));
  font-weight: 700;
  letter-spacing: var(--ls-tight);
  color: var(--text);
  text-decoration: none;
}

.logbar__mark {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  color: var(--accent-ink);
  background: var(--accent);
  border-radius: 50%;
}

/* ---------- 居中双栏画廊舞台 ---------- */
.login__main {
  position: relative;
  z-index: 1;
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  justify-content: center;
  padding: 28px 24px 44px;
}

.login__stage {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: min(940px, 100%);
}

.login.login--backdrop :deep(.login__notice) {
  background: color-mix(in srgb, var(--surface) 90%, transparent);
  border-color: var(--glass-border);
  -webkit-backdrop-filter: blur(12px);
  backdrop-filter: blur(12px);
  box-shadow: var(--shadow-sm), var(--edge);
}

.login.login--vivid :deep(.login__notice) {
  background: color-mix(in srgb, var(--surface) 92%, transparent);
}

/* 主精装双拼画廊卡 */
.authsheet {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1.08fr) minmax(320px, 1fr);
  overflow: hidden;
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-modal);
}

.login.login--backdrop .authsheet {
  background: transparent;
  border-color: var(--glass-border);
  -webkit-backdrop-filter: blur(16px);
  backdrop-filter: blur(16px);
  box-shadow: var(--shadow-modal), var(--edge);
}

.authsheet--shake {
  animation: shake 320ms var(--ease-out);
}

@keyframes shake {
  0%,
  100% {
    transform: translateX(0);
  }
  20% {
    transform: translateX(-6px);
  }
  40% {
    transform: translateX(6px);
  }
  60% {
    transform: translateX(-4px);
  }
  80% {
    transform: translateX(3px);
  }
}

/* ---------- 左栏：暖调编辑风路线手账区 ---------- */
.showcase {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 32px 30px 26px;
  background:
    radial-gradient(ellipse 85% 65% at 12% 0%, color-mix(in srgb, var(--accent-soft) 72%, transparent), transparent 68%),
    color-mix(in srgb, var(--surface-2) 92%, transparent);
  border-right: 1px solid var(--border);
}

.login--backdrop .showcase {
  background:
    radial-gradient(ellipse 85% 65% at 12% 0%, color-mix(in srgb, var(--accent-soft) 65%, transparent), transparent 68%),
    color-mix(in srgb, var(--surface-2) 86%, transparent);
}

.showcase__top {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.showcase__badge {
  align-self: flex-start;
  padding: 3px 10px;
  font-size: var(--t-micro);
  font-weight: 600;
  color: var(--accent-strong);
  background: var(--accent-soft);
  border-radius: var(--radius-pill);
}

.showcase__title {
  font-family: var(--font-display);
  font-size: clamp(23px, 2.5vw, 30px);
  font-weight: 700;
  line-height: 1.22;
  letter-spacing: var(--ls-display);
  color: var(--text);
}

.showcase__sub {
  margin: 0;
  font-size: calc(13px * var(--fs-scale));
  line-height: 1.55;
  color: var(--text-2);
}

/* 手账时间线节点列 */
.timeline {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 0 2px 22px;
  margin: 0;
  list-style: none;
}

.timeline::before {
  position: absolute;
  top: 16px;
  bottom: 16px;
  left: 6px;
  width: 2px;
  content: '';
  background: repeating-linear-gradient(
    180deg,
    color-mix(in srgb, var(--accent) 42%, transparent) 0 5px,
    transparent 5px 10px
  );
}

.tstop {
  position: relative;
  animation: stop-in 380ms var(--ease-out) calc(var(--i, 0) * 70ms) backwards;
}

@keyframes stop-in {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
}

.tstop__dot {
  position: absolute;
  top: 50%;
  left: -22px;
  width: 14px;
  height: 14px;
  background: var(--surface);
  border: 3px solid var(--stop-color, var(--ramp-1));
  border-radius: 50%;
  transform: translateY(-50%);
  box-shadow: var(--shadow-sm);
}

.tstop__card {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 10px 13px;
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  transition:
    transform var(--dur) var(--ease-out),
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur) var(--ease);
}

.tstop__card:hover {
  border-color: var(--hairline);
  box-shadow: var(--shadow-md);
  transform: translateX(3px);
}

.tstop__time {
  flex: 0 0 auto;
  padding: 2px 8px;
  font-family: var(--mono);
  font-size: var(--t-micro);
  font-weight: 600;
  color: var(--stop-ink, var(--ramp-1-deep));
  background: var(--stop-soft, var(--ramp-1-soft));
  border-radius: var(--radius-pill);
}

.tstop__info {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.tstop__name {
  font-size: calc(13.5px * var(--fs-scale));
  font-weight: 600;
  color: var(--text);
}

.tstop__meta {
  font-size: var(--t-micro);
  color: var(--text-3);
}

.tstop--t1 {
  --stop-color: var(--ramp-1);
  --stop-soft: var(--ramp-1-soft);
  --stop-ink: var(--ramp-1-deep);
}
.tstop--t2 {
  --stop-color: var(--ramp-2);
  --stop-soft: var(--ramp-2-soft);
  --stop-ink: var(--ramp-2-deep);
}
.tstop--t3 {
  --stop-color: var(--ramp-3);
  --stop-soft: var(--ramp-3-soft);
  --stop-ink: var(--ramp-3-deep);
}
.tstop--t6 {
  --stop-color: var(--ramp-6);
  --stop-soft: var(--ramp-6-soft);
  --stop-ink: var(--ramp-6-deep);
}

.showcase__stats {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  align-items: center;
  padding-top: 12px;
  margin-top: auto;
  font-size: var(--t-meta);
  color: var(--text-2);
  border-top: 1px dashed var(--border);
}

.showcase__stats span {
  display: inline-flex;
  gap: 5px;
  align-items: center;
}

.showcase__stats b {
  font-weight: 700;
  color: var(--text);
}

/* ---------- 右栏：登录 / 注册表单区 ---------- */
.authpanel {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: center;
  padding: 34px 34px 30px;
  background: var(--surface);
}

.login--backdrop .authpanel {
  background: color-mix(in srgb, var(--surface) 93%, transparent);
}

.seg {
  display: flex;
  gap: 3px;
  padding: 3px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
}

.seg__opt {
  flex: 1 1 0;
  padding: 7px 12px;
  font: inherit;
  font-size: var(--t-meta);
  font-weight: 500;
  color: var(--text-2);
  letter-spacing: var(--ls-label);
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-pill);
  transition:
    color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease);
}

.seg__opt:hover:not(.seg__opt--on) {
  color: var(--text);
}

.seg__opt--on {
  font-weight: 700;
  color: var(--text);
  background: var(--surface);
  border-color: var(--border);
  box-shadow: var(--shadow-sm);
}

:global(:root[data-theme='dark']) .seg__opt--on {
  background: var(--surface-3);
  border-color: var(--hairline);
}

.authpanel__heading {
  margin: 22px 0 18px;
}

.authpanel__heading h2 {
  margin: 0 0 6px;
  font-family: var(--font-display);
  font-size: var(--t-h1);
  font-weight: 700;
  line-height: var(--lh-tight);
  letter-spacing: var(--ls-display);
}

.authpanel__heading p {
  margin: 0;
  font-size: var(--t-meta);
  line-height: 1.55;
  color: var(--text-2);
}

.authform {
  display: flex;
  flex-direction: column;
}

.field {
  position: relative;
  margin-bottom: 14px;
}

.field__input {
  width: 100%;
  padding: 21px 44px 7px 40px;
  font: inherit;
  font-size: var(--t-body);
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
  transition:
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease);
}

.field__input:hover {
  border-color: var(--text-3);
}

.field__input:focus {
  outline: none;
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 14%, transparent);
}

.field__input:focus-visible {
  outline: none;
}

.field__input:disabled {
  opacity: 0.6;
}

.field__label {
  position: absolute;
  top: 50%;
  left: 41px;
  font-size: var(--t-body);
  color: var(--text-3);
  pointer-events: none;
  transform: translateY(-50%);
  transition:
    top var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease),
    font-size var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.field__input:focus + .field__label,
.field__input:not(:placeholder-shown) + .field__label {
  top: 8px;
  font-size: var(--t-micro);
  color: var(--accent-strong);
  letter-spacing: var(--ls-label);
  transform: none;
}

.field__icon {
  position: absolute;
  top: 50%;
  left: 13px;
  color: var(--text-3);
  pointer-events: none;
  transform: translateY(-50%);
}

.field__input:focus ~ .field__icon {
  color: var(--accent-strong);
}

.field__eye {
  position: absolute;
  top: 50%;
  right: 6px;
  display: grid;
  place-items: center;
  padding: 6px;
  color: var(--text-3);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 8px;
  transform: translateY(-50%);
}

.field__eye:hover {
  color: var(--text-2);
  background: color-mix(in srgb, var(--text) 8%, transparent);
}

.field--error .field__input {
  border-color: var(--danger);
}

.err {
  padding: 7px 11px;
  margin: -4px 0 14px;
  font-size: var(--t-meta);
  color: var(--danger);
  background: var(--danger-soft);
  border-radius: var(--radius-xs);
}

.go {
  justify-content: center;
  width: 100%;
  padding: 12px 14px;
  margin-top: 4px;
  font-size: calc(15px * var(--fs-scale));
}

.go__spin {
  animation: spin 900ms linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

.exit {
  margin: 16px 0 0;
  font-size: var(--t-meta);
  text-align: center;
}

.exit__link {
  color: var(--accent-strong);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--accent-strong) 40%, transparent);
}

.exit__link:hover {
  border-bottom-color: currentColor;
}

/* 登录成功印章 */
.stamp {
  position: absolute;
  right: 22px;
  bottom: 22px;
  display: grid;
  place-items: center;
  width: 66px;
  height: 52px;
  font-family: var(--font-display);
  font-size: calc(15px * var(--fs-scale));
  font-weight: 700;
  color: var(--accent-strong);
  letter-spacing: var(--ls-label);
  pointer-events: none;
  background: var(--surface);
  border: 2px solid var(--accent-strong);
  border-radius: 12px;
  transform: rotate(-12deg);
  animation: stamp-in 200ms var(--ease-pop) backwards;
}

@keyframes stamp-in {
  from {
    opacity: 0;
    transform: rotate(-12deg) scale(1.4);
  }
}

.login--frozen .go__spin {
  animation-play-state: paused;
}

/* ---------- 手机端：折叠样板细节，一屏直达账号表单 ---------- */
@media (max-width: 820px) {
  .logbar {
    padding: var(--sat) 14px 0;
  }
  .login__main {
    align-items: flex-start;
    padding: 16px 14px calc(32px + var(--sab));
  }
  .authsheet {
    grid-template-columns: minmax(0, 1fr);
    border-radius: var(--radius-lg);
  }
  .showcase {
    gap: 12px;
    padding: 20px 20px 16px;
    border-right: 0;
    border-bottom: 1px solid var(--border);
  }
  .timeline,
  .showcase__stats {
    display: none;
  }
  .authpanel {
    padding: 22px 20px 24px;
  }
  .authpanel__heading {
    margin: 18px 0 14px;
  }
}
</style>
