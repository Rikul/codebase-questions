import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { config } from '../src/config.js';
import { AnthropicProvider } from '../src/llm/anthropic.js';
import { reportedMaximum, resetModelMaximums } from '../src/llm/limits.js';
import { OpenAIEmbeddings, OpenAIProvider } from '../src/llm/openai.js';
import { startFakeApi } from './fakeApi.js';

const Schema = z.object({ files: z.array(z.object({ path: z.string(), summary: z.string() })) });
const answer = { files: [{ path: 'a.ts', summary: 'Does a.' }] };
const opts = (maxTokens: number) => ({ name: 'file_summaries', system: 's', messages: [{ role: 'user' as const, content: 'x' }], schema: Schema, maxTokens });

describe('output and input limits', () => {
  let fake: Awaited<ReturnType<typeof startFakeApi>>;
  const cap = config.llm.maxOutputTokens;
  const openai = () => new OpenAIProvider('k', 'gpt-test', 'gpt-test', `${fake.base}/v1`);
  const anthropic = () => new AnthropicProvider('k', 'claude-test', 'claude-test', fake.base);
  const sent = (key: string) => fake.requests.map((r) => r.body[key]);

  beforeAll(async () => {
    fake = await startFakeApi();
  });
  afterAll(() => {
    config.llm.maxOutputTokens = cap;
    fake?.close();
  });
  beforeEach(() => {
    fake.requests.length = 0;
    fake.openai.length = 0;
    fake.anthropic.length = 0;
    fake.limits.embedMaxChars = Infinity;
    fake.limits.maxOutputTokens = Infinity;
    config.llm.maxOutputTokens = 64_000;
    resetModelMaximums();
  });

  it('OpenAI: asks again with more room when a structured reply is cut off', async () => {
    fake.openai.push([{ text: '{"files":[{"path":"a.ts","summ' }, { cutOff: true }], [{ text: JSON.stringify(answer) }]);
    expect(await openai().completeJSON(opts(1000))).toEqual(answer);
    expect(sent('max_completion_tokens')).toEqual([1000, 4000]);
    expect(fake.requests[1].body.response_format.type).toBe('json_schema');
  });

  it('OpenAI: gives a clear error when the reply is still cut off at LLM_MAX_OUTPUT_TOKENS', async () => {
    config.llm.maxOutputTokens = 8000;
    fake.openai.push(...Array.from({ length: 4 }, () => [{ text: '{"files":[' }, { cutOff: true as const }]));
    await expect(openai().completeJSON(opts(1000))).rejects.toThrow('cut off at the 8000-token output limit');
    expect(sent('max_completion_tokens')).toEqual([1000, 4000, 8000]);
  });

  it('Anthropic: streams structured calls, so limits over ~21k tokens are allowed, and asks again when cut off', async () => {
    fake.anthropic.push([{ tool: 'file_summaries', input: { files: [] } }, { cutOff: true }], [{ tool: 'file_summaries', input: answer }]);
    expect(await anthropic().completeJSON(opts(16_384))).toEqual(answer);
    expect(sent('max_tokens')).toEqual([16_384, 64_000]);
    expect(fake.requests.every((r) => r.body.stream)).toBe(true);
  });

  it.each([
    ['OpenAI', 'max_completion_tokens', () => openai()],
    ['Anthropic', 'max_tokens', () => anthropic()],
  ] as const)('%s: learns a lower model maximum from the API error and keeps using it', async (_name, key, make) => {
    fake.limits.maxOutputTokens = 16_000;
    const reply = _name === 'OpenAI' ? [{ text: JSON.stringify(answer) }] : [{ tool: 'file_summaries', input: answer }];
    (_name === 'OpenAI' ? fake.openai : fake.anthropic).push(reply, reply);
    const llm = make();
    expect(await llm.completeJSON(opts(32_768))).toEqual(answer);
    expect(await llm.completeJSON(opts(32_768))).toEqual(answer);
    expect(sent(key)).toEqual([32_768, 16_000, 16_000]);
  });

  it('agent runs give the turn after a cut-off one more room', async () => {
    fake.openai.push([{ text: 'Long answer that' }, { cutOff: true }], [{ tool: 'submit_result', input: { ok: true } }]);
    const res = await openai().runAgent({
      system: 's',
      messages: [{ role: 'user', content: 'q' }],
      tools: [],
      maxTokens: 1000,
      final: { name: 'result', schema: z.object({ ok: z.boolean() }) },
    });
    expect(res.final).toEqual({ ok: true });
    expect(sent('max_completion_tokens')).toEqual([1000, 2000]);
  });

  it('reads the maximum from both vendors’ errors', () => {
    const err = (message: string) => Object.assign(new Error(message), { status: 400 });
    expect(
      reportedMaximum(err('400 max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for claude-opus-4-1-20250805'), 64_000),
    ).toBe(32_000);
    expect(
      reportedMaximum(err('400 max_tokens is too large: 64000. This model supports at most 16384 completion tokens, whereas you provided 64000.'), 64_000),
    ).toBe(16_384);
    expect(reportedMaximum(err('400 prompt is too long: 250000 tokens > 200000 maximum'), 64_000)).toBeUndefined();
    expect(reportedMaximum(Object.assign(new Error('max_tokens: 64000 > 32000'), { status: 500 }), 64_000)).toBeUndefined();
  });

  it('embeddings: shortens texts the API says are too long, keeping the order', async () => {
    fake.limits.embedMaxChars = 10_000;
    const texts = ['short', 'x'.repeat(30_000), 'also short'];
    const vecs = await new OpenAIEmbeddings('k', 'emb', `${fake.base}/v1`).embed(texts);
    expect(vecs.map((v) => v[0])).toEqual([5, 8000, 10]);
    expect(fake.requests).toHaveLength(2);
  });
});
