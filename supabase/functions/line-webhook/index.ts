// ═══════════════════════════════════════════════════════════════════════════
// 劇光燈 Spotlight — LINE Webhook（Supabase Edge Function）
//
// 觸發時機：玩家在 LINE 官方帳號傳送特定指令
//   !我的名片 ／ ！我的名片  →  回傳冒險者名片 Flex Message
//   !召喚     ／ ！召喚      →  回傳燈燈吉祥物造型 Flex Message
//
// 部署指令：
//   npx supabase functions deploy line-webhook --no-verify-jwt --project-ref <project-ref>
// ═══════════════════════════════════════════════════════════════════════════

import { handleTeamEvent, parseWhen, fmtDT } from '../_shared/team.ts'
import { trackMembers, rosterCommand, rosterJoin } from '../_shared/busmembers.ts'
import { handleBusEvent, sheetReady, readSheet, findCandidates, candidatesMessage, parseGroupName, describeGroup, looksLikeBus, carInfoForGroup } from '../_shared/bus.ts'
import { looksLikeQuestion, wantsCarInfo, wantsAppInfo, answerFaq, parseFaqEntries, faqMessages } from '../_shared/faq.ts'

// ── 環境變數（在 Supabase Dashboard > Edge Functions > Secrets 設定）──────
const LINE_CHANNEL_SECRET  = Deno.env.get('LINE_CHANNEL_SECRET')!        // LINE Bot Channel Secret，用於驗證簽名
const LINE_CHANNEL_TOKEN   = Deno.env.get('LINE_CHANNEL_TOKEN')!         // LINE Bot Channel Access Token，用於回覆訊息
const SUPABASE_URL         = Deno.env.get('SUPABASE_URL')!               // Supabase 專案 URL
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!  // Service Role Key，有完整 DB 讀寫權限（跳過 RLS）
const SCENE_FRAME_URL      = 'https://larp-system.vercel.app/flex/spacer-4x3.png' // ！召喚 沒有背景時撐出 4:3 場景的透明圖（public/flex）
const LIFF_URL             = 'https://liff.line.me/2009161687-icfQU9r6'  // LIFF 入口，用於名片與吉祥物卡的「加入冒險」按鈕

// ── Supabase REST 輔助（不 import SDK，冷啟動更快）────────────────────────
// 所有 DB 請求共用的 Header
const dbHeaders = {
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Content-Type': 'application/json',
}

// 通用 GET：傳入 PostgREST 路徑（含 query string），回傳 JSON 陣列
const dbGet = async (path: string) => {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: dbHeaders })
  return res.json()
}

// 通用 POST：新增一筆資料
const dbInsert = (table: string, payload: Record<string, unknown>) =>
  fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
    body: JSON.stringify(payload),
  })

