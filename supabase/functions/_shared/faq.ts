// ── 群組基本客服：問句＋關鍵字才回 ────────────────────────────────────────────
// 純函式，沒有用到 Deno：後台「試打一句話」也直接 import 這支，判斷結果跟燈燈一模一樣
//
// 兩種答案：
// 1. 這團的資訊（人數、時長、價格、類型、換裝、日期時間）：從群組綁定的公車表那列帶出來
// 2. 後台問答表（地址、停車、付款…）：group_settings.faq_entries，關鍵字用逗號分隔

// image：圖片網址（https、JPG/PNG），燈燈回完文字再送圖；可以只放圖不寫字
export type FaqEntry = { id: string; keywords: string; answer: string; enabled: boolean; image?: string }

// 這團的資訊：欄位跟公車表 A～M 一樣（沒有的就空字串）
export type CarInfo = {
  title: string; genre: string; people: string; cross: string; price: string; want: string
  date: string; weekday: string; time: string; hours: string; costume: string; site: string
  // 公車管家那團的「不方便飲食」「有調酒」設定 → 跟行前提醒同一句（沒對到公車管家的團就沒有）
  food?: string; drink?: string
}

export type FaqHit = { key: string; text: string; image?: string }

// 問句：接受問號、口語疑問詞，以及只寫主題的客服短問法
// 太長的多半是在聊天或貼文，不接
const QUESTION = /[?？]|嗎|請問|想問|怎麼|怎樣|如何|幾|多久|多少|哪|什麼|甚麼|是不是|有沒有|要不要|可不可以|能不能|方不方便|行不行|可否|能否|有無|[呢咧]$/
const clean = (t: string) => t.replace(/\s+/g, '').toLowerCase()
// 簡短的主題可以單獨成句。完整的陳述仍須有疑問用語才會觸發。
const SHORT_QUESTION = /^(?:地址|停車|停車資訊|付款方式|匯款資訊|匯款帳號|菜單|人數|價格|費用|時長|換裝|調酒|飲食|外食|外送|(?:這場|這團)?(?:可以|能|可)(?:吃東西|外食|外送|叫外送|帶飲料))$/
export const looksLikeQuestion = (text: string) => {
  const t = text.trim()
  return t.length <= 60 && (QUESTION.test(t) || SHORT_QUESTION.test(clean(t)))
}

// 這團的資訊：每一種問法 → 要回哪一欄
type CarIntent = { key: string; re: RegExp; answer: (c: CarInfo) => string }
const yuan = (p: string) => /^\d+$/.test(p) ? `$${p} / 人` : p
const hrs = (h: string) => /^\d+(\.\d+)?$/.test(h) ? `約 ${h} 小時` : h
const CAR_INTENTS: CarIntent[] = [
  { key: 'people', re: /幾男幾女|男女|幾個人|幾人|人數|反串|缺幾|還缺|幾位/,
    answer: c => [
      c.people && `👥 人數：${c.people}${c.cross ? `（${c.cross}）` : ''}`,
      c.want && `🙋 目前誠徵：${c.want}`,
    ].filter(Boolean).join('\n') },
  { key: 'hours', re: /多久|多長|幾個?小時|幾點結束|幾點散|時長|玩多/,
    answer: c => c.hours ? `⏱️ 時長：${hrs(c.hours)}` : '' },
  { key: 'price', re: /多少錢|價格|價錢|費用|收費|票價|一個人多少|一人多少|多少\$/,
    answer: c => c.price ? `💰 價格：${yuan(c.price)}` : '' },
  { key: 'genre', re: /歡樂|情感|恐怖|推理|硬核|機制|陣營|類型|哪種本|什麼本|甚麼本|哭本|嚇人|會怕/,
    answer: c => c.genre ? `🎭 類型：${c.genre}` : '' },
  { key: 'costume', re: /換裝|服裝|穿什麼|要穿|穿搭|衣服|cos/,
    answer: c => c.costume ? `👗 ${c.costume}` : '' },
  { key: 'when', re: /幾點(開始|集合|到|入場|開|的場|場)|幾點[?？]*$|哪天|哪一天|星期幾|禮拜幾|什麼時候(開始|玩|開)|日期是|時間是/,
    answer: c => c.date ? `📅 ${c.date}${c.weekday ? `（${c.weekday.replace('星期', '')}）` : ''}${c.time ? ` ${c.time}` : ''}` : '' },
  // 下面兩個要讀公車管家（APP_INTENTS）
  { key: 'food', re: /可以吃|能吃|(?:可不可以|能不能|可否|能否)吃|吃東西|邊玩邊吃|飲食|外送|外食|外賣|帶食物|帶吃的|零食|便當|先吃|吃飽再|宵夜|晚餐|午餐|uber|foodpanda/,
    answer: c => c.food || '' },
  { key: 'drink', re: /調酒|喝酒|有酒|酒精|飲酒|喝的|飲料/,
    answer: c => c.drink || '' },
]
const APP_INTENTS = new Set(['food', 'drink'])

