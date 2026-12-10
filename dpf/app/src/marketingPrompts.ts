import type { StructuredRequest } from './ai.js';
import { type Plan, type ProductBrief, briefText, systemPrompt } from './prompts.js';

/** 提示詞一改就要升版本號，ai_calls 會記錄每次用的是哪一版。 */
export const MARKETING_PROMPT_VERSION = 'marketing-v1';

export type CopyKind = 'intro' | 'reels' | 'facebook' | 'short' | 'freebie' | 'email';

export interface CopyKindInfo {
  kind: CopyKind;
  label: string;
  /** 顯示在畫面上的用途說明 */
  hint: string;
  /** 給 AI 的寫作要求 */
  instructions: string;
}

export const COPY_KINDS: readonly CopyKindInfo[] = [
  {
    kind: 'intro',
    label: '商品介紹文案',
    hint: '商品頁或銷售頁使用的完整介紹',
    instructions: `寫一篇放在商品頁的完整介紹，400–700 字。
建議結構：開場點出讀者的處境 → 這份商品是什麼 → 內容包含哪些（依實際章節與內容項目）→ 適合誰、不適合誰 → 購買後可以怎麼用 → 價格與購買方式。
最後一行是行動呼籲，附上商品連結。`,
  },
  {
    kind: 'reels',
    label: 'IG Reels 腳本',
    hint: '30–60 秒短影音分鏡＋貼文說明',
    instructions: `寫一支 30–60 秒的 Instagram Reels 腳本。
格式：依時間分段，每段一行標示時間（例如「0–3 秒」），下面寫「畫面：」「字幕：」「口白：」。
前 3 秒要有能讓人停下來的開場（用讀者的真實處境，不要誇大）。結尾說明怎麼取得商品（「連結在個人檔案」）。
腳本之後空一行，寫「貼文說明：」接 80–150 字的貼文文字，最後一行放 5–10 個中文或英文 hashtag。`,
  },
  {
    kind: 'facebook',
    label: 'Facebook 貼文',
    hint: '粉絲專頁或社團貼文',
    instructions: `寫一則 Facebook 貼文，200–400 字。
段落要短（每段 1–3 句），可以適量使用表情符號（整篇不超過 5 個）。
內容：從讀者的一個具體情境開始 → 這份商品怎麼幫忙 → 內容重點（條列 3–5 點，依實際章節）→ 價格與商品連結。`,
  },
  {
    kind: 'short',
    label: '商品宣傳短文',
    hint: 'LINE、限時動態、Threads 用的短句',
    instructions: `寫 3 則不同角度的宣傳短文，每則 30–80 字，可直接貼到 LINE、IG 限時動態或 Threads。
每則前面標示「版本一」「版本二」「版本三」，各自獨立成段。
三則分別從「痛點」「商品內容」「使用後的改變」切入；至少一則附上商品連結。`,
  },
  {
    kind: 'freebie',
    label: '免費資源下載頁文案',
    hint: '用免費小資源換取名單的引流頁',
    instructions: `寫一個「免費資源下載頁」的文案，用來吸引讀者留下 Email。
免費資源必須取自這份商品實際有的內容（例如其中一章的檢核表或範本的精簡版），不可以發明商品裡沒有的東西；在 notes 寫明建議用哪一部分做成免費資源。
依序寫出這些區塊，每個區塊前標示名稱：「主標題」「副標題」「你會拿到什麼」（3–5 點）「表單按鈕文字」「感謝頁文字」（感謝頁可順帶介紹正式商品與連結）。`,
  },
  {
    kind: 'email',
    label: '電子郵件行銷草稿',
    hint: '寄給名單的推廣信',
    instructions: `寫一封推廣這份商品的電子郵件，寄給已經訂閱的讀者。
依序寫：「主旨候選」（3 個，各 25 字內）「預覽文字」（40 字內）「內文」（300–500 字，像寫給一個人的信，不要像廣告）「行動呼籲」（按鈕文字＋商品連結）。
不要虛構急迫性（例如「最後 24 小時」「名額有限」），除非商品資訊裡有寫。`,
  },
];