// 計數查詢：利用 content-range header 取得符合條件的總筆數
// 範例：dbCount('game_participants', 'user_id=eq.U123') → 回傳該玩家的遊戲次數
const dbCount = async (table: string, filter: string): Promise<number> => {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/${table}?${filter}`,
    { headers: { ...dbHeaders, 'Prefer': 'count=exact', 'Range-Unit': 'items' } }
  )
  const range = res.headers.get('content-range') || ''
  // content-range 格式為 "0-9/42"，取斜線後的總數
  return parseInt(range.split('/')[1] || '0', 10)
}

// ── LINE 簽名驗證 ──────────────────────────────────────────────────────────
// LINE 每次 Webhook 都會附上 x-line-signature header
// 用 HMAC-SHA256 + Channel Secret 對 body 簽名，確認請求來自 LINE 官方，防止偽造
const verifySignature = async (body: string, signature: string): Promise<boolean> => {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(LINE_CHANNEL_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  )
  const sig      = await crypto.subtle.sign('HMAC', key, enc.encode(body))
  const expected = btoa(String.fromCharCode(...new Uint8Array(sig))) // 轉成 Base64 與 header 比對
  return expected === signature
}

// ── 等級計算 ───────────────────────────────────────────────────────────────
// 根據累積 EXP 回傳等級資訊（level、稱號、下一級所需 EXP）
// nextExp 用於計算 EXP 進度百分比
const getLevelInfo = (exp: number) => {
  if (exp >= 2500) return { level: 6, title: '陽光開朗小萌新', nextExp: 2500 }
  if (exp >= 1000) return { level: 5, title: '穿越時空成癮者', nextExp: 2500 }
  if (exp >= 500)  return { level: 4, title: '平行宇宙開拓家', nextExp: 1000 }
  if (exp >= 250)  return { level: 3, title: '主角光環的勇者', nextExp: 500  }
  if (exp >= 100)  return { level: 2, title: '不怕死的探險家', nextExp: 250  }
  return               { level: 1, title: '剛加入的冒險者', nextExp: 100  }
}

// 品牌主色（金色）
const GOLD = '#D4AF37'
// 記到 line_command_log 的指令（後台「指令使用次數」）
const LOGGED_COMMANDS = new Set(['召喚', '我的名片', '占卜', '我的師門', '版規', '這車', '公車文', '指令', '打招呼', '名單'])
// 打招呼也叫出互動選單（整句只有招呼才算，句尾可加 ～!！~ 或燈燈）
const GREETING = /^(?:泥豪|你好|妳好|您好|哈囉|哈摟|嗨|安安|大家好|大家安安|hi|hello|hey)+(?:燈燈)?[\s～~!！。.、]*$|^燈燈[\s～~!！]*$/i

// 過濾 email 格式的 display_name，避免顯示個資
const safeName = (n: unknown): string => {
  const s = String(n || '').trim()
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)
  return (!s || isEmail) ? '冒險者' : s
}

// ── 組裝「冒險者名片」Flex Message ────────────────────────────────────────
// 觸發指令：!我的名片
// 顯示玩家名稱、等級稱號、EXP、參加場數、資歷天數、推坑人數、推薦碼
const buildCard = (user: Record<string, unknown>, stats: { games: number; days: number; disciples: number }) => {
  const exp      = (user.total_exp as number) || 0
  const info     = getLevelInfo(exp)
  const level    = (user.level as number) || info.level          // 優先用 DB 儲存的 level，沒有才用計算值
  const title    = (user.current_title as string) || info.title  // 優先用玩家選擇的稱號
  const accent   = GOLD
  const expPct   = Math.min(Math.round((exp / info.nextExp) * 100), 100) // EXP 進度百分比（上限 100%）
  const filled   = Math.max(expPct, 1)       // 進度條已填滿寬度（最小 1，避免 flex 為 0 報錯）
  const empty    = Math.max(100 - expPct, 1) // 進度條空白寬度
  const name     = safeName(user.display_name)
  const referral = user.my_referral_code as string | undefined

  return {
    type: 'flex',
    altText: `⚔️ ${name} 的冒險名片 | LV.${level} ${title}`,
    contents: {
      type: 'bubble',
      size: 'mega',
      styles: {
        header: { backgroundColor: '#080808' },
        body:   { backgroundColor: '#0d0d0d' },
      },
      header: {
        type: 'box', layout: 'vertical', paddingAll: '14px', paddingBottom: '6px',
        contents: [
          // 名字 + 右上角 EXP
          {
            type: 'box', layout: 'horizontal', alignItems: 'flex-end',
            contents: [
              {
                type: 'box', layout: 'vertical', paddingStart: '10px', flex: 1,
                contents: [
                  { type: 'text', text: name, size: 'xl', color: '#ffffff', weight: 'bold' },
                ],
              },
              { type: 'text', text: `EXP ${exp.toLocaleString()}`, size: 'sm', color: accent, weight: 'bold', align: 'end' },
            ],
          },
          // LV + 稱號 badge（金色膠囊）
          {
            type: 'box', layout: 'horizontal', backgroundColor: accent,
            paddingAll: '4px', paddingStart: '10px', paddingEnd: '10px', cornerRadius: '20px',
            margin: 'md', alignItems: 'center',
            contents: [
              { type: 'text', text: `LV.${level} ◆ ${title}`, size: 'xs', color: '#080808', weight: 'bold' },
            ],
          },
        ],
      },
      body: {
        type: 'box', layout: 'vertical', paddingAll: '14px', paddingTop: '8px', spacing: 'md',
        contents: [
          // 三欄數據：場冒險 / 天資歷 / 推坑人數
          {
            type: 'box', layout: 'horizontal',
            contents: [
              {
                type: 'box', layout: 'vertical', flex: 1, alignItems: 'center',
                contents: [
                  { type: 'text', text: String(stats.games),     size: 'xl', color: '#ffffff', weight: 'bold', align: 'center' },
                  { type: 'text', text: '場冒險', size: 'xxs', color: '#888888', align: 'center', margin: 'xs' },
                ],
              },
              { type: 'separator', color: '#333333' },
              {
                type: 'box', layout: 'vertical', flex: 1, alignItems: 'center',
                contents: [
                  { type: 'text', text: String(stats.days),      size: 'xl', color: '#ffffff', weight: 'bold', align: 'center' },
                  { type: 'text', text: '天資歷', size: 'xxs', color: '#888888', align: 'center', margin: 'xs' },
                ],
              },
              { type: 'separator', color: '#333333' },
              {
                type: 'box', layout: 'vertical', flex: 1, alignItems: 'center',
                contents: [
                  { type: 'text', text: String(stats.disciples), size: 'xl', color: '#ffffff', weight: 'bold', align: 'center' },
                  { type: 'text', text: '推坑人數', size: 'xxs', color: '#888888', align: 'center', margin: 'xs' },
                ],
              },
            ],
          },
          // 推薦碼 + 「加入冒險」按鈕（點擊開啟 LIFF）
          {
            type: 'box', layout: 'horizontal', backgroundColor: '#141414',
            cornerRadius: '8px', paddingAll: '10px', alignItems: 'center', spacing: 'md',
            contents: [
              {
                type: 'box', layout: 'vertical', flex: 1,
                contents: [
                  { type: 'text', text: '推薦碼', size: 'xxs', color: '#444444' },
                  { type: 'text', text: referral || '—', size: 'sm', color: accent, weight: 'bold' },
                ],
              },
              {
                type: 'box', layout: 'vertical', flex: 0,
                backgroundColor: accent, cornerRadius: '6px',
                paddingTop: '8px', paddingBottom: '8px', paddingStart: '14px', paddingEnd: '14px',
                action: { type: 'uri', uri: LIFF_URL },
                contents: [{ type: 'text', text: '加入冒險 ⚔️', size: 'xs', color: '#080808', weight: 'bold', align: 'center' }],
              },
            ],
          },
        ],
      },
    },
  }
}

// ── 組裝「燈燈吉祥物」Flex Message ────────────────────────────────────────
// 觸發指令：!召喚
// 顯示角色底圖 + 依裝備順序疊加服裝圖層，底部顯示名稱與等級
// 造型室「分享」按鈕用的是前端複製版 src/utils/dollFlex.js，改版面時兩邊一起改。
const buildDollCard = (
  name: string,
  baseUrl: string,
  layers: { slot: string; url: string }[], // 已收集好的服裝圖層清單（含不裝備預設圖）
  level: number,
  title: string,
  bgUrl: string | null = null, // 玩家裝備的場景背景（800×600，4:3）
) => {
  // 服裝疊加順序（從後到前），和前端 src/config/paperdoll.js 一致：
  // 披風畫在底圖後面，其餘畫在底圖前面。修改時兩邊一起改。
  const BACK_SLOTS = ['cape']
  const FRONT_SLOTS = ['bottom', 'top', 'hand', 'hat', 'expr', 'face']
  // 寬畫布分類（800×600，燈燈站正中間），和 src/config/paperdoll.js 的 DOLL_WIDE_LAYERS 一致
  const WIDE_SLOTS = ['cape']
  const pick = (slots: string[]) => slots
    .map(slot => layers.find(l => l.slot === slot))
    .filter((l): l is { slot: string; url: string } => !!l)

  // 場景區固定 4:3（對應 800×600 背景圖），燈燈站在場景底部中央，和會員首頁一致。
  // 燈燈素材 400×600（2:3）：寬 46% → 高度 = 46% × 1.5 = 69% 卡片寬 ≈ 場景高度（75%）的 92%，不會超出場景。
  const sceneLayer = (url: string) => ({
    type: 'box', layout: 'vertical',
    position: 'absolute', offsetBottom: '0px', offsetStart: '27%',
    width: '46%',
    contents: [{ type: 'image', url, size: 'full', aspectRatio: '2:3', aspectMode: 'cover' }],
  })
  // 寬畫布：寬 92%、4:3 → 高度 69% 卡片寬，跟燈燈一樣高，左右置中
  const wideLayer = (url: string) => ({
    type: 'box', layout: 'vertical',
    position: 'absolute', offsetBottom: '0px', offsetStart: '4%',
    width: '92%',
    contents: [{ type: 'image', url, size: 'full', aspectRatio: '4:3', aspectMode: 'cover' }],
  })
  const layerFor = (l: { slot: string; url: string }) => WIDE_SLOTS.includes(l.slot) ? wideLayer(l.url) : sceneLayer(l.url)
  // 有背景：背景圖撐出場景；沒背景：透明 4:3 墊底圖撐出場景，底色用和首頁一樣的暗金漸層
  const dollArea = [
    { type: 'image', url: bgUrl || SCENE_FRAME_URL, size: 'full', aspectRatio: '4:3', aspectMode: 'cover' },
    ...pick(BACK_SLOTS).map(layerFor),
    sceneLayer(baseUrl),
    ...pick(FRONT_SLOTS).map(layerFor),
  ]
  const sceneBackground = bgUrl
    ? undefined
    : { type: 'linearGradient', angle: '170deg', startColor: '#0f0c05', centerColor: '#1a1507', endColor: '#0a0a0a' }

  return {
    type: 'flex',
    altText: `✨ ${name} 的燈燈登場！`,
    contents: {
      type: 'bubble',
      size: 'kilo',
      styles: {
        header: { backgroundColor: '#080808' },
        body:   { backgroundColor: '#080808' },
        footer: { backgroundColor: '#080808' },
      },
      header: {
        type: 'box', layout: 'horizontal', paddingAll: '8px',
        alignItems: 'center',
        contents: [
          { type: 'text', text: 'SPOTLIGHT LARP', size: 'xs', color: GOLD, weight: 'bold', flex: 1 },
          // 右上角「加入冒險」按鈕
          {
            type: 'box', layout: 'vertical', flex: 0,
            backgroundColor: GOLD, cornerRadius: '6px',
            paddingTop: '7px', paddingBottom: '7px', paddingStart: '12px', paddingEnd: '12px',
            action: { type: 'uri', uri: LIFF_URL },
            contents: [{ type: 'text', text: '加入冒險 ⚔️', size: 'xs', color: '#080808', weight: 'bold' }],
          },
        ],
      },
      body: {
        // 角色底圖 + 服裝圖層疊加區
        type: 'box', layout: 'vertical', paddingAll: '0px',
        contents: [
          {
            type: 'box', layout: 'vertical', paddingAll: '0px',
            ...(sceneBackground ? { background: sceneBackground } : {}),
            contents: dollArea,
          },
        ],
      },
      footer: {
        // 玩家名稱 + 等級稱號
        type: 'box', layout: 'vertical', paddingAll: '10px', spacing: 'xs',
        contents: [
          { type: 'text', text: `✨ ${name} 的燈燈`, size: 'sm', color: '#ffffff', weight: 'bold', align: 'center' },
          { type: 'text', text: `LV.${level} ◆ ${title}`, size: 'xxs', color: GOLD, align: 'center', margin: 'xs' },
        ],
      },
    },
  }
}

// ── 組裝「師門關係」Flex Message ───────────────────────────────────────────
// 觸發指令：!師門
// 顯示師父名稱、門下弟子列表、推坑碼、召募徒弟按鈕
const buildLineageCard = (
  user: Record<string, unknown>,
  disciples: string[],
) => {
  const name     = safeName(user.display_name)
  const referral = user.my_referral_code as string | undefined
  const shareUrl = referral ? `${LIFF_URL}?ref=${referral}` : LIFF_URL

  const MAX = 8
  const shown = disciples.slice(0, MAX)
  const extra = disciples.length - MAX

  // 徒弟列表列
  const discipleRows: unknown[] = shown.map(d => ({
    type: 'box', layout: 'horizontal', alignItems: 'center', paddingTop: '5px', paddingBottom: '5px',
    contents: [
      { type: 'text', text: '└─', size: 'xs', color: '#444444', flex: 0 },
      { type: 'text', text: d, size: 'sm', color: '#cccccc', margin: 'md' },
    ],
  }))
  if (extra > 0) {
    discipleRows.push({ type: 'text', text: `    … 另 +${extra} 人`, size: 'xs', color: '#555555', margin: 'xs' })
  }

  return {
    type: 'flex',
    altText: `⚔️ ${name} 的門派`,
    contents: {
      type: 'bubble',
      size: 'mega',
      styles: {
        header: { backgroundColor: '#080808' },
        body:   { backgroundColor: '#0d0d0d' },
        footer: { backgroundColor: '#080808' },
      },
      header: {
        type: 'box', layout: 'horizontal', paddingAll: '12px', alignItems: 'center',
        contents: [
          { type: 'text', text: 'SPOTLIGHT LARP', size: 'xs', color: GOLD, weight: 'bold', flex: 1 },
          {
            type: 'box', layout: 'vertical', flex: 0,
            backgroundColor: GOLD, cornerRadius: '20px',
            paddingTop: '4px', paddingBottom: '4px', paddingStart: '12px', paddingEnd: '12px',
            contents: [{ type: 'text', text: '我的師門', size: 'xs', color: '#080808', weight: 'bold' }],
          },
        ],
      },
      body: {
        type: 'box', layout: 'vertical', paddingAll: '16px', spacing: 'none',
        contents: [
          // 掌門（自己）
          {
            type: 'box', layout: 'horizontal', alignItems: 'center',
            paddingAll: '10px', backgroundColor: '#D4AF3714', cornerRadius: '8px',
            contents: [
              { type: 'text', text: '👑', size: 'md', flex: 0 },
              { type: 'text', text: name, size: 'lg', color: GOLD, weight: 'bold', margin: 'md', flex: 1 },
              {
                type: 'box', layout: 'vertical', flex: 0,
                backgroundColor: '#D4AF3726', cornerRadius: '10px',
                paddingTop: '2px', paddingBottom: '2px', paddingStart: '8px', paddingEnd: '8px',
                contents: [{ type: 'text', text: `門下 ${disciples.length} 人`, size: 'xxs', color: GOLD, weight: 'bold' }],
              },
            ],
          },
          // 徒弟列表
          disciples.length > 0
            ? {
                type: 'box', layout: 'vertical', paddingStart: '12px', paddingTop: '8px', spacing: 'none',
                contents: discipleRows,
              }
            : { type: 'text', text: '尚無門下弟子，快去召募吧！', size: 'xs', color: '#444444', align: 'center', margin: 'lg' },
        ],
      },
      ...(referral ? {
        footer: {
          type: 'box', layout: 'vertical', paddingAll: '12px',
          contents: [{
            type: 'button',
            action: { type: 'uri', label: '點我拜師 ⚔️', uri: shareUrl },
            style: 'primary',
            color: GOLD,
            height: 'sm',
          }],
        },
      } : {}),
    },
  }
}

// ── 組裝「群組規則」Flex Message ───────────────────────────────────────────
// 觸發時機：memberJoined 事件（有人加入群組）
// 從 group_settings 表讀取規則內容後組裝 Flex 回傳
const buildRulesCard = (rulesText: string) => ({
  type: 'flex',
  altText: '劇光燈群組規則',
  contents: {
    type: 'bubble',
    size: 'mega',
    styles: {
      header: { backgroundColor: '#080808' },
      body:   { backgroundColor: '#0d0d0d' },
      footer: { backgroundColor: '#080808' },
    },
    header: {
      type: 'box', layout: 'horizontal', paddingAll: '12px', alignItems: 'center',
      contents: [
        { type: 'text', text: 'SPOTLIGHT LARP', size: 'xs', color: GOLD, weight: 'bold', flex: 1 },
        {
          type: 'box', layout: 'vertical', flex: 0,
          backgroundColor: GOLD, cornerRadius: '20px',
          paddingTop: '4px', paddingBottom: '4px', paddingStart: '12px', paddingEnd: '12px',
          contents: [{ type: 'text', text: '群組規則', size: 'xs', color: '#080808', weight: 'bold' }],
        },
      ],
    },
    body: {
      type: 'box', layout: 'vertical', paddingAll: '16px',
      contents: [
        { type: 'text', text: rulesText || '歡迎加入劇光燈！', color: '#dddddd', size: 'sm', wrap: true },
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', paddingAll: '12px',
      contents: [
        {
          type: 'box', layout: 'vertical',
          backgroundColor: GOLD, cornerRadius: '8px',
          paddingTop: '10px', paddingBottom: '10px',
          action: { type: 'uri', uri: LIFF_URL },
          contents: [{ type: 'text', text: '開始冒險 ⚔️', size: 'sm', color: '#080808', weight: 'bold', align: 'center' }],
        },
      ],
    },
  },
})

// ── LINE 回覆訊息 ──────────────────────────────────────────────────────────
// 使用 replyToken 回覆，每個 token 只能用一次且有時效限制
const lineReplyRaw = (replyToken: string, messages: unknown[]) =>
  fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${LINE_CHANNEL_TOKEN}` },
    body: JSON.stringify({ replyToken, messages }),
  })

