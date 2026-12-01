<script setup>
// 群組基本客服：問答表（group_settings.faq_entries）＋試打一句話
// 判斷邏輯跟燈燈共用同一支 faq.ts，這裡試出來的結果就是群組裡會回的
import { ref, computed, onMounted } from 'vue'
import { supabase } from '../supabase'
import { answerFaq, looksLikeQuestion, parseFaqEntries, hasContent } from '../../supabase/functions/_shared/faq.ts'

// 第一次打開時的範本：答案空白的不會回，填好再存就生效
const TEMPLATE = [
  { keywords: '地址,地點,店在哪,位置在哪,怎麼去,怎麼過去,怎麼走,交通,捷運', answer: '' },
  { keywords: '停車,車位,機車停,汽車停', answer: '' },
  { keywords: '怎麼付,付款,匯款,轉帳,帳號,繳費,收款', answer: '' },
  { keywords: '遲到,取消,請假,臨時不能,退費,改期', answer: '' },
  { keywords: '預約,包場,開團,自己揪,找誰約,怎麼約', answer: '' },
]

const entries = ref([])
const loading = ref(true)
const saving = ref(false)
const savedAt = ref(null)
const dirty = ref(false)

const newId = () => Math.random().toString(36).slice(2, 10)

onMounted(async () => {
  const { data } = await supabase.from('group_settings').select('value, updated_at').eq('key', 'faq_entries').maybeSingle()
  const list = data ? parseFaqEntries(data.value) : []
  entries.value = list.length ? list : TEMPLATE.map(e => ({ id: newId(), enabled: true, ...e }))
  savedAt.value = data?.updated_at || null
  dirty.value = !data
  loading.value = false
})

const add = () => { entries.value.push({ id: newId(), keywords: '', answer: '', enabled: true, image: '' }); dirty.value = true }

// ── 圖片：縮到最長邊 1600、轉 JPG 再上傳（LINE 只收 JPG／PNG，預覽圖要小於 1MB）──
const BUCKET = 'display-ads'
const uploading = ref('')
const shrink = (file) => new Promise((resolve, reject) => {
  const img = new Image()
  img.onload = () => {
    const k = Math.min(1, 1600 / Math.max(img.width, img.height))
    const c = document.createElement('canvas')
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k)
    const g = c.getContext('2d')
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height) // 透明 PNG 轉 JPG 不要變黑底
    g.drawImage(img, 0, 0, c.width, c.height)
    URL.revokeObjectURL(img.src)
    c.toBlob(b => b ? resolve(b) : reject(new Error('圖片轉檔失敗')), 'image/jpeg', 0.85)
  }
  img.onerror = () => reject(new Error('讀不到這張圖（請用 JPG 或 PNG）'))
  img.src = URL.createObjectURL(file)
})
const pickImage = async (e, ev) => {
  const file = ev.target.files?.[0]
  ev.target.value = ''
  if (!file) return
  uploading.value = e.id
  try {
    const blob = await shrink(file)
    const path = `faq/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`
    const { error } = await supabase.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', cacheControl: '31536000' })
    if (error) throw error
    e.image = supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl
    dirty.value = true
  } catch (err) {
    alert('圖片上傳失敗：' + (err.message || err))
  }
  uploading.value = ''
}
const removeImage = (e) => { e.image = ''; dirty.value = true }
const remove = (i) => {
  if (!confirm('刪掉這一題？（按「儲存」之後才會生效）')) return
  entries.value.splice(i, 1); dirty.value = true
}

const save = async () => {
  saving.value = true
  const now = new Date().toISOString()
  const value = JSON.stringify(entries.value.map(e => ({ id: e.id, keywords: e.keywords.trim(), answer: e.answer.trim(), enabled: e.enabled, image: e.image || '' })))
  const { error } = await supabase.from('group_settings').upsert({ key: 'faq_entries', value, updated_at: now })
  if (error) alert('儲存失敗：' + error.message)
  else { savedAt.value = now; dirty.value = false }
  saving.value = false
}

