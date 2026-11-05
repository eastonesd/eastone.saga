import Anthropic from '@anthropic-ai/sdk';
import { JobError } from './jobs.js';

export interface StructuredRequest {
  system: string;
  prompt: string;
  /** 強制模型以這個工具的 JSON schema 回覆，確保輸出結構固定 */
  tool: { name: string; description: string; schema: Record<string, unknown> };
  maxTokens: number;
}

export interface StructuredResult<T> {
  data: T;
  model: string;
  mock: boolean;
  inputTokens: number;
  outputTokens: number;
}

export interface AiClient {
  readonly model: string;
  readonly mock: boolean;
  generate<T>(req: StructuredRequest): Promise<StructuredResult<T>>;
}

/** 美元／百萬 token 的牌價（2026-11 官方定價頁）。未列出的模型無法估算成本。 */
const PRICES: Record<string, { input: number; output: number; longInput?: number; longOutput?: number; longFrom?: number }> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, longInput: 0.5, longOutput: 2.5, longFrom: 100_000 },
  'claude-sonnet-5-5': { input: 2, output: 10 },
  'claude-opus-5-5': { input: 4, output: 20 },
};

/** 依牌價估算單次呼叫成本（美元）。模擬模式為 0；未知模型回傳 null。 */
export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number, mock = false): number | null {
  if (mock) return 0;
  const p = PRICES[model];
  if (!p) return null;
  const long = p.longFrom !== undefined && inputTokens > p.longFrom;
  const inRate = long ? (p.longInput ?? p.input) : p.input;
  const outRate = long ? (p.longOutput ?? p.output) : p.output;
  return (inputTokens * inRate + outputTokens * outRate) / 1_000_000;
}

/** 把 SDK 的錯誤轉成中文訊息，並判斷是否值得重試。 */
export function classifyAiError(err: unknown): JobError {
  if (err instanceof JobError) return err;
  if (err instanceof Anthropic.APIConnectionError) {
    return new JobError('無法連線到 Claude API（網路中斷或逾時），稍後會自動重試', true);
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status ?? 0;
    if (status === 401) return new JobError('Claude API 金鑰無效，請檢查 .env 的 ANTHROPIC_API_KEY', false);
    if (status === 403) return new JobError('Claude API 拒絕存取（帳號權限或額度不足）', false);
    if (status === 404) return new JobError('找不到指定的模型，請檢查 .env 的 AI_MODEL', false);
    if (status === 400) {
      const credit = /credit|balance|billing/i.test(err.message);
      return new JobError(credit ? 'Claude API 儲值額度不足，請到 Console 加值' : `Claude API 拒絕請求：${err.message}`, false);
    }
    if (status === 429) return new JobError('Claude API 呼叫太頻繁（429），稍後會自動重試', true);
    if (status >= 500) return new JobError(`Claude API 暫時無法服務（${status}），稍後會自動重試`, true);
    return new JobError(`Claude API 錯誤（${status}）：${err.message}`, false);
  }
  return new JobError((err as Error)?.message ?? String(err), true);
}

export class AnthropicClient implements AiClient {
  readonly mock = false;
  private readonly client: Anthropic;

  constructor(
    apiKey: string,
    readonly model: string,
  ) {
    // SDK 內建的重試關掉，交給任務佇列統一處理重試與記錄
    this.client = new Anthropic({ apiKey, maxRetries: 0, timeout: 10 * 60 * 1000 });
  }

  async generate<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    let res: Anthropic.Message;
    try {
      res = await this.client.messages.create({
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content: req.prompt }],
        tools: [{ name: req.tool.name, description: req.tool.description, input_schema: req.tool.schema as Anthropic.Tool.InputSchema }],
        tool_choice: { type: 'tool', name: req.tool.name },
      });
    } catch (err) {
      throw classifyAiError(err);
    }

    const block = res.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') {
      throw new JobError('Claude 沒有回傳預期的結構化內容', true);
    }
    if (res.stop_reason === 'max_tokens') {
      throw new JobError(`回覆超過 ${req.maxTokens} token 上限被截斷，請縮小章節範圍後重試`, false);
    }
    return {
      data: block.input as T,
      model: res.model,
      mock: false,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
    };
  }
}

/**
 * 模擬模式：不呼叫 API、不花錢，用來測試流程。
 * 產出內容一律標註「模擬」，介面與紀錄也會標示，不會被誤認為真實 AI 結果。
 */
export class MockAiClient implements AiClient {
  readonly mock = true;
  readonly model = 'mock';
  calls = 0;
  /** 測試用：讓接下來的 N 次呼叫失敗 */
  failNext: Array<JobError> = [];

  async generate<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    this.calls++;
    const fail = this.failNext.shift();
    if (fail) throw fail;
    const data = req.tool.name === 'submit_plan' ? mockPlan(req.prompt) : mockSection(req.prompt);
    return { data: data as T, model: 'mock', mock: true, inputTokens: 0, outputTokens: 0 };
  }
}

const MOCK = '【模擬內容，非 AI 生成】';

function mockPlan(prompt: string) {
  const title = /商品名稱：(.+)/.exec(prompt)?.[1]?.trim() ?? '測試商品';
  return {
    positioning: `${MOCK}「${title}」的定位說明會出現在這裡。`,
    audience_analysis: `${MOCK}目標客群分析會出現在這裡。`,
    contents: ['操作說明書（PDF）', '範本檔案'],
    chapters: [
      { heading: '這份工具包能幫你做什麼', brief: '說明使用情境與預期效果' },
      { heading: '開始使用', brief: '安裝與第一次設定' },
      { heading: '常見問題', brief: '使用時最常遇到的問題' },
    ],
    price_range: { min_twd: 490, max_twd: 990, rationale: `${MOCK}定價理由會出現在這裡。` },
    differentiators: [`${MOCK}差異化特色一`],
    tasks: ['撰寫各章節內容', '製作封面', '人工校對'],
    assumptions: [`${MOCK}待驗證的假設會出現在這裡`],
  };
}

function mockSection(prompt: string) {
  const heading = /本章標題：(.+)/.exec(prompt)?.[1]?.trim() ?? '章節';
  return {
    markdown: `${MOCK}\n\n這是「${heading}」的模擬內文，用來測試排版與流程。\n\n- 重點一\n- 重點二\n\n| 欄位 | 說明 |\n| --- | --- |\n| 客戶姓名 | 範例資料 |`,
  };
}