// ── 漏回的工作訊息（公車表指令、車友名單）：存起來，同群組下一次有 token 時補回 ──────────
// 不用 push（群組推播照人數算額度）。表：line_pending_replies（supabase/line_pending_replies.sql）
const PENDING_TTL_MS = 2 * 3600_000
const PENDING_HEAD = { type: 'text', text: '🙏 燈燈剛剛漏回了，補上：' }
const isTokenGone = (err: string) => /reply ?token/i.test(err)
type Pending = { gid: string; ids: number[]; msgs: unknown[]; used: boolean }
const pendingByToken = new Map<string, Pending>() // 用 token 當 key：同一個 isolate 同時處理好幾個請求也不會混

const savePending = async (groupId: string, messages: unknown[], tag: string) => {
  if (!groupId || !messages.length) return
  try { await dbInsert('line_pending_replies', { group_id: groupId, messages, tag }) }
  catch (e) { console.error('savePending:', e) }
}

// 每個事件開始前：這個群組有沒有還沒補的
const beginPending = async (event: Record<string, unknown>) => {
  const src = event.source as Record<string, unknown> | undefined
  const token = event.replyToken as string | undefined
  if (src?.type !== 'group' || !src.groupId || !token) return
  const gid = String(src.groupId)
  try {
    const since = new Date(Date.now() - PENDING_TTL_MS).toISOString()
    const rows = await dbGet(`line_pending_replies?group_id=eq.${encodeURIComponent(gid)}&delivered_at=is.null&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc&select=id,messages`)
    if (Array.isArray(rows) && rows.length) {
      pendingByToken.set(token, { gid, ids: rows.map((r: any) => r.id), msgs: rows.flatMap((r: any) => r.messages || []), used: false })
    }
  } catch (e) { console.error('beginPending:', e) }
}

