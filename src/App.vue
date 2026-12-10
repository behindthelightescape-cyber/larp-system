<script setup>
import { onMounted, computed, watch } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { useUserStore } from './stores/user'
import BottomNav from './components/BottomNav.vue'

const userStore = useUserStore()
const route    = useRoute()
const router   = useRouter()

const showNav = computed(() => !userStore.isLoading && !route.meta.hideNav)

// 偵測推坑碼並存入 sessionStorage（防 LIFF 重導向後 URL 參數消失）
const pendingRef = new URLSearchParams(window.location.search).get('ref')?.toUpperCase() || ''
if (pendingRef) sessionStorage.setItem('pendingRef', pendingRef)

// LIFF 載入完成後，若有推坑碼且是新手，自動跳設定頁
watch(() => userStore.isLoading, (loading) => {
  if (!loading && sessionStorage.getItem('pendingRef')) {
    const u = userStore.userData
    if (!u) return
    if (u.referred_by) {
      sessionStorage.removeItem('pendingRef')
      alert('你已經綁定過師父囉！每位冒險者只能拜一位師父。')
    } else if ((u.total_exp || 0) > 0) {
      sessionStorage.removeItem('pendingRef')
      alert('推坑碼只有在首次遊玩前才能綁定喔！')
    } else {
      router.push('/settings')
    }
  }
}, { once: true })

// 預售結帳（?order=）與推播按鈕（?goto=orders|coupons）：
// LIFF 第一次開啟時參數會包在 liff.state 裡，init 後才還原，所以啟動時先記住，載入完成後再讀一次。
const readParam = (name) => {
  const qs = new URLSearchParams(window.location.search)
  if (qs.get(name)) return qs.get(name)
  const state = qs.get('liff.state')
  if (state) return new URLSearchParams(state.split('?')[1] || state.replace(/^[^?]*/, '')).get(name)
  return null
}
const GOTO_ROUTES = { orders: '/orders', coupons: '/coupons' }
const rememberLanding = () => {
  if (readParam('arg_hat') === '1') {
    const option = readParam('option')
    sessionStorage.setItem('pendingArgHat', ['A', 'B', 'C'].includes(option) ? option : '')
  }
  const order = readParam('order')
  if (order) sessionStorage.setItem('pendingOrder', order)
  const goto = readParam('goto')
  if (goto && GOTO_ROUTES[goto]) sessionStorage.setItem('pendingGoto', goto)
}
rememberLanding()
watch(() => userStore.isLoading, (loading) => {
  if (loading || !userStore.userData) return
  rememberLanding()
  const order = sessionStorage.getItem('pendingOrder')
  const goto = sessionStorage.getItem('pendingGoto')
  const argHat = sessionStorage.getItem('pendingArgHat')
  sessionStorage.removeItem('pendingArgHat')
  sessionStorage.removeItem('pendingOrder')
  sessionStorage.removeItem('pendingGoto')
  if (argHat !== null) {
    const url = new URL(window.location.href)
    url.searchParams.delete('arg_hat')
    url.searchParams.delete('option')
    if (new URLSearchParams(url.searchParams.get('liff.state')?.split('?').pop()).has('arg_hat')) {
      url.searchParams.delete('liff.state')
    }
    window.history.replaceState(window.history.state, '', url)
    router.replace({ path: '/arg-hat', query: argHat ? { option: argHat } : {} })
  } else if (order) router.replace({ path: '/checkout', query: { order } })
  else if (goto) router.replace(GOTO_ROUTES[goto])
}, { once: true })

onMounted(() => {
  if (window.location.hash.includes('#/admin') || window.location.hash.includes('#/display')) {
    userStore.isLoading = false
    return
  }
  if (import.meta.env.DEV) {
    console.log('🛠️ 本地開發模式，跳過 LIFF 初始化')
    userStore.isLoading = false
    return
  }
  userStore.initLiff()
  console.log('App 啟動，小四正在強迫 LINE 交出資料...')
})
</script>

<template>
  <div class="app-layout">

    <div class="fixed-background">
      <div class="gradient-layer"></div>
      <div class="pattern-layer"></div>
      <div class="noise-layer"></div>
      <div class="dust-layer"></div>
    </div>

    <div v-if="userStore.isLoading" class="global-loading-screen">
      <div class="spinner"></div>
      <p class="loading-text">連線至劇光燈主機中...</p>
    </div>

    <div v-else class="page-content" :class="{ 'page-content--arg-hat': route.path === '/arg-hat' }">
      <router-view v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </router-view>
    </div>

    <BottomNav v-if="showNav" />

  </div>
