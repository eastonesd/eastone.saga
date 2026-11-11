import type { StructuredRequest } from './ai.js';

/** 提示詞一改就要升版本號，ai_calls 會記錄每次用的是哪一版。 */
export const PLAN_PROMPT_VERSION = 'plan-v1';
export const SECTION_PROMPT_VERSION = 'section-v1';

export interface ProductBrief {
  title: string;
  audience: string;
  product_type: string;
  pain_points: string;
  problem: string;
  language: string;
  target_price_twd: number | null;
  reference_notes: string;
  special_requests: string;
}

export interface Plan {
  positioning: string;
  audience_analysis: string;
  contents: string[];
  chapters: Array<{ heading: string; brief: string }>;
  price_range: { min_twd: number; max_twd: number; rationale: string };
  differentiators: string[];
  tasks: string[];
  assumptions: string[];
}

const SYSTEM = `你是協助台灣創作者製作數位商品（電子書、工具包、模板）的資深內容企劃與編輯。
寫作規則：
- 使用台灣繁體中文與台灣慣用語（例如「資訊」「軟體」「影片」），不要用中國大陸用語。
- 內容要具體、可直接使用，避免空泛的勵志語句與過度行銷口吻。
- 不要捏造統計數字、研究、法規條文、人名或案例。需要事實佐證但無法確定時，寫出【待查證】並說明要查什麼。
- 涉及保險、金融、醫療、法律時，只提供一般性資訊並提醒讀者諮詢專業人士。
- 不要使用任何真實客戶的個人資料；範例一律使用明顯虛構的資料（例如「王小明」「範例公司」）。`;

/** 加上今天日期（台灣時間），避免範例寫成過去的年份。 */
export function systemPrompt(now = new Date()): string {
  const d = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'long', day: 'numeric' }).format(now);
  return `${SYSTEM}\n- 今天是 ${d}（台灣時間）。範例中的日期請使用今年或近期日期。`;
}

const field = (label: string, value: string | number | null | undefined) =>
  value !== null && value !== undefined && String(value).trim() ? `${label}：${String(value).trim()}` : `${label}：（未提供）`;

export function briefText(b: ProductBrief): string {
  return [
    field('商品名稱', b.title),
    field('目標客群', b.audience),
    field('商品類型', b.product_type),
    field('使用者痛點', b.pain_points),
    field('預計解決的問題', b.problem),
    field('語言', b.language),
    field('預期售價（新台幣）', b.target_price_twd),
    field('參考資料或素材', b.reference_notes),
    field('特殊要求', b.special_requests),
  ].join('\n');
}

const stringArray = { type: 'array', items: { type: 'string' } };

export function planRequest(b: ProductBrief): StructuredRequest {
  return {
    system: systemPrompt(),
    maxTokens: 6000,
    prompt: `請為以下數位商品撰寫商品企劃，並以指定的 JSON 格式回傳。

${briefText(b)}

要求：
- chapters 是正式商品內容的章節大綱，3–10 章，每章附一句說明本章要寫什麼。
- price_range 以新台幣整數表示，rationale 說明定價理由；若參考了市場行情但無法確認，請標註【待查證】。
- assumptions 列出企劃中尚未驗證、需要管理者確認的事實或假設。`,
    tool: {
      name: 'submit_plan',
      description: '回傳完整的商品企劃',
      schema: {
        type: 'object',
        required: ['positioning', 'audience_analysis', 'contents', 'chapters', 'price_range', 'differentiators', 'tasks', 'assumptions'],
        properties: {
          positioning: { type: 'string', description: '商品定位，2–4 句' },
          audience_analysis: { type: 'string', description: '目標客群分析' },
          contents: { ...stringArray, description: '商品包含的內容項目與格式' },
          chapters: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              required: ['heading', 'brief'],
              properties: { heading: { type: 'string' }, brief: { type: 'string' } },
            },
          },
          price_range: {
            type: 'object',
            required: ['min_twd', 'max_twd', 'rationale'],
            properties: { min_twd: { type: 'integer' }, max_twd: { type: 'integer' }, rationale: { type: 'string' } },
          },
          differentiators: { ...stringArray, description: '商品特色與差異化' },
          tasks: { ...stringArray, description: '製作工作清單' },
          assumptions: { ...stringArray, description: '待驗證的事實或假設' },
        },
      },
    },
  };
}

export function sectionRequest(
  b: ProductBrief,
  plan: Plan,
  chapter: { position: number; heading: string; brief: string },
): StructuredRequest {
  const outline = plan.chapters.map((c, i) => `${i + 1}. ${c.heading}：${c.brief}`).join('\n');
  return {
    system: systemPrompt(),
    maxTokens: 8000,
    prompt: `你正在撰寫數位商品的正式內容，一次只寫一章。

## 商品資訊
${briefText(b)}

## 已核准的商品定位
${plan.positioning}

## 全書章節大綱
${outline}

## 這次要寫的章節
本章標題：${chapter.heading}
本章說明：${chapter.brief}
（第 ${chapter.position} 章，共 ${plan.chapters.length} 章）

要求：
- 用 Markdown 撰寫本章內文，放在 JSON 的 markdown 欄位回傳。
- 不要重複寫本章標題（系統會自動加上），從內文開始；章內小標題用 ###。
- 可以使用條列、表格、可直接複製的範本（用 > 引用區塊呈現）。
- 只寫本章範圍，不要預先寫其他章節的內容。
- 篇幅以讀者實際用得到為準，通常 800–2500 字。`,
    tool: {
      name: 'submit_section',
      description: '回傳本章的 Markdown 內文',
      schema: {
        type: 'object',
        required: ['markdown'],
        properties: { markdown: { type: 'string', description: '本章 Markdown 內文，不含章標題' } },
      },
    },
  };
}

/** 檢查 AI 回傳的企劃結構，避免把殘缺資料存進資料庫。 */
export function validatePlan(data: unknown): Plan {
  const p = data as Partial<Plan>;
  const problems: string[] = [];
  if (typeof p?.positioning !== 'string' || !p.positioning.trim()) problems.push('缺少商品定位');
  if (!Array.isArray(p?.chapters) || p.chapters.length === 0) problems.push('缺少章節大綱');
  else if (p.chapters.some((c) => typeof c?.heading !== 'string' || !c.heading.trim())) problems.push('章節缺少標題');
  if (problems.length > 0) throw new Error(`AI 回傳的企劃不完整：${problems.join('、')}`);
  return {
    positioning: p.positioning!.trim(),
    audience_analysis: String(p.audience_analysis ?? ''),
    contents: (p.contents ?? []).map(String),
    chapters: p.chapters!.map((c) => ({ heading: c.heading.trim(), brief: String(c.brief ?? '').trim() })),
    price_range: {
      min_twd: Math.max(0, Math.round(Number(p.price_range?.min_twd ?? 0))),
      max_twd: Math.max(0, Math.round(Number(p.price_range?.max_twd ?? 0))),
      rationale: String(p.price_range?.rationale ?? ''),
    },
    differentiators: (p.differentiators ?? []).map(String),
    tasks: (p.tasks ?? []).map(String),
    assumptions: (p.assumptions ?? []).map(String),
  };
}