// 事件處理完：token 沒被用掉（例如只是聊天）→ 拿來補回
const flushPending = async (event: Record<string, unknown>) => {
  const token = event.replyToken as string | undefined
  if (!token) return
  const p = pendingByToken.get(token)
  if (p && !p.used && p.msgs.length) await lineReply(token, [])
  pendingByToken.delete(token)
}

// 所有回覆都走這裡：這個 token 有待補的 → 補的放前面、這次的放後面（一次最多 5 則，放不下就先不補）
const lineReply = async (replyToken: string, messages: unknown[]): Promise<Response> => {
  const p = pendingByToken.get(replyToken)
  if (!p) return lineReplyRaw(replyToken, messages)
  p.used = true
  const room = 5 - messages.length
  if (!p.msgs.length || room < 2) return lineReplyRaw(replyToken, messages)
  const res = await lineReplyRaw(replyToken, [PENDING_HEAD, ...p.msgs].slice(0, room).concat(messages))
  if (res.ok) {
    await dbPatch('line_pending_replies', `id=in.(${p.ids.join(',')})`, { delivered_at: new Date().toISOString() })
    p.msgs = []
    return res
  }
  const err = await res.clone().text()
  console.error('pending reply failed', res.status, err.slice(0, 300))
  if (isTokenGone(err) || !messages.length) return res // token 也失效了：留著下次補
  return lineReplyRaw(replyToken, messages)            // 補的那幾則有問題：至少把這次的回掉
}

// 群組成員的 LINE 名稱（不需要對方加好友）
const groupMemberName = async (groupId: string, userId: string): Promise<string> => {
  const res = await fetch(`https://api.line.me/v2/bot/group/${groupId}/member/${userId}`, {
    headers: { 'Authorization': `Bearer ${LINE_CHANNEL_TOKEN}` },
  })
  if (!res.ok) return ''
  return ((await res.json()).displayName as string) || ''
}

const dbPatch = (table: string, filter: string, payload: Record<string, unknown>) =>
  fetch(`${SUPABASE_URL}/rest/v1/${table}?${filter}`, {
    method: 'PATCH',
    headers: { ...dbHeaders, 'Prefer': 'return=minimal' },
    body: JSON.stringify(payload),
  })

// 新增或更新（主鍵相同就合併欄位）
const dbUpsert = (table: string, payload: Record<string, unknown>) =>
  fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...dbHeaders, 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(payload),
  })

// 群組名稱與頭像（不需要認證帳號）
const groupSummary = async (groupId: string): Promise<{ groupName?: string; pictureUrl?: string }> => {
  const res = await fetch(`https://api.line.me/v2/bot/group/${groupId}/summary`, {
    headers: { 'Authorization': `Bearer ${LINE_CHANNEL_TOKEN}` },
  })
  if (!res.ok) { console.error('group summary', res.status, await res.text()); return {} }
  return await res.json()
}

// 群組名稱解析（日期時間劇本、XX 未定）在 _shared/bus.ts

// 手動指令「群組名稱」：重讀一次群組名稱，更新記錄並回報拆出來的日期時間劇本
// （LINE 沒有改名事件；不自動查，群組改名後打這個指令就好）
const refreshGroupName = async (groupId: string, replyToken: string) => {
  const { groupName, pictureUrl } = await groupSummary(groupId)
  if (!groupName) { await lineReply(replyToken, [{ type: 'text', text: '😢 燈燈讀不到群組名稱，等一下再試試看' }]); return }
  const g = parseGroupName(groupName)
  const now = new Date().toISOString()
  const r = await dbUpsert('line_groups', {
    group_id: groupId, group_name: groupName, picture_url: pictureUrl || null,
    start_at: g.start_at, script_name: looksLikeBus(g) ? g.script : null, left_at: null, updated_at: now,
  })
  console.log('refresh group name', groupId, groupName, g, 'save:', r.status)
  const res = await lineReply(replyToken, [{ type: 'text', text: looksLikeBus(g)
    ? `📝 讀到新的群組名稱囉\n${describeGroup(g)}`
    : '⚠️ 群組名稱看不出是哪一車\n請改成這樣，再打「群組名稱」：\n11/28 14:00 殺死巫師 @劇光燈\n（還沒定就寫 XX/XX）' }])
  console.log('refresh reply status:', res.status)
}