const intentsOf = (text: string) => {
  if (!looksLikeQuestion(text)) return []
  const t = clean(text)
  return CAR_INTENTS.filter(i => i.re.test(t))
}
// 這句話會用到「這團的資訊」嗎？要不要去問公車管家？（先判斷，免得每句話都去讀）
export const wantsCarInfo = (text: string) => intentsOf(text).length > 0
export const wantsAppInfo = (text: string) => intentsOf(text).some(i => APP_INTENTS.has(i.key))

// 後台問答表：問句可以包含關鍵字，短語也可以直接對到整個關鍵字
const keywordsOf = (e: FaqEntry) => e.keywords.split(/[,，、\n]/).map(clean).filter(Boolean)
export const hasContent = (e: FaqEntry) => !!(e.answer.trim() || e.image)

// 主判斷：回傳要回的答案（一句話最多 3 段，免得洗版）
export function answerFaq(text: string, entries: FaqEntry[], car: CarInfo | null): FaqHit[] {
  const question = looksLikeQuestion(text)
  const t = clean(text)
  const phrase = t.replace(/[!！。]+$/, '')
  const hits: FaqHit[] = []
  for (const e of entries) {
    if (e.enabled && hasContent(e) && keywordsOf(e).some(k => k === t || k === phrase || (question && t.includes(k)))) {
      hits.push({ key: `faq:${e.id}`, text: e.answer.trim(), image: e.image || undefined })
    }
  }
  if (question && car) {
    const carLines = CAR_INTENTS.filter(i => i.re.test(t)).map(i => ({ key: i.key, text: i.answer(car) })).filter(h => h.text)
    if (carLines.length) {
      hits.push({ key: `car:${carLines.map(h => h.key).join('+')}`, text: `🚌《${car.title}》\n` + carLines.map(h => h.text).join('\n') })
    }
  }
  return hits.slice(0, 3)
}

export const parseFaqEntries = (raw: unknown): FaqEntry[] => {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return Array.isArray(v) ? v.filter(e => e && typeof e.keywords === 'string' && typeof e.answer === 'string')
      .map(e => ({ id: String(e.id || ''), keywords: e.keywords, answer: e.answer, enabled: e.enabled !== false,
        image: typeof e.image === 'string' && /^https:\/\//.test(e.image) ? e.image : '' })) : []
  } catch { return [] }
}

// 公車表一列（A～M）→ CarInfo
export const carFromCells = (c: string[]): CarInfo => ({
  title: c[0] || '', genre: c[1] || '', people: c[2] || '', cross: c[3] || '', price: c[4] || '', want: c[5] || '',
  date: c[6] || '', weekday: c[7] || '', time: c[8] || '', hours: c[9] || '', costume: c[10] || '', site: c[12] || '',
})

// 回覆訊息：文字合成一則，圖片各一則（LINE 一次最多 5 則）
export const faqMessages = (hits: FaqHit[]) => {
  const text = hits.map(h => h.text).filter(Boolean).join('\n\n')
  const imgs = hits.map(h => h.image).filter((u): u is string => !!u)
    .map(u => ({ type: 'image', originalContentUrl: u, previewImageUrl: u }))
  return [...(text ? [{ type: 'text', text }] : []), ...imgs].slice(0, 5)
}
