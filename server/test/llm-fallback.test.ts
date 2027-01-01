import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { jsonWithFallback, modelErrorMessage } from '../src/llm/index.js';
import { MockProvider } from '../src/llm/mock.js';

describe('model error messages', () => {
  it('read the same for the same problem, whatever the request', () => {
    const anthropic = (id: string) =>
      new Error(`401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"${id}"}`);
    expect(modelErrorMessage(anthropic('req_011A'))).toBe('401 invalid x-api-key');
    expect(modelErrorMessage(anthropic('req_022B'))).toBe('401 invalid x-api-key');
    expect(modelErrorMessage(new Error('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'))).toBe('Overloaded');
    expect(modelErrorMessage(new Error('500 Server error, include the request ID req_abc123 in your message.'))).toBe(
      '500 Server error, include the request ID req_… in your message.',
    );
  });

  it('are left alone when they are not an API error body', () => {
    for (const m of ['401 Incorrect API key provided', '{not json}', '400 {"detail":"x"}', 'Connection error.'])
      expect(modelErrorMessage(new Error(m))).toBe(m);
  });
});

describe('structured response fallback warnings', () => {
  it('reports the rejected field on one line and keeps the static fallback', async () => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const schema = z.object({ insights: z.array(z.object({ severity: z.enum(['high', 'low']) })) });
    const provider = new MockProvider();
    provider.completeJSON = async () => schema.parse({ insights: [{ severity: null }] }) as never;
    const warnings: string[] = [];
    const result = await jsonWithFallback(
      provider,
      {
        name: 'insights_security',
        system: '',
        messages: [],
        schema,
        heuristic: () => ({ insights: [{ severity: 'low' as const }] }),
      },
      (warning) => warnings.push(warning),
    );
    expect(result).toEqual({ insights: [{ severity: 'low' }] });
    expect(warnings[0]).toContain('insights_security: model call failed (response validation failed: insights.0.severity:');
    expect(warnings[0]).toContain('using static analysis instead');
    expect(warnings[0]).not.toContain('\n');
    const entry = JSON.parse(logged.mock.calls[0][0] as string);
    expect(entry).toMatchObject({
      event: 'llm.request.failed',
      operation: 'insights_security',
      fallback: true,
      errorType: 'ResponseValidationError',
      issues: [{ path: 'insights.0.severity', code: 'invalid_type', expected: "'high' | 'low'", receivedType: 'null' }],
    });
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    logged.mockRestore();
  });
});
