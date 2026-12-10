import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnthropicClient, strictSchema } from '../src/ai.js';
import { JobError } from '../src/jobs.js';
import { planRequest, sectionRequest } from '../src/prompts.js';

const brief = {
  title: '客戶追蹤工具包', audience: '業務員', product_type: '', pain_points: '', problem: '',
  language: 'zh-TW', target_price_twd: 890, reference_notes: '', special_requests: '',
};

/** 模擬 Claude API：記錄送出的請求，回傳指定內容 */
function fakeApi(reply: { status?: number; body: unknown }) {
  const sent: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json', 'request-id': 'req_test' },
    });
  }) as unknown as typeof fetch;
  return { sent, fetchImpl };
}

const message = (text: string, stop_reason = 'end_turn') => ({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason, stop_sequence: null,
  content: [{ type: 'text', text }], usage: { input_tokens: 1200, output_tokens: 800 },
});

describe('Claude API 結構化輸出', () => {
  it('用 output_config.format 送出 JSON schema，不使用 tools／tool_choice', async () => {
    const plan = { positioning: '定位', chapters: [{ heading: '第一章', brief: '說明' }] };
    const api = fakeApi({ body: message(JSON.stringify(plan)) });
    const client = new AnthropicClient('sk-ant-test', 'claude-sonnet-5-5', api.fetchImpl);

    const res = await client.generate<typeof plan>(planRequest(brief));
    assert.deepEqual(res.data, plan);
    assert.equal(res.inputTokens, 1200);
    assert.equal(res.outputTokens, 800);

    const body = api.sent[0]!;
    assert.equal(body.tool_choice, undefined);
    assert.equal(body.tools, undefined);
    const format = (body.output_config as { format: { type: string; schema: Record<string, unknown> } }).format;
    assert.equal(format.type, 'json_schema');
    assert.equal(format.schema.additionalProperties, false);
    assert.ok(!JSON.stringify(format.schema).includes('minItems'));
  });

  it('章節請求也能解析 markdown', async () => {
    const api = fakeApi({ body: message(JSON.stringify({ markdown: '### 小標\n\n內文' })) });
    const client = new AnthropicClient('sk-ant-test', 'claude-sonnet-5-5', api.fetchImpl);
    const plan = { positioning: 'p', audience_analysis: '', contents: [], chapters: [{ heading: 'A', brief: 'b' }],
      price_range: { min_twd: 0, max_twd: 0, rationale: '' }, differentiators: [], tasks: [], assumptions: [] };
    const res = await client.generate<{ markdown: string }>(sectionRequest(brief, plan, { position: 1, heading: 'A', brief: 'b' }));
    assert.equal(res.data.markdown, '### 小標\n\n內文');
  });

  it('被截斷、拒絕、非 JSON 都轉成清楚的中文錯誤', async () => {
    const cases: Array<[unknown, RegExp, boolean]> = [
      [message('{"positioning":', 'max_tokens'), /token 上限/, false],
      [message('', 'refusal'), /拒絕產生/, false],
      [message('這不是 JSON'), /不是有效的 JSON/, true],
    ];
    for (const [body, pattern, retryable] of cases) {
      const client = new AnthropicClient('sk-ant-test', 'claude-sonnet-5-5', fakeApi({ body }).fetchImpl);
      await assert.rejects(client.generate(planRequest(brief)), (err: unknown) => {
        assert.ok(err instanceof JobError);
        assert.match(err.message, pattern);
        assert.equal(err.retryable, retryable);
        return true;
      });
    }
  });

  it('API 400 錯誤不重試，訊息保留原因', async () => {
    const api = fakeApi({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'bad schema' } } });
    const client = new AnthropicClient('sk-ant-test', 'claude-sonnet-5-5', api.fetchImpl);
    await assert.rejects(client.generate(planRequest(brief)), (err: unknown) => {
      assert.ok(err instanceof JobError);
      assert.equal(err.retryable, false);
      assert.match(err.message, /bad schema/);
      return true;
    });
  });

  it('strictSchema 為每個物件加上 additionalProperties，移除不支援的限制', () => {
    const out = strictSchema({
      type: 'object',
      properties: { list: { type: 'array', minItems: 1, items: { type: 'object', properties: { a: { type: 'integer', minimum: 0 } } } } },
    }) as Record<string, any>;
    assert.equal(out.additionalProperties, false);
    assert.equal(out.properties.list.minItems, undefined);
    assert.equal(out.properties.list.items.additionalProperties, false);
    assert.equal(out.properties.list.items.properties.a.minimum, undefined);
  });
});