// ── 試打一句話：用範例車次（有綁公車表的群組會換成那車的資料）──
const SAMPLE_CAR = {
  title: '神奈川醫院', genre: '日式恐怖', people: '4 男 2 女', cross: '不建議反串', price: '800', want: '1男 1女',
  date: '3/13', weekday: '星期六', time: '19:00', hours: '3.5', costume: '無換裝', site: '',
}
const trial = ref('')
const trialResult = computed(() => {
  const t = trial.value.trim()
  if (!t) return null
  if (!looksLikeQuestion(t)) return { reply: '', why: '不像問句（沒有問號、嗎、請問、幾、多久、多少、哪…），燈燈不會回' }
  const hits = answerFaq(t, entries.value, SAMPLE_CAR)
  return hits.length
    ? { reply: hits.map(h => h.text).filter(Boolean).join('\n\n'), images: hits.map(h => h.image).filter(Boolean), why: '' }
    : { reply: '', images: [], why: '沒有對到任何關鍵字（或對到的那題答案和圖片都空著），燈燈不會回' }
})

const fmt = (iso) => iso ? new Date(iso).toLocaleString('zh-TW') : '—'
</script>

<template>
  <div class="fq-card">
    <div class="fq-header">
      <div>
        <h3 class="fq-title">群組客服問答</h3>
        <p class="fq-sub">
          群組裡有人<b>用問句</b>問到關鍵字，燈燈就自動回答，不用叫它。
          要先到「⚙️ 群組設定」打開「群組客服」。
        </p>
        <p class="fq-sub">
          這團的人數、時長、價格、類型、換裝、日期時間，燈燈會自己從公車表帶，不用寫在這裡。
          同一題 3 分鐘內不會重複回。
        </p>
      </div>
      <span class="fq-updated">上次更新：{{ fmt(savedAt) }}</span>
    </div>

    <div v-if="loading" class="fq-loading">讀取中...</div>
    <template v-else>
      <div v-for="(e, i) in entries" :key="e.id" class="fq-item" :class="{ off: !e.enabled || !hasContent(e) }">
        <div class="fq-row">
          <label class="fq-label">關鍵字</label>
          <input v-model="e.keywords" class="fq-input" placeholder="用逗號分隔，例如：地址,地點,怎麼去" @input="dirty = true" />
        </div>
        <div class="fq-row">
          <label class="fq-label">回答</label>
          <textarea v-model="e.answer" class="fq-input" rows="3" placeholder="燈燈要回的內容（空白就不會回）" @input="dirty = true" />
        </div>
        <div class="fq-row">
          <label class="fq-label">圖片</label>
          <div class="fq-img">
            <img v-if="e.image" :src="e.image" class="fq-thumb" />
            <label class="btn-img">
              {{ uploading === e.id ? '上傳中...' : e.image ? '換一張' : '＋ 加圖片' }}
              <input type="file" accept="image/jpeg,image/png" hidden :disabled="!!uploading" @change="pickImage(e, $event)" />
            </label>
            <button v-if="e.image" class="btn-del" @click="removeImage(e)">移除圖片</button>
            <span class="fq-hint">選填。燈燈回完文字再送這張圖（店門口、地圖截圖、匯款資訊…）</span>
          </div>
        </div>
        <div class="fq-actions">
          <label class="fq-toggle"><input type="checkbox" v-model="e.enabled" @change="dirty = true" /> 啟用</label>
          <span v-if="!hasContent(e)" class="fq-warn">答案和圖片都空著，不會回</span>
          <button class="btn-del" @click="remove(i)">刪除</button>
        </div>
      </div>

      <div class="fq-footer">
        <button class="btn-add" @click="add">＋ 新增一題</button>
        <span v-if="dirty" class="fq-dirty">還沒儲存</span>
        <button class="btn-save" :disabled="saving" @click="save">{{ saving ? '儲存中...' : '儲存問答' }}</button>
      </div>

      <div class="fq-trial">
        <div class="fq-label">試打一句話（用範例車次《神奈川醫院》）</div>
        <input v-model="trial" class="fq-input" placeholder="例如：請問這本幾男幾女？地址在哪？" />
        <template v-if="trialResult">
          <pre v-if="trialResult.reply" class="fq-reply">{{ trialResult.reply }}</pre>
          <img v-for="u in trialResult.images" :key="u" :src="u" class="fq-reply-img" />
          <div v-if="trialResult.why" class="fq-why">{{ trialResult.why }}</div>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.fq-card {
  margin-top: 24px; background: #111; border: 1px solid #222; border-radius: 12px;
  padding: 24px; display: flex; flex-direction: column; gap: 14px;
}
.fq-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; }
.fq-title { margin: 0; color: #D4AF37; font-size: 1.1rem; }
.fq-sub { margin: 4px 0 0; color: #777; font-size: 0.85rem; line-height: 1.6; }
.fq-sub b { color: #bbb; }
.fq-updated { color: #444; font-size: 0.78rem; white-space: nowrap; }
.fq-loading { color: #666; padding: 20px 0; text-align: center; }

.fq-item { border: 1px solid #2a2a2a; border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 8px; }
.fq-item.off { opacity: 0.6; }
.fq-row { display: flex; gap: 10px; align-items: flex-start; }
.fq-label { color: #888; font-size: 0.82rem; min-width: 48px; padding-top: 8px; }
.fq-input {
  flex: 1; width: 100%; background: #1a1a1a; border: 1px solid #333; color: #ddd;
  border-radius: 8px; padding: 8px 10px; font-size: 0.9rem; font-family: inherit; box-sizing: border-box; resize: vertical;
}
.fq-input:focus { outline: none; border-color: #D4AF37; }
.fq-actions { display: flex; align-items: center; gap: 12px; justify-content: flex-end; }
.fq-toggle { color: #aaa; font-size: 0.85rem; display: flex; gap: 4px; align-items: center; }
.fq-warn { color: #c98; font-size: 0.8rem; margin-right: auto; }
.btn-del { background: none; border: 1px solid #533; color: #c66; border-radius: 6px; padding: 4px 12px; cursor: pointer; }

.fq-footer { display: flex; align-items: center; gap: 12px; }
.fq-dirty { color: #c98; font-size: 0.82rem; margin-left: auto; }
.btn-add { background: none; border: 1px dashed #555; color: #aaa; border-radius: 8px; padding: 8px 16px; cursor: pointer; }
.btn-save {
  margin-left: auto; background: #D4AF37; color: #000; border: none; border-radius: 8px;
  padding: 10px 24px; font-weight: bold; cursor: pointer;
}
.fq-dirty + .btn-save { margin-left: 0; }
.btn-save:disabled { opacity: 0.5; cursor: not-allowed; }

.fq-trial { border-top: 1px solid #222; padding-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.fq-reply {
  margin: 0; background: #06c755; color: #fff; border-radius: 12px; padding: 10px 14px;
  white-space: pre-wrap; font-family: inherit; font-size: 0.9rem; align-self: flex-start; max-width: 90%;
}
.fq-img { flex: 1; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.fq-thumb { width: 96px; height: 96px; object-fit: cover; border-radius: 8px; border: 1px solid #333; }
.btn-img { border: 1px solid #555; color: #ccc; border-radius: 6px; padding: 4px 12px; cursor: pointer; font-size: 0.85rem; }
.fq-hint { color: #555; font-size: 0.78rem; }
.fq-reply-img { max-width: 220px; border-radius: 12px; align-self: flex-start; }
.fq-why { color: #777; font-size: 0.85rem; }
</style>
