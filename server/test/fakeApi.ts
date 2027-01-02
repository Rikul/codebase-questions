import express from 'express';
import type { AddressInfo } from 'node:net';

/** `{ cutOff: true }` ends the reply as if it hit the output token limit. */
export type Block = { text: string } | { tool: string; input: unknown } | { cutOff: true };

/**
 * A stand-in for the Anthropic and OpenAI APIs. Each request pops the next scripted
 * response (a list of text / tool-call blocks), and every request body is recorded.
 * Embeddings reject any input longer than `embedMaxChars` (as the real API does past its token
 * limit) and return [length, 1] for each text.
 */
export async function startFakeApi() {
  const anthropic: Block[][] = [];
  const openai: Block[][] = [];
  const requests: { vendor: string; body: any }[] = [];
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  let n = 0;
  /** `maxOutputTokens`: requests asking for more are refused with the vendor's error, as for a model with a lower maximum. */
  const limits = { embedMaxChars: Infinity, maxOutputTokens: Infinity };
  const cutOff = (blocks: Block[]) => blocks.some((b) => 'cutOff' in b);

  app.post('/v1/messages', (req, res) => {
    requests.push({ vendor: 'anthropic', body: req.body });
    if (req.body.max_tokens > limits.maxOutputTokens)
      return void res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: `max_tokens: ${req.body.max_tokens} > ${limits.maxOutputTokens}, which is the maximum allowed number of output tokens for claude-test-4-1-20250805`,
        },
      });
    const all = anthropic.shift() ?? [{ text: 'done' }];
    const blocks = all.filter((b): b is Exclude<Block, { cutOff: true }> => !('cutOff' in b));
    const hasTool = blocks.some((b) => 'tool' in b);
    if (!req.body.stream) {
      const content = blocks.map((b) => ('tool' in b ? { type: 'tool_use', id: `tu${++n}`, name: b.tool, input: b.input } : { type: 'text', text: b.text }));
      return void res.json({
        id: 'm',
        type: 'message',
        role: 'assistant',
        model: req.body.model,
        content,
        stop_reason: cutOff(all) ? 'max_tokens' : hasTool ? 'tool_use' : 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    }
    res.setHeader('content-type', 'text/event-stream');
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', {
      message: {
        id: 'm',
        type: 'message',
        role: 'assistant',
        model: req.body.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    });
    blocks.forEach((b, index) => {
      if ('tool' in b) {
        send('content_block_start', { index, content_block: { type: 'tool_use', id: `tu${++n}`, name: b.tool, input: {} } });
        send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
      } else {
        send('content_block_start', { index, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index, delta: { type: 'text_delta', text: b.text } });
      }
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason: cutOff(all) ? 'max_tokens' : hasTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    send('message_stop', {});
    res.end();
  });

  app.post('/v1/chat/completions', (req, res) => {
    requests.push({ vendor: 'openai', body: req.body });
    if (req.body.max_completion_tokens > limits.maxOutputTokens)
      return void res.status(400).json({
        error: {
          message: `max_tokens is too large: ${req.body.max_completion_tokens}. This model supports at most ${limits.maxOutputTokens} completion tokens, whereas you provided ${req.body.max_completion_tokens}.`,
          type: 'invalid_request_error',
          param: 'max_tokens',
          code: null,
        },
      });
    const all = openai.shift() ?? [{ text: 'done' }];
    const blocks = all.filter((b): b is Exclude<Block, { cutOff: true }> => !('cutOff' in b));
    if (!req.body.stream) {
      const content = blocks.map((b) => ('text' in b ? b.text : '')).join('');
      return void res.json({
        id: 'c',
        object: 'chat.completion',
        created: 0,
        model: req.body.model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: cutOff(all) ? 'length' : 'stop' }],
      });
    }
    res.setHeader('content-type', 'text/event-stream');
    const chunk = (delta: object, finish: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: req.body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    let ti = 0;
    for (const b of blocks) {
      if ('tool' in b) {
        const args = JSON.stringify(b.input);
        chunk({ tool_calls: [{ index: ti, id: `call${++n}`, type: 'function', function: { name: b.tool, arguments: '' } }] });
        chunk({ tool_calls: [{ index: ti, function: { arguments: args.slice(0, 5) } }] });
        chunk({ tool_calls: [{ index: ti, function: { arguments: args.slice(5) } }] });
        ti++;
      } else chunk({ content: b.text });
    }
    chunk({}, cutOff(all) ? 'length' : ti ? 'tool_calls' : 'stop');
    res.write('data: [DONE]\n\n');
    res.end();
  });

  app.post('/v1/embeddings', (req, res) => {
    requests.push({ vendor: 'openai-embeddings', body: req.body });
    const input: string[] = req.body.input;
    const long = input.findIndex((t) => t.length > limits.embedMaxChars);
    if (long >= 0)
      return void res.status(400).json({
        error: { message: `Invalid 'input[${long}]': maximum input length is 8192 tokens.`, type: 'invalid_request_error', param: null, code: null },
      });
    res.json({ object: 'list', model: req.body.model, data: input.map((t, index) => ({ object: 'embedding', index, embedding: [t.length, 1] })) });
  });

  const server = await new Promise<ReturnType<typeof app.listen>>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, anthropic, openai, requests, limits, close: () => server.close() };
}