// 燈燈被拉進群組
// 招呼語底下的指令介紹（只列有開的功能）
// ── 互動選單：點按鈕＝幫玩家在群組打那個指令，直接試玩 ──────────────────────
// 打招呼、新成員加入、打「指令／說明」時出現
const playItems = (features: Record<string, boolean>, bus: boolean) => {
  const items: { cmd: string; desc: string }[] = []
  if (features['feature_summon']) items.push({ cmd: '召喚', desc: '叫出你的燈燈' })
  if (features['feature_card'])   items.push({ cmd: '我的名片', desc: '冒險者名片' })
  if (features['feature_tarot'])  items.push({ cmd: '占卜', desc: '抽一張今日塔羅' })
  if (features['feature_sect'])   items.push({ cmd: '我的師門', desc: '看看你的師門' })
  if (bus)                        items.push({ cmd: '這車', desc: '這車的資訊' })
  if (bus)                        items.push({ cmd: '名單', desc: '看誰在車上・登記上車' })
  return items
}
const playMenu = (features: Record<string, boolean>, bus: boolean, title = '點下面的按鈕跟燈燈玩 ✨') => {
  const items = playItems(features, bus)
  if (!items.length) return null
  return {
    type: 'flex',
    altText: '燈燈可以做這些事，點按鈕試試看',
    contents: {
      type: 'bubble', size: 'kilo',
      body: {
        type: 'box', layout: 'vertical', backgroundColor: '#0d0d0d', paddingAll: '16px', spacing: 'sm',
        contents: [
          { type: 'text', text: title, color: GOLD, weight: 'bold', size: 'sm', wrap: true },
          { type: 'text', text: '也可以直接在群組打按鈕上的字', color: '#777777', size: 'xxs', wrap: true },
          ...items.map(it => ({
            type: 'box', layout: 'horizontal', backgroundColor: '#1a1a1a', cornerRadius: '8px',
            paddingAll: '10px', margin: 'sm', alignItems: 'center',
            action: { type: 'message', label: it.cmd, text: it.cmd },
            contents: [
              { type: 'text', text: it.cmd, color: '#ffffff', weight: 'bold', size: 'sm', flex: 0 },
              { type: 'text', text: it.desc, color: '#999999', size: 'xs', align: 'end', flex: 1 },
            ],
          })),
        ],
      },
    },
  }
}
// 這個群組是不是一車（決定選單要不要放「這車」）
// 名稱看得出是一車、綁過公車表、或已經對到公車管家的團，都算（跟 busmembers 記成員的條件一樣）
const isBusGroup = async (groupId: string) => {
  if (!sheetReady() || !groupId) return false
  const row = (await dbGet(`line_groups?group_id=eq.${encodeURIComponent(groupId)}&select=group_name,sheet_code,app_group_id&limit=1`))?.[0]
  return !!(row?.sheet_code || row?.app_group_id || looksLikeBus(parseGroupName(row?.group_name || '')))
}

// 回覆失敗（多半是 Flex 格式被 LINE 退）→ 記下錯誤（後台查得到），再用純文字補回
// 公車表指令的回覆：已經改了公車表，回覆卻失敗（例如 replyToken 失效）→ 記錯誤到 line_command_log 方便查原因
// token 失效的存進 line_pending_replies，下次同群組有人說話時補回（不用 push：群組推播照人數算額度）
const busReplyFor = (groupId: string) => async (replyToken: string, messages: unknown[]): Promise<Response> => {
  const res = await lineReply(replyToken, messages)
  if (res.ok) return res
  const err = (await res.text()).slice(0, 900)
  console.error('bus reply failed', res.status, err)
  await dbInsert('line_command_log', { command: '__error:bus', line_user_id: `${res.status} ${err}`, group_id: groupId || null })
  if (isTokenGone(err)) await savePending(groupId, messages, 'bus') // 下次同群組有人說話時補回
  return new Response(err, { status: res.status }) // body 已讀過，換一個給呼叫端（公車文會再用純文字重回）
}

// pendingGid：工作類（車友名單）才給；token 失效時存起來下次補回。娛樂類（選單）不給 → 失敗就算了
const replyOr = async (replyToken: string, messages: unknown[], fallback: string, tag: string, pendingGid = '') => {
  const res = await lineReply(replyToken, messages)
  if (res.ok) return
  const err = (await res.text()).slice(0, 900)
  console.error(tag, 'reply failed', res.status, err)
  await dbInsert('line_command_log', { command: `__error:${tag}`, line_user_id: `${res.status} ${err}` })
  if (isTokenGone(err)) { if (pendingGid) await savePending(pendingGid, messages, tag); return }
  if (fallback) await lineReply(replyToken, [{ type: 'text', text: fallback }])
}

// ── 群組基本客服 ────────────────────────────────────────────────────────────
// 同一個群組、同一題 3 分鐘內不重複回（好幾個人接連問同一件事時不洗版）
const faqRecent = new Map<string, number>()
const FAQ_COOLDOWN_MS = 3 * 60_000
const handleFaq = async (event: Record<string, unknown>, groupId: string, text: string) => {
  if (!looksLikeQuestion(text)) return
  const raw = (await dbGet('group_settings?key=eq.faq_entries&select=value&limit=1'))?.[0]?.value
  const entries = parseFaqEntries(raw)
  const needsApp = wantsAppInfo(text)
  const car = wantsCarInfo(text) ? await carInfoForGroup(groupId, needsApp).catch(e => { console.error('faq car:', e); return null }) : null
  const answers = answerFaq(text, entries, car)
  if (needsApp && !answers.length) {
    console.log('faq: 無可用的飲食或調酒回答', groupId)
    answers.push({ key: 'car:food-drink-unknown', text: '這場的飲食或調酒資訊還需要確認，請問一下這團的主揪喔～' })
  }
  const now = Date.now()
  const hits = answers.filter(h => (now - (faqRecent.get(`${groupId}|${h.key}`) || 0)) > FAQ_COOLDOWN_MS)
  if (!hits.length) return
  hits.forEach(h => faqRecent.set(`${groupId}|${h.key}`, now))
  // 圖片被 LINE 退（網址失效等）→ 至少把文字回出去
  await replyOr(event.replyToken as string, faqMessages(hits), hits.map(h => h.text).filter(Boolean).join('\n\n'), 'faq')
  await dbInsert('line_command_log', { command: '客服', line_user_id: (event.source as Record<string, unknown>)?.userId ?? null, group_id: groupId })
  console.log('faq', groupId, hits.map(h => h.key))
}

const commandGuide = (features: Record<string, boolean>, bus: boolean) => {
  const items: string[] = []
  if (features['feature_summon']) items.push('・召喚｜叫出你的燈燈')
  if (features['feature_card'])   items.push('・我的名片｜冒險者名片')
  if (features['feature_tarot'])  items.push('・占卜｜抽一張今日塔羅')
  if (features['feature_sect'])   items.push('・我的師門｜看看你的師門')
  if (bus)                        items.push('・這車｜這車的資訊')
  return items.length ? `\n\n✨ 在群組打這些字叫我出來玩：\n${items.join('\n')}` : ''
}

