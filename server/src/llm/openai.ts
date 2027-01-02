import OpenAI from 'openai';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { AgentOptions, AgentResult } from './agent.js';
import { AgentSession, submitName, toolJsonSchema } from './agent.js';
import type { CompleteOptions, EmbeddingProvider, JSONOptions, LLMProvider } from './provider.js';
import { extractJSON, withRetry } from './provider.js';
import { EMBEDDING_INPUT, OUTPUT_TOKENS, moreOutputTokens, withOutputLimit } from './limits.js';

export const DEFAULT_OPENAI_MODEL = 'gpt-5.1';

function toMessages(opts: CompleteOptions): OpenAI.Chat.ChatCompletionMessageParam[] {
  return [{ role: 'system', content: opts.system }, ...opts.messages.map((m) => ({ role: m.role, content: m.content }))];
}

export class OpenAIProvider implements LLMProvider {
  readonly name = 'openai';
  private client: OpenAI;
  private jsonSchemaSupported = true;
  constructor(
    apiKey: string,
    readonly model: string = DEFAULT_OPENAI_MODEL,
    private fastModel: string = model,
    baseURL?: string,
  ) {
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 2 });
  }

  private pick(fast?: boolean) {
    return fast ? this.fastModel : this.model;
  }

  async complete(opts: CompleteOptions): Promise<string> {
    const model = this.pick(opts.fast);
    const res = await withOutputLimit(model, opts.maxTokens ?? OUTPUT_TOKENS.defaultText, (maxTokens) =>
      withRetry(() => this.client.chat.completions.create({ model, messages: toMessages(opts), max_completion_tokens: maxTokens })),
    );
    return res.choices[0]?.message?.content ?? '';
  }

  async completeJSON<T>(opts: JSONOptions<T>): Promise<T> {
    const schema = zodToJsonSchema(opts.schema, { target: 'openApi3', $refStrategy: 'none' }) as Record<string, unknown>;
    const messages = toMessages(opts);
    if (this.jsonSchemaSupported) {
      try {
        const text = await this.jsonReply(opts, messages, { type: 'json_schema', json_schema: { name: opts.name, schema, strict: false } });
        return opts.schema.parse(extractJSON(text));
      } catch (err: any) {
        // Some OpenAI-compatible servers (e.g. local runtimes) lack json_schema support. Other 400s
        // (a prompt over the context window, say) must not switch it off for every later call.
        if (err?.status !== 400 || !/response_format|json_schema|schema/i.test(String(err?.message))) throw err;
        this.jsonSchemaSupported = false;
      }
    }
    messages[0] = {
      role: 'system',
      content: `${opts.system}\n\nRespond ONLY with a JSON object matching this JSON schema:\n${JSON.stringify(schema)}`,
    };
    return opts.schema.parse(extractJSON(await this.jsonReply(opts, messages, { type: 'json_object' })));
  }

  /**
   * A reply cut off by its limit is cut-off JSON: it is asked again with more room (see limits.ts)
   * before giving up with a clear error.
   */
  private async jsonReply(
    opts: JSONOptions<unknown>,
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    responseFormat: OpenAI.Chat.ChatCompletionCreateParams['response_format'],
  ): Promise<string> {
    const model = this.pick(opts.fast);
    let max = opts.maxTokens ?? OUTPUT_TOKENS.defaultJson;
    for (;;) {
      const res = await withOutputLimit(model, max, (maxTokens) => {
        max = maxTokens;
        return withRetry(() => this.client.chat.completions.create({ model, messages, max_completion_tokens: maxTokens, response_format: responseFormat }));
      });
      const choice = res.choices[0];
      if (choice?.finish_reason !== 'length') return choice?.message?.content ?? '';
      const more = moreOutputTokens(model, max, 4);
      if (more === undefined) throw new Error(`reply cut off at the ${max}-token output limit`);
      max = more;
    }
  }

  async runAgent<T>(opts: AgentOptions<T>): Promise<AgentResult<T>> {
    const session = new AgentSession(opts);
    const maxSteps = opts.maxSteps ?? 14;
    const tools: OpenAI.Chat.ChatCompletionTool[] = opts.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: toolJsonSchema(t.schema, 'openApi3') },
    }));
    const fin = opts.final;
    if (fin) {
      tools.push({
        type: 'function',
        function: {
          name: submitName(fin),
          description: fin.description ?? 'Submit your final, complete answer. Call this exactly once when you are done investigating.',
          parameters: toolJsonSchema(fin.schema, 'openApi3'),
        },
      });
    }
    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = toMessages(opts);
    let lastText = '';
    let nudged = false;
    const model = this.pick(opts.fast);
    let turnMax = opts.maxTokens ?? OUTPUT_TOKENS.defaultAgentTurn;
    for (let step = 0; step < maxSteps + 2; step++) {
      const forceFinal = Boolean(fin) && (step >= maxSteps - 1 || session.budgetExceeded);
      const noTools = !fin && (step >= maxSteps - 1 || session.budgetExceeded);
      const stream = await withOutputLimit(model, turnMax, (maxTokens) => {
        turnMax = maxTokens;
        return withRetry(() =>
          this.client.chat.completions.create({
            model,
            messages,
            tools,
            tool_choice: forceFinal ? { type: 'function', function: { name: submitName(fin!) } } : noTools ? 'none' : 'auto',
            max_completion_tokens: maxTokens,
            stream: true,
          }),
        );
      });
      let turnText = '';
      let cutOff = false;
      const acc: { id: string; name: string; args: string }[] = [];
      for await (const chunk of stream) {
        if (chunk.choices[0]?.finish_reason === 'length') cutOff = true;
        const d = chunk.choices[0]?.delta;
        if (!d) continue;
        if (d.content) {
          turnText += d.content;
          opts.onEvent?.({ type: 'text', text: d.content });
        }
        for (const tc of d.tool_calls ?? []) {
          const a = (acc[tc.index] ??= { id: '', name: '', args: '' });
          if (tc.id) a.id = tc.id;
          if (tc.function?.name) a.name += tc.function.name;
          if (tc.function?.arguments) a.args += tc.function.arguments;
        }
      }
      // A turn cut off by its limit (an incomplete tool call or answer): give the next turn more room.
      if (cutOff) turnMax = moreOutputTokens(model, turnMax, 2) ?? turnMax;
      const calls = acc.filter(Boolean);
      messages.push({
        role: 'assistant',
        content: turnText || null,
        ...(calls.length
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args || '{}' } })) }
          : {}),
      });
      if (!calls.length) {
        lastText = turnText;
        if (fin && !session.final && !nudged) {
          nudged = true;
          messages.push({ role: 'user', content: `Now call ${submitName(fin)} with your final answer.` });
          continue;
        }
        break;
      }
      if (turnText) opts.onEvent?.({ type: 'reset', text: turnText });
      const results = await Promise.all(
        calls.map(async (c) => {
          let input: unknown;
          try {
            input = JSON.parse(c.args || '{}');
          } catch {
            return { id: c.id, content: 'Error: arguments were not valid JSON' };
          }
          const r = await session.execute(c.name, input);
          return { id: c.id, content: r.content };
        }),
      );
      for (const r of results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
      if (session.final !== undefined) break;
    }
    return { text: lastText, final: session.final, steps: messages.length, toolCalls: session.calls };
  }
}

