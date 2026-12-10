<script setup>
import { computed, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import liff from '@line/liff'
import { ArrowRight, Check, Gift, UserRound, X } from 'lucide-vue-next'
import { useUserStore } from '../stores/user'
import { supabaseUrl } from '../supabase'

const user = useUserStore()
const route = useRoute()
const router = useRouter()
const isolated = import.meta.env.VITE_ARG_HAT_ISOLATED_TEST === 'true'
const ticket = ref(isolated ? sessionStorage.getItem('argHatTicket') : null)
const option = computed(() => ['A', 'B', 'C'].includes(route.query.option) ? route.query.option : null)
const result = ref(null)
const busy = ref(false)
const member = ref('')
const dialog = ref(null)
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
const wardrobeAssets = 'https://cqbiozfappfwfcahtxfm.supabase.co/storage/v1/object/public/wardrobe'
const hatAssets = {
  A: '1796908995318_01tnd.png',
  B: '1796909031227_6z1bnd.png',
  C: '1796908929344_w8bvjt.png',
}
const hatImage = computed(() => {
  if (result.value?.img_url) return result.value.img_url
  const filename = hatAssets[result.value?.option]
  return filename ? `${wardrobeAssets}/${filename}` : null
})
const hatName = computed(() => result.value?.name?.replace(/^X[’']mas\s+/i, ''))
const accountName = computed(() => user.lineProfile?.displayName || user.userData?.display_name)
const claimed = computed(() => result.value?.status === 'claimed')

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
    if (!isolated && result.value?.status === 'claimed' && result.value.gift) {
      void user.refreshCoupons()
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

function dismiss() {
  if (isolated) {
    if (liff.isInClient()) liff.closeWindow()
    return
  }
  router.replace('/')
}

onMounted(() => {
  dialog.value.showModal()
  start()
})
</script>

<template>
  <main class="arg-hat">
    <dialog ref="dialog" class="reward-card" aria-labelledby="arg-hat-title" :aria-busy="busy" @cancel.prevent="dismiss">
      <header class="reward-header" tabindex="-1" autofocus>
        <Gift :size="17" :stroke-width="1.7" aria-hidden="true" />
        <span>{{ isolated ? '聖誕 ARG 封閉聯測' : '聖誕任務' }}</span>
      </header>
      <button v-if="!isolated" type="button" class="close-reward" aria-label="關閉領帽視窗" @click="dismiss">
        <X :size="20" aria-hidden="true" />
      </button>

      <div v-if="hatImage" class="hat-preview" aria-hidden="true">
        <div class="preview-doll">
          <img :src="`${wardrobeAssets}/base_1772998527727_l1chj.png`" alt="" width="400" height="600">
          <img :src="hatImage" alt="" width="400" height="600">
        </div>
      </div>

      <div class="reward-details">
        <h1 id="arg-hat-title">{{ hatName || '領取聖誕帽飾' }}</h1>
        <p v-if="accountName" class="account">
          <UserRound :size="15" aria-hidden="true" />
          <span>目前帳號 <strong>{{ accountName }}</strong></span>
        </p>
      </div>

      <div class="reward-actions">
        <p v-if="busy" role="status">正在確認領獎狀態…</p>
        <template v-else-if="result?.status === 'ready'">
          <p>每個 LINE 帳號限領一頂，領取後無法更換。</p>
          <button class="reward-button" type="button" @click="request('claim')">
            確認領取 <ArrowRight :size="19" aria-hidden="true" />
          </button>
        </template>
        <template v-else-if="claimed">
          <p class="claimed-message" role="status">
            <Check :size="18" aria-hidden="true" />
            {{ result.gift ? '領取成功' : isolated ? '已放進測試衣櫃' : '已放進你的造型室' }}
          </p>
          <template v-if="result.gift">
            <div class="reward-gift">
              <div>
                <strong>{{ result.gift.title }}</strong>
                <span>自發券日起 30 天內使用</span>
              </div>
            </div>
            <RouterLink class="reward-button" to="/coupons">
              查看票券夾 <ArrowRight :size="19" aria-hidden="true" />
            </RouterLink>
            <RouterLink class="wardrobe-link" to="/paperdoll">前往造型室</RouterLink>
          </template>
          <RouterLink v-else-if="!isolated" class="reward-button" to="/paperdoll">
            前往造型室 <ArrowRight :size="19" aria-hidden="true" />
          </RouterLink>
        </template>
        <template v-else-if="message">
          <p role="status">{{ message }}</p>
          <p v-if="isolated && member && result?.status === 'test_access_denied'">
            測試會員 ID <code>{{ member }}</code>。請私下提供給聯測管理員加入名單。
          </p>
          <button class="reward-button" type="button" @click="retry">重新查詢</button>
        </template>
      </div>
    </dialog>
  </main>
</template>

<style scoped>
.arg-hat {
  min-height: 100vh;
  min-height: 100dvh;
  background: radial-gradient(ellipse at 50% 0%, #203e32, #0d1c17 72%);
}

.reward-card {
  position: fixed;
  inset: 0;
  width: min(calc(100% - 2rem), 28rem);
  max-width: none;
  max-height: calc(100vh - 2rem);
  max-height: calc(100dvh - 2rem);
  margin: auto;
  box-sizing: border-box;
  padding: clamp(1rem, 4vw, 1.5rem);
  border: 1px solid #cbad713d;
  border-radius: 1.5rem;
  color: #f8f1df;
  background: #162920;
  box-shadow: 0 22px 65px #070e0b66;
  text-align: center;
  overscroll-behavior: contain;
}

.reward-card::backdrop {
  background: #06110bd1;
}

.close-reward {
  position: absolute;
  top: .55rem;
  right: .55rem;
  display: grid;
  place-items: center;
  width: 2.75rem;
  height: 2.75rem;
  padding: 0;
  border-radius: 50%;
  color: #f5e6c4;
  background: transparent;
}

.close-reward:hover {
  border-color: transparent;
  background: #efe2bf17;
}

.close-reward:focus-visible {
  outline: 2px solid #efd29b;
}

.reward-header {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: .5rem;
  min-height: 1.6rem;
  padding-inline: 2.25rem;
  color: #e9c58b;
  font-size: .83rem;
  font-weight: 650;
  letter-spacing: .055em;
}

.reward-header:focus { outline: none; }

.hat-preview {
  position: relative;
  isolation: isolate;
  height: clamp(11rem, 48vw, 15rem);
  margin-top: .95rem;
  overflow: hidden;
  border: 1px solid #dbc59029;
  border-radius: 1rem;
  background:
    radial-gradient(circle at 16% 26%, #eed8a5ab 0 1px, transparent 2px),
    radial-gradient(circle at 80% 28%, #eed8a5ab 0 1.5px, transparent 2.5px),
    radial-gradient(circle at 72% 67%, #eed8a588 0 1px, transparent 2px),
    radial-gradient(circle at 22% 73%, #eed8a57a 0 1px, transparent 2px),
    radial-gradient(ellipse at 51% 38%, #656649, #2d4c3b 55%, #1c352a);
}

.hat-preview::before {
  position: absolute;
  inset: 50% auto auto 50%;
  width: min(65%, 12rem);
  aspect-ratio: 1;
  transform: translate(-50%, -50%);
  border: 1px solid #f7deaa57;
  border-radius: 50%;
  box-shadow: 0 0 0 .5rem #f7deaa0b;
  content: '';
}

.preview-doll {
  position: absolute;
  top: calc(50% + 1.8rem);
  left: 50%;
  width: min(76%, 16rem);
  aspect-ratio: 2 / 3;
  transform: translate(-50%, -50%);
  filter: drop-shadow(0 .35rem .65rem #0b160e78);
}

.preview-doll img {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
}

.reward-details {
  margin: 1rem 0 0;
}

.reward-details h1 {
  margin: 0;
  font-family: 'Noto Serif TC', 'Songti TC', 'PMingLiU', serif;
  font-size: clamp(1.75rem, 7.5vw, 2.5rem);
  line-height: 1.22;
  letter-spacing: .03em;
  overflow-wrap: anywhere;
}

.account {
  display: inline-flex;
  align-items: center;
  gap: .4rem;
  max-width: 100%;
  box-sizing: border-box;
  margin: .65rem 0 0;
  padding: .34rem .7rem;
  border: 1px solid #b0c6aa26;
  border-radius: 999px;
  color: #d1d9c8;
  font-size: .82rem;
  overflow-wrap: anywhere;
}

.account svg { flex-shrink: 0; }
.account strong { margin-left: .2rem; color: #fff7e5; }

.reward-actions {
  display: grid;
  gap: .8rem;
  margin-top: 1rem;
  border-top: 1px solid #b0c6aa26;
  padding-top: .85rem;
}

.reward-actions p {
  margin: 0;
  color: #d5dece;
  font-size: .9rem;
  overflow-wrap: anywhere;
}

.claimed-message {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: .45rem;
}

.claimed-message svg { color: #afe0b9; }

.reward-gift {
  padding: .65rem .8rem;
  border: 1px solid #cbad7166;
  border-radius: .7rem;
  background: #21372b;
  color: #f8f1df;
  text-align: left;
  overflow-wrap: anywhere;
}

.reward-gift span {
  display: block;
  margin-top: .15rem;
  color: #d5dece;
  font-size: .82rem;
}

.wardrobe-link {
  justify-self: center;
  padding: .35rem .6rem;
  color: #efd29b;
  font-size: .88rem;
}

.wardrobe-link:hover { color: #fff1ce; }

.reward-button {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: .55rem;
  width: 100%;
  min-height: 3.15rem;
  padding: .6rem 1rem;
  border: 1px solid #f2d6a1;
  border-radius: .8rem;
  color: #242419;
  background: #efd29b;
  font-family: inherit;
  font-size: 1rem;
  font-weight: 750;
  text-decoration: none;
}

.reward-button:hover {
  border-color: #fff1ce;
  color: #242419;
  background: #f7dfad;
}

.reward-button:focus-visible {
  outline: 2px solid #fff2d2;
  outline-offset: 3px;
}
</style>