const handleBotJoined = async (event: Record<string, unknown>, features: Record<string, boolean>) => {
  const src = event.source as Record<string, unknown>
  if (src?.type !== 'group' || !src.groupId) return // 多人聊天室（room）沒有名稱，先不處理
  const groupId = src.groupId as string
  const { groupName, pictureUrl } = await groupSummary(groupId)
  const now = new Date().toISOString()
  const g = parseGroupName(groupName || '')
  const r = await dbUpsert('line_groups', {
    group_id: groupId, group_name: groupName || null, picture_url: pictureUrl || null,
    start_at: g.start_at, script_name: looksLikeBus(g) ? g.script : null,
    joined_at: now, left_at: null, updated_at: now,
  })
  console.log('join', groupId, groupName, g, 'save:', r.status)
  const bus = sheetReady() && looksLikeBus(g)
  const hello = groupName && looksLikeBus(g)
    ? `大家安安🧡 我是劇光燈的燈燈！\n這次陪大家搭的車是👇\n${describeGroup(g)}`
    : '大家安安🧡 我是劇光燈的燈燈！'
  const menu = playMenu(features, bus)
  const messages: unknown[] = [{ type: 'text', text: menu ? hello : hello + commandGuide(features, bus) }]
  if (menu) messages.push(menu)
  // 有接公車表、名稱裡有劇本 → 順便找找看是哪一車
  if (sheetReady() && looksLikeBus(g)) {
    try { messages.push(candidatesMessage(findCandidates(await readSheet(), g), g)) }
    catch (e) { console.error('join bus lookup error:', e) }
  }
  const res = await lineReply(event.replyToken as string, messages)
  console.log('join reply status:', res.status)
}