</template>

<style>
/* === 全域重置 === */
:root {
  --bg-dark: #0a0a0a00;
  --gold-accent: #0f0d05ea;
}

body {
  margin: 0;
  background-color: var(--bg-dark);
  color: #fff;
  font-family: 'Noto Sans TC', sans-serif;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}

.app-layout {
  min-height: 100vh;
  position: relative;
}

/* === 🌟 背景特效核心 === */
.fixed-background {
  position: fixed;
  top: 0; left: 0; width: 100%; height: 100%;
  z-index: -1;
  background-color: #000000;
}

.gradient-layer {
  position: absolute;
  top: 0; left: 0; width: 100%; height: 100%;
  background: radial-gradient(
    circle at 50% -20%,
    #ffd20a44 0%,
    #131212 40%,
    #0505051f 100%
  );
}

.pattern-layer {
  position: absolute;
  top: 0; left: 0; width: 100%; height: 100%;
  opacity: 0.6;
  background-image:
    linear-gradient(135deg, #D4AF37 25%, transparent 25%),
    linear-gradient(225deg, #D4AF37 25%, transparent 25%),
    linear-gradient(45deg,  #D4AF37 25%, transparent 25%),
    linear-gradient(315deg, #D4AF37 25%, transparent 25%);
  background-position: 20px 0, 20px 0, 0 0, 0 0;
  background-size: 40px 40px;
  background-repeat: repeat;
  mix-blend-mode: overlay;
  pointer-events: none;
}

.noise-layer {
  position: absolute;
  top: 0; left: 0; width: 100%; height: 100%;
  opacity: 0.07;
  background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noiseFilter'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.8' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noiseFilter)'/%3E%3C/svg%3E");
  pointer-events: none;
}

.dust-layer {
  position: absolute;
  top: 0; left: 0; width: 100%; height: 100%;
  background-image:
    radial-gradient(rgba(255,255,255,0.2) 1px, transparent 1px),
    radial-gradient(rgba(212,175,55,0.2)  1px, transparent 1px);
  background-size: 60px 60px, 40px 40px;
  background-position: 0 0, 20px 20px;
  opacity: 0.3;
  animation: floatDust 40s linear infinite;
  pointer-events: none;
}

@keyframes floatDust {
  from { transform: translateY(0); }
  to   { transform: translateY(-30px); }
}

/* === Loading 畫面 === */
.global-loading-screen {
  position: absolute;
  top: 0; left: 0; width: 100%; height: 100vh;
  display: flex; flex-direction: column;
  justify-content: center; align-items: center;
  z-index: 9999;
}

.spinner {
  width: 50px; height: 50px;
  border: 4px solid rgba(212, 175, 55, 0.507);
  border-top-color: #D4AF37;
  border-radius: 50%;
  animation: spin 1s linear infinite;
  margin-bottom: 20px;
}

@keyframes spin { to { transform: rotate(360deg); } }

.loading-text {
  color: #D4AF37;
  font-size: 1.1rem;
  letter-spacing: 2px;
  animation: pulse 1.5s ease-in-out infinite;
}

@keyframes pulse {
  0%, 100% { opacity: 0.6; }
  50%       { opacity: 1; }
}

/* === 內容層 === */
/* === 內容層 === */
.page-content {
  position: relative;
  z-index: 1;
  padding-bottom: 80px;
  width: 100%;
  box-sizing: border-box;
  overflow-x: hidden;
  
  /* 🚀 霸王色置中魔法：強制所有子頁面在水平方向置中 */
  display: flex;
  flex-direction: column;
  align-items: center; /* 水平置中 */
  justify-content: flex-start; /* 靠上對齊 */
}

/* 確保 router-view 載入的元件可以佔滿這個 flex 容器的寬度 */
.page-content > * {
  width: 100%;
}

.page-content--arg-hat {
  padding-bottom: 0;
}

/* === 過場動畫 ===
   只做 opacity，不動 position / transform，
   避免 out-in 期間容器重新計算寬度造成跳動 */
/* 純 opacity 過場，不動 position 避免跑版 */
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s ease;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