export class OpenAIEmbeddings implements EmbeddingProvider {
  readonly name = 'openai';
  readonly dimensions = null;
  private client: OpenAI;
  constructor(
    apiKey: string,
    readonly model: string,
    baseURL?: string,
  ) {
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 2 });
  }
  async embed(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += EMBEDDING_INPUT.batchSize)
      out.push(...(await this.embedBatch(texts.slice(i, i + EMBEDDING_INPUT.batchSize), EMBEDDING_INPUT.maxChars)));
    return out;
  }

  /**
   * Texts are cut to `maxChars`, which is within the model's 8192-token input limit for ordinary
   * code and prose. Dense text (minified code, data, base64, some scripts) has more tokens per
   * character; when the API says an input is too long, the batch is sent again with a third of the
   * characters, and a batch over the per-request token total is split in two.
   */
  private async embedBatch(batch: string[], maxChars: number): Promise<Float32Array[]> {
    try {
      const res = await withRetry(() => this.client.embeddings.create({ model: this.model, input: batch.map((t) => t.slice(0, maxChars)) }));
      return [...res.data].sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
    } catch (err: any) {
      const msg = String(err?.message);
      if (err?.status !== 400 || !/maximum|too (long|many)|token/i.test(msg)) throw err;
      if (!/input\[\d+\]/.test(msg) && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        return [...(await this.embedBatch(batch.slice(0, half), maxChars)), ...(await this.embedBatch(batch.slice(half), maxChars))];
      }
      if (maxChars <= EMBEDDING_INPUT.minChars) throw err;
      return this.embedBatch(batch, Math.floor(maxChars / 3));
    }
  }
}
