import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { toJsonSchema } from '../src/llm/schema.js';
import { markdownField } from '@cq/shared';

// A schema library that does not know the installed zod version returns an empty schema, and the
// model then answers in any shape it likes.
describe('toJsonSchema', () => {
  const schema = z.object({
    items: z.array(z.object({ i: z.number().int(), kind: z.enum(['a', 'b']).catch('a') })),
    note: markdownField('A note'),
    tags: z.array(z.string()).default([]),
    line: z.number().int().min(1).nullable().optional(),
  });

  it.each(['draft-7', 'openapi-3.0'] as const)('describes every field to the model (%s)', (target) => {
    const json = toJsonSchema(schema, target) as any;
    expect(json).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        items: { type: 'array', items: { type: 'object', properties: { i: { type: 'integer' }, kind: { type: 'string', enum: ['a', 'b'] } } } },
        note: { type: 'string', description: 'A note' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    });
    expect(json.required).toEqual(['items', 'note']);
    expect(json.$schema).toBeUndefined();
    expect(json.properties.items.items.properties.i).toEqual({ type: 'integer' });
  });

  it('marks nullable fields the way each target does', () => {
    expect((toJsonSchema(schema) as any).properties.line).toEqual({ anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] });
    expect((toJsonSchema(schema, 'openapi-3.0') as any).properties.line).toEqual({ type: 'integer', nullable: true, minimum: 1 });
  });
});