export const copyKind = (kind: string): CopyKindInfo | undefined => COPY_KINDS.find((k) => k.kind === kind);

export interface MarketingContext {
  brief: ProductBrief;
  plan: Plan;
  priceTwd: number | null;
  permalink: string | null;
  sections: Array<{ heading: string; body_md: string | null }>;
}

/** 章節內文的節錄（去掉 Markdown 符號），讓 AI 知道實際內容但不必送整本書。 */
export function excerpt(md: string | null, max = 400): string {
  const text = String(md ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+\.|\|)\s?/gm, '')
    .replace(/[*_`|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function marketingRequest(ctx: MarketingContext, kind: CopyKindInfo): StructuredRequest {
  const { plan } = ctx;
  const bullets = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '（無）');
  const chapters = ctx.sections
    .map((s, i) => `${i + 1}. ${s.heading}\n   內容節錄：${excerpt(s.body_md) || '（無）'}`)
    .join('\n');
  const price = ctx.priceTwd ? `NT$${ctx.priceTwd.toLocaleString('en-US')}` : '（未提供，文案中不要寫價格）';
  const link = ctx.permalink ?? '（商品連結）';

  return {
    system: systemPrompt(),
    maxTokens: 4000,
    prompt: `你要為一件已經上架的數位商品撰寫行銷文案。這次只寫一種文案。

## 商品資訊
${briefText(ctx.brief)}

## 已核准的商品定位
${plan.positioning}

## 目標客群分析
${plan.audience_analysis || '（無）'}

## 商品包含的內容
${bullets(plan.contents)}

## 商品特色
${bullets(plan.differentiators)}

## 實際章節與內容節錄
${chapters}

## 商店資訊
售價：${price}
商品連結：${link}

## 尚未驗證的假設（不可當成事實寫進文案）
${bullets(plan.assumptions)}

## 這次要寫的文案
文案類型：${kind.label}
${kind.instructions}

## 必須遵守
- 只能根據上面的商品資訊、企劃與章節內容寫。不要描述商品裡沒有的功能、贈品、更新或服務。
- 絕對不要捏造：使用者見證或評價、銷售數字或購買人數、媒體報導、得獎、合作單位、專家推薦、「已幫助多少人」。
- 不要承諾具體成效（例如「業績翻倍」「保證成交」），也不要虛構折扣、限時優惠或剩餘名額。
- 涉及保險、金融、醫療、法律時，不得暗示保證收益或取代專業諮詢。
- 價格與連結只能用「商店資訊」裡的值。
- text 欄位放可以直接複製貼上的純文字：不要用 Markdown 符號（例如 **、#、>），條列用「・」或「1.」。
- notes 欄位列出發布前需要管理者確認或補充的地方（例如需要準備的圖片、免費資源、要查證的說法）；沒有就回傳空陣列。`,
    tool: {
      name: 'submit_marketing',
      description: '回傳一種行銷文案',
      schema: {
        type: 'object',
        required: ['text', 'notes'],
        properties: {
          text: { type: 'string', description: '可直接貼上使用的純文字文案' },
          notes: { type: 'array', items: { type: 'string' }, description: '發布前需要人工確認的地方' },
        },
      },
    },
  };
}

/** 檢查 AI 回傳的文案結構。 */
export function validateCopy(data: unknown): { text: string; notes: string[] } {
  const d = data as { text?: unknown; notes?: unknown } | null;
  const text = typeof d?.text === 'string' ? d.text.trim() : '';
  if (!text) throw new Error('AI 回傳的文案是空的');
  const notes = Array.isArray(d?.notes) ? d.notes.map((n) => String(n).trim()).filter(Boolean).slice(0, 20) : [];
  return { text, notes };
}