// ── 事件處理 ───────────────────────────────────────────────────────────────
// 逐一處理 LINE 傳來的 events 陣列
// 只處理文字訊息（type=message, message.type=text）
// 非指令文字直接跳過，不做任何回應
const handleEvents = async (events: Record<string, unknown>[]) => {
  // 一次撈所有功能開關，預設全開（讀取失敗時不影響正常運作）
  const featureKeys = ['feature_rules', 'feature_tarot', 'feature_summon', 'feature_card', 'feature_sect']
  const features: Record<string, boolean> = {}
  featureKeys.forEach(k => { features[k] = true })
  features['feature_team'] = false // 揪團：預設關，後台打開才有
  featureKeys.push('feature_team')
  features['feature_faq'] = false // 群組客服：預設關，後台打開才有
  featureKeys.push('feature_faq')
  try {
    const featuresData = await dbGet(`group_settings?key=in.(${featureKeys.join(',')})&select=key,value`)
    if (Array.isArray(featuresData)) {
      for (const row of featuresData as { key: string; value: string }[]) {
        features[row.key] = row.value === 'true'
      }
    }
  } catch (e) {
    console.error('features load error (using defaults):', e)
  }
  console.log('features:', features)

  // 群組成員紀錄＋寫進公車管家：跟其他處理同時跑，全部事件處理完再等它們結束
  const background: Promise<void>[] = []

  for (const event of events) {
    await beginPending(event)
    try {
    console.log('event.type:', event.type)
    background.push(trackMembers(event).catch(e => console.error('trackMembers error:', e)))

    // ── 「名單」：車友名單（公車群組才有，其他群組讓給揪團的「名單」）＋「我也在車上」按鈕 ──
    {
      const src = event.source as Record<string, unknown>
      const m = event.message as Record<string, unknown> | undefined
      const pb = event.postback as Record<string, unknown> | undefined
      if (src?.type === 'group' && src.groupId) {
        const gid = String(src.groupId)
        if (event.type === 'postback' && pb?.data === 'roster|join') {
          try { await replyOr(event.replyToken as string, [await rosterJoin(gid, String(src.userId || ''))], '✅ 記到名單囉', 'rosterJoin', gid) }
          catch (e) { console.error('roster join:', e); await lineReply(event.replyToken as string, [{ type: 'text', text: '😢 燈燈記名單時跌倒了，等一下再試試看' }]) }
          continue
        }
        if (event.type === 'message' && m?.type === 'text'
            && /^[!！]?\s*(名單|車友名單|同步名單|名單同步)$/.test(String(m.text || '').trim())
            && await isBusGroup(gid)) {
          try { await replyOr(event.replyToken as string, [await rosterCommand(gid)], '😢 名單卡片出不來，工程這邊查一下', 'roster', gid) }
          catch (e) { console.error('roster:', e); await lineReply(event.replyToken as string, [{ type: 'text', text: '😢 燈燈翻名單時跌倒了，等一下再試試看' }]) }
          continue
        }
      }
    }

    // ── 指令使用紀錄（後台看次數）────────────────────────────────────────────
    if (event.type === 'message' && (event.message as Record<string, unknown>)?.type === 'text') {
      const c = String((event.message as Record<string, unknown>).text || '').trim().replace(/^[!！]\s*/, '')
      const logged = c === '這台車' || c === '這班' ? '這車' : ['說明', '功能', '燈燈指令'].includes(c) ? '指令' : ['車友名單', '同步名單', '名單同步'].includes(c) ? '名單' : GREETING.test(c) ? '打招呼' : c
      if (LOGGED_COMMANDS.has(logged)) {
        const src = event.source as Record<string, unknown>
        try {
          await dbInsert('line_command_log', { command: logged, line_user_id: src?.userId ?? null, group_id: src?.groupId ?? null })
        } catch (e) { console.error('command log error:', e) }
      }
    }

    // ── 公車表指令（綁定／這車／誠徵／滿了／解除綁定）─────────────────────────
    try {
      const busGid = String((event.source as Record<string, unknown>)?.groupId || '')
      if (await handleBusEvent(event, { reply: busReplyFor(busGid) })) continue
    } catch (e) {
      console.error('bus event error:', e)
    }

    // ── 揪團指令（規格 docs/group-session-api.md）：是揪團指令就處理完跳下一則 ──
    if (features['feature_team']) {
      try {
        if (await handleTeamEvent(event, { reply: lineReply, profileName: groupMemberName })) continue
      } catch (e) {
        console.error('team event error:', e)
      }
    }

    // ── 燈燈被拉進群組：讀群組名稱、記下來、打招呼 ───────────────────────────
    if (event.type === 'join') {
      try { await handleBotJoined(event, features) } catch (e) { console.error('join error:', e) }
      continue
    }
    // ── 燈燈被踢出群組：記離開時間（leave 事件沒有 replyToken，不能說話）──────
    if (event.type === 'leave') {
      const gid = (event.source as Record<string, unknown>)?.groupId as string
      if (gid) {
        const now = new Date().toISOString()
        const r = await dbPatch('line_groups', `group_id=eq.${encodeURIComponent(gid)}`, { left_at: now, updated_at: now })
        console.log('leave', gid, r.status)
      }
      continue
    }

    // ── 有人加入群組：發送群組規則 ─────────────────────────────────────────
    if (event.type === 'memberJoined') {
      if (!features['feature_rules']) {
        console.log('feature_rules is off, skip')
        continue
      }
      const replyToken = event.replyToken as string
      const settingsData = await dbGet('group_settings?key=eq.join_rules&limit=1')
      const rulesText = (settingsData?.[0]?.value as string) || '歡迎加入劇光燈！'
      const gid = String((event.source as Record<string, unknown>)?.groupId || '')
      const menu = playMenu(features, await isBusGroup(gid), '歡迎上車！點按鈕跟燈燈打個招呼 ✨')
      const replyRes = await lineReply(replyToken, [buildRulesCard(rulesText), ...(menu ? [menu] : [])])
      console.log('memberJoined reply status:', replyRes.status, await replyRes.text())
      continue
    }

    // ── 「指令」或打招呼（泥豪、你好、嗨…）：叫出互動選單 ──────────────────────
    {
      const m = event.message as Record<string, unknown> | undefined
      const t = String(m?.text || '').trim().replace(/^[!！]\s*/, '')
      const isMenu = /^(指令|說明|功能|燈燈指令)$/.test(t)
      const isHi = GREETING.test(t)
      if (event.type === 'message' && m?.type === 'text' && (isMenu || isHi)) {
        const src = event.source as Record<string, unknown>
        const menu = playMenu(features, src?.type === 'group' ? await isBusGroup(String(src.groupId || '')) : false,
          isHi ? '泥豪呀～我是燈燈 🧡\n點按鈕跟我玩 ✨' : undefined)
        if (menu) await replyOr(event.replyToken as string, [menu], commandGuide(features, false).trim(), 'menu')
        continue
      }
    }

    if (event.type !== 'message') continue
    const msg = event.message as Record<string, unknown>
    console.log('msg.type:', msg?.type, '| text:', msg?.text)
    if (msg?.type !== 'text') continue

    const text = (msg.text as string).trim()
    console.log('text:', JSON.stringify(text))

    // 支援全形驚嘆號（！）與半形（!）前綴，也支援不加前綴
    const cmd    = text.replace(/^[!！]/, '').trim()
    const isCard   = cmd === '我的名片'
    const isMascot = cmd === '召喚'
    const isTarot  = cmd === '占卜'
    const isRules  = cmd === '版規'
    const isSect   = cmd === '我的師門'

    const source = event.source as Record<string, unknown>

    // ── 群組名稱指令：重讀群組名稱（改名後手動觸發）──────────────────────────
    if (cmd === '群組名稱' && source.type === 'group' && source.groupId) {
      try { await refreshGroupName(source.groupId as string, event.replyToken as string) }
      catch (e) { console.error('refresh group name error:', e) }
      continue
    }

    // 群組訊息且非指令 → 存進 group_messages
    if (source.type === 'group' && !isCard && !isMascot && !isTarot && !isRules && !isSect) {
      dbInsert('group_messages', {
        line_user_id: source.userId as string,
        group_id:     source.groupId as string,
        message:      text,
        sent_at:      new Date((event.timestamp as number)).toISOString(),
      })
    }

    if (!isCard && !isMascot && !isTarot && !isRules && !isSect) {
      // ── 群組基本客服：不用叫燈燈，有人問「幾男幾女？」「地址在哪？」就自己回 ──
      if (features['feature_faq'] && source.type === 'group' && source.groupId) {
        try { await handleFaq(event, String(source.groupId), text) } catch (e) { console.error('faq error:', e) }
      }
      continue
    }

    // ── 版規指令：回傳群組規則 ─────────────────────────────────────────────
    if (isRules) {
      if (!features['feature_rules']) {
        console.log('feature_rules is off, skip')
        continue
      }
      const replyToken = event.replyToken as string
      const settingsData = await dbGet('group_settings?key=eq.join_rules&limit=1')
      const rulesText = (settingsData?.[0]?.value as string) || '歡迎加入劇光燈！'
      const replyRes = await lineReply(replyToken, [buildRulesCard(rulesText)])
      console.log('rules reply status:', replyRes.status, await replyRes.text())
      continue
    }

    const lineUserId = (event.source as Record<string, unknown>).userId as string
    const replyToken = event.replyToken as string
    console.log('lineUserId:', lineUserId)

    // 查詢玩家資料（users 表的 id 就是 LINE userId）
    const users = await dbGet(`users?id=eq.${lineUserId}&limit=1`)
    const user = users?.[0]
    console.log('user found:', !!user)

    // 尚未加入的玩家：用卡片按鈕引導加入
    // （原本用快速回覆，但電腦版 LINE 不顯示、群組裡別人一說話就消失，所以改成卡片內的按鈕）
    if (!user) {
      await lineReply(replyToken, [{
        type: 'flex',
        altText: '你還不是劇光燈的冒險者！點此加入',
        contents: {
          type: 'bubble',
          size: 'kilo',
          styles: { body: { backgroundColor: '#0d0d0d' }, footer: { backgroundColor: '#0d0d0d' } },
          body: {
            type: 'box', layout: 'vertical', paddingAll: '16px', spacing: 'sm',
            contents: [
              { type: 'text', text: '⚔️ 你還不是劇光燈的冒險者！', color: GOLD, weight: 'bold', size: 'md', wrap: true },
              { type: 'text', text: '點下方按鈕加入，就能使用燈燈的各種功能', color: '#aaaaaa', size: 'sm', wrap: true },
            ],
          },
          footer: {
            type: 'box', layout: 'vertical', paddingAll: '12px', paddingTop: '0px',
            contents: [{
              type: 'button', style: 'primary', color: GOLD, height: 'sm',
              action: { type: 'uri', label: '立即加入', uri: LIFF_URL },
            }],
          },
        },
      }])
      continue
    }

    // ── 名片指令：回傳冒險者名片 ──────────────────────────────────────────
    if (isCard && !features['feature_card']) {
      console.log('feature_card is off, skip')
      continue
    }
    if (isCard) {
      // 並行查詢：遊戲次數 + 推薦人數（若無推薦碼則直接給 0）
      const [games, disciples] = await Promise.all([
        dbCount('game_participants', `user_id=eq.${lineUserId}`),
        user.my_referral_code
          ? dbCount('users', `referred_by=eq.${user.my_referral_code}`)
          : Promise.resolve(0),
      ])
      // 計算加入天數（從 created_at 到現在，無條件進位）
      const days = Math.ceil(
        Math.abs(Date.now() - new Date(user.created_at).getTime()) / 86_400_000
      )
      const replyRes = await lineReply(replyToken, [buildCard(user, { games, days, disciples })])
      console.log('lineReply status:', replyRes.status, await replyRes.text())
    }

    // ── 召喚指令：回傳燈燈吉祥物造型 ─────────────────────────────────────
    if (isMascot && !features['feature_summon']) {
      console.log('feature_summon is off, skip')
      continue
    }
    if (isMascot) {
      // 並行查詢：角色底圖、玩家裝備紀錄、各分類「不裝備」預設圖設定
      const [basesData, equippedData, noneDefaultsData] = await Promise.all([
        dbGet('wardrobe_bases?is_default=eq.true&is_active=eq.true&limit=1'),
        dbGet(`user_wardrobe_equipped?user_id=eq.${lineUserId}&limit=1`),
        dbGet('wardrobe_none_defaults?select=category,img_url'),
      ])

      // 找不到底圖時 fallback 到預設角色圖
      const baseUrl = basesData?.[0]?.img_url || 'https://meee.com.tw/hLmrwbm.png'
      // equippedMap 格式：{ hat: 'item-uuid', top: 'item-uuid', ... }
      // 未裝備的分類不會出現在 key 中（is_none 時不儲存）
      const equippedMap: Record<string, string> = equippedData?.[0]?.equipped || {}
      // 裝備中的場景背景（下架的背景不顯示）
      const bgId = equippedData?.[0]?.background_id as string | null
      const bgData = bgId ? await dbGet(`wardrobe_backgrounds?id=eq.${bgId}&is_active=eq.true&select=img_url`) : null
      const bgUrl = (bgData?.[0]?.img_url as string) || null
      const itemIds = Object.values(equippedMap).filter(Boolean) // 過濾掉 null 值

      // 查詢已裝備道具的圖片 URL
      let layers: { slot: string; url: string }[] = []
      if (itemIds.length > 0) {
        const itemsData = await dbGet(
          `wardrobe_items?id=in.(${itemIds.join(',')})&select=id,category,img_url&is_active=eq.true`
        )
        layers = (itemsData || [])
          .filter((i: Record<string, unknown>) => i.img_url) // 只保留有圖片的道具
          .map((i: Record<string, unknown>) => ({
            slot: i.category as string,
            url:  i.img_url  as string,
          }))
      }

      // 補上「不裝備」預設圖層
      // 若某分類沒有裝備任何道具（不在 equippedMap 中），
      // 且後台 wardrobe_none_defaults 有設定預設圖，就補一層疊在角色上
      for (const nd of (noneDefaultsData || []) as { category: string; img_url: string }[]) {
        if (nd.img_url && !equippedMap[nd.category]) {
          layers.push({ slot: nd.category, url: nd.img_url })
        }
      }

      const name     = safeName(user.display_name)
      const exp      = (user.total_exp as number) || 0
      const info     = getLevelInfo(exp)
      const level    = (user.level as number) || info.level
      const title    = (user.current_title as string) || info.title
      const replyRes = await lineReply(replyToken, [buildDollCard(name, baseUrl, layers, level, title, bgUrl)])
      console.log('mascot reply status:', replyRes.status, await replyRes.text())
    }

    // ── 抽塔羅指令 ────────────────────────────────────────────────────────────
    if (isTarot && !features['feature_tarot']) {
      console.log('feature_tarot is off, skip')
      continue
    }
    if (isTarot) {
      // 並行撈牌庫 + bot 人格設定
      const [cardsData, settingsData] = await Promise.all([
        dbGet('tarot_cards?is_active=eq.true&select=name,image_url,image_url_reversed,meaning_upright,meaning_reversed'),
        dbGet('group_settings?key=in.(tarot_sender_name,tarot_sender_icon_url)&select=key,value'),
      ])

      if (!cardsData || cardsData.length === 0) {
        await lineReply(replyToken, [{ type: 'text', text: '命運的牌庫尚未建立，請稍候...' }])
        continue
      }

      // 隨機抽一張牌 + 隨機正/逆位
      const card      = cardsData[Math.floor(Math.random() * cardsData.length)]
      const reversed  = Math.random() < 0.5
      const meaning   = reversed ? card.meaning_reversed : card.meaning_upright
      const cardImage = reversed ? (card.image_url_reversed || card.image_url) : card.image_url
      const direction = reversed ? '逆位' : '正位'
      const dirColor  = reversed ? '#9b59b6' : '#D4AF37'

      // 讀取 sender 設定
      const nameRow = (settingsData || []).find((r: Record<string, string>) => r.key === 'tarot_sender_name')
      const iconRow = (settingsData || []).find((r: Record<string, string>) => r.key === 'tarot_sender_icon_url')
      const senderName = nameRow?.value || '命運女神'
      const senderIcon = iconRow?.value || ''

      const flexMsg: Record<string, unknown> = {
        type: 'flex',
        altText: `${card.name}（${direction}）— ${meaning?.slice(0, 30) || ''}`,
        sender: { name: senderName, ...(senderIcon ? { iconUrl: senderIcon } : {}) },
        contents: {
          type: 'bubble',
          size: 'kilo',
          styles: {
            header: { backgroundColor: '#0a0608' },
            body:   { backgroundColor: '#0d0a10' },
            footer: { backgroundColor: '#0a0608' },
          },
          header: {
            type: 'box', layout: 'horizontal', paddingAll: '12px', alignItems: 'center',
            contents: [
              { type: 'text', text: 'TAROT', size: 'xs', color: dirColor, weight: 'bold', flex: 1, letterSpacing: '3px' },
              {
                type: 'box', layout: 'vertical', flex: 0,
                backgroundColor: dirColor, cornerRadius: '10px',
                paddingTop: '3px', paddingBottom: '3px', paddingStart: '10px', paddingEnd: '10px',
                contents: [{ type: 'text', text: direction, size: 'xs', color: '#000', weight: 'bold' }],
              },
            ],
          },
          ...(cardImage ? {
            hero: {
              type: 'image',
              url: cardImage,
              size: 'full',
              aspectRatio: '2:3',
              aspectMode: 'cover',
            },
          } : {}),
          body: {
            type: 'box', layout: 'vertical', paddingAll: '16px', spacing: 'sm',
            contents: [
              { type: 'text', text: card.name, size: 'lg', color: dirColor, weight: 'bold', align: 'center' },
              { type: 'separator', color: '#2a2a2a', margin: 'md' },
              {
                type: 'text',
                text: meaning || '牌義尚未填寫',
                size: 'sm', color: '#cccccc', wrap: true, lineSpacing: '6px', margin: 'md',
              },
            ],
          },
          footer: {
            type: 'box', layout: 'vertical', paddingAll: '10px',
            contents: [
              { type: 'text', text: `由 ${senderName} 為你揭示`, size: 'xxs', color: '#444', align: 'center' },
            ],
          },
        },
      }

      const tarotRes = await lineReply(replyToken, [flexMsg])
      console.log('tarot reply status:', tarotRes.status, await tarotRes.text())
    }

    // ── 師門指令：顯示師父、徒弟、推坑碼 ─────────────────────────────────
    if (isSect && !features['feature_sect']) {
      console.log('feature_sect is off, skip')
      continue
    }
    if (isSect) {
      const disciplesData = user.my_referral_code
        ? await dbGet(`users?referred_by=eq.${user.my_referral_code}&select=display_name`)
        : []

      const disciples = ((disciplesData as Record<string, unknown>[]) || []).map(d => safeName(d.display_name))

      const replyRes = await lineReply(replyToken, [buildLineageCard(user, disciples)])
      console.log('sect reply status:', replyRes.status, await replyRes.text())
    }
    } finally {
      // 這個事件沒用掉 token（例如只是聊天）→ 拿來補回漏回的工作訊息
      try { await flushPending(event) } catch (e) { console.error('flushPending:', e) }
    }
  }
  await Promise.allSettled(background)
}

// ── 主 Handler ─────────────────────────────────────────────────────────────
// Supabase Edge Function 入口點
// 1. 只接受 POST（LINE Webhook 固定用 POST）
// 2. 驗證 LINE 簽名，防止偽造請求
// 3. 解析 events 並交給 handleEvents 處理
// 4. 立即回 200 OK（LINE 要求 30 秒內回應）
Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })

  const body      = await req.text()
  const signature = req.headers.get('x-line-signature') || ''

  const valid = await verifySignature(body, signature)
  console.log('sig_header:', signature.slice(0, 10), '| secret_len:', LINE_CHANNEL_SECRET.length, '| valid:', valid)
  if (!valid) {
    return new Response('Unauthorized', { status: 401 })
  }

  const { events = [] } = JSON.parse(body)

  await handleEvents(events)

  return new Response('OK', { status: 200 })
})
