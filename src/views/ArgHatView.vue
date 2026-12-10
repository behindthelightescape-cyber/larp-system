<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import liff from '@line/liff'
import { useUserStore } from '../stores/user'
import { supabaseUrl } from '../supabase'

const user = useUserStore()
const route = useRoute()
const isolated = import.meta.env.VITE_ARG_HAT_ISOLATED_TEST === 'true'
const ticket = ref(isolated ? sessionStorage.getItem('argHatTicket') : null)
const option = computed(() => ['A', 'B', 'C'].includes(route.query.option) ? route.query.option : null)
const result = ref(null)
const busy = ref(false)
const member = ref('')
const endpoint = isolated ? import.meta.env.VITE_ARG_HAT_TEST_ENDPOINT : `${supabaseUrl}/functions/v1/arg-hat`

const messages = {
  unclaimed: '這個帳號尚未領取。請從活動頁開啟想領取的帽子連結。',
  invalid_option: '找不到這個帽子選項，請重新開啟領取連結。',
  invalid_ticket: '領獎連結已失效，請回 WordPress 結局頁重新開啟。',
  completion_used: '這次通關已由另一個帳號兌換。你可以回活動頁重新通關。',
  option_changed: '選項有變動，請重新確認。',
  unavailable: '活動帽目前尚未開放領取。',
  login_required: '請重新開啟劇光燈 LINE 頁面並登入。',
  test_access_denied: '這個 LINE 帳號目前沒有聯測資格。',
  retry: '暫時無法確認領獎結果。你可以重新查詢。',
}

const message = computed(() => messages[result.value?.status])

async function request(action) {
  if (busy.value) return
  busy.value = true
  const confirmedOption = result.value?.option
  try {
    const token = liff.getAccessToken()
    if ((!isolated && !user.userData) || !token) {
      result.value = { status: 'login_required' }
      return
    }
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        action,
        ...(isolated ? { ticket: ticket.value } : { option: option.value }),
        confirmed_option: confirmedOption,
      }),
      signal: AbortSignal.timeout(18000),
    })
    result.value = await res.json()
    if (!['ready', 'claimed'].includes(result.value?.status) && !message.value) {
      result.value = { status: 'retry' }
    }
    if (isolated && ['claimed', 'invalid_ticket', 'completion_used'].includes(result.value.status)) {
      sessionStorage.removeItem('argHatTicket')
      ticket.value = null
    }
  } catch {
    result.value = { status: 'retry' }
  } finally {
    busy.value = false
  }
}

const check = () => request((isolated ? ticket.value : option.value) ? 'preview' : 'status')

async function start() {
  if (!isolated) return check()
  if (!import.meta.env.VITE_LIFF_ID || !endpoint) {
    result.value = { status: 'unavailable' }
    return
  }
  busy.value = true
  try {
    const url = new URL(window.location.href)
    const params = url.searchParams
    const liffState = new URLSearchParams(params.get('liff.state')?.split('?').pop())
    const incoming = params.get('arg_ticket') || liffState.get('arg_ticket')
    if (incoming) {
      ticket.value = incoming
      sessionStorage.setItem('argHatTicket', incoming)
    } else if (params.get('arg_hat') === '1' || liffState.get('arg_hat') === '1') {
      ticket.value = null
      sessionStorage.removeItem('argHatTicket')
    }
    await liff.init({ liffId: import.meta.env.VITE_LIFF_ID })
    if (!liff.isLoggedIn()) {
      liff.login()
      return
    }
    const landing = new URL(window.location.href)
    landing.searchParams.delete('arg_ticket')
    landing.searchParams.delete('arg_hat')
    window.history.replaceState(window.history.state, '', landing)
    const token = liff.getAccessToken()
    if (!token) throw new Error('LINE access token unavailable')
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'identify' }),
      signal: AbortSignal.timeout(15000),
    })
    const identity = await res.json()
    if (identity.status !== 'identified') {
      result.value = { status: messages[identity.status] ? identity.status : 'retry' }
      return
    }
    member.value = identity.member_id
  } catch {
    result.value = { status: 'retry' }
    return
  } finally {
    busy.value = false
  }
  await check()
}

const retry = () => isolated && !member.value ? start() : check()
onMounted(start)
</script>

<template>
  <main class="arg-hat">
    <h1>{{ isolated ? '聖誕 ARG 封閉聯測' : '聖誕 ARG 通關帽' }}</h1>
    <p v-if="user.userData">目前帳號 {{ user.lineProfile?.displayName || user.userData.display_name }}</p>
    <p v-if="busy" role="status">正在確認領獎狀態…</p>
    <template v-else-if="result?.status === 'ready'">
      <p>你選了「{{ result.name }}」。每個 LINE 會員只能領一頂，領取後無法更換。</p>
      <button type="button" @click="request('claim')">確認領取</button>
    </template>
    <template v-else-if="result?.status === 'claimed'">
      <p role="status">已領取「{{ result.name }}」。</p>
      <template v-if="isolated">
        <p>測試衣櫃已收到這頂帽子。</p>
        <img v-if="result.img_url" :src="result.img_url" :alt="result.name" class="test-hat">
      </template>
      <RouterLink v-else to="/paperdoll">前往造型室</RouterLink>
    </template>
    <template v-else>
      <p role="status">{{ message }}</p>
      <p v-if="isolated && member && result?.status === 'test_access_denied'">
        測試會員 ID <code>{{ member }}</code>。請私下提供給聯測管理員加入名單。
      </p>
      <button type="button" @click="retry">重新查詢</button>
    </template>
  </main>
</template>

<style scoped>
.arg-hat {
  max-width: 32rem;
  margin: 2rem auto;
  padding: 1.5rem;
}
.test-hat { width: min(100%, 200px); }
.arg-hat button,
.arg-hat a {
  display: inline-block;
  padding: .7rem 1rem;
  border: 1px solid #dbb875;
  border-radius: .5rem;
  background: #2b2218;
  color: #fff4dc;
  font: inherit;
}
</style>
