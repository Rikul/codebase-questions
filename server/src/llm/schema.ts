import { z } from 'zod';

/**
 * The JSON Schema sent to a model for a zod schema. It describes what the model may write (zod's
 * "input" side), so fields with a default are optional.
 */
export function toJsonSchema(schema: z.ZodType, target: 'draft-7' | 'openapi-3.0' = 'draft-7'): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target,
    io: 'input',
    override: ({ jsonSchema: s }) => {
      // Zod leaves this out on the input side, where unknown keys are accepted and dropped.
      if (s.type === 'object' && s.properties) s.additionalProperties ??= false;
      // Zod bounds every integer by the safe integer range, which only adds noise to a prompt.
      if (s.minimum === Number.MIN_SAFE_INTEGER) delete s.minimum;
      if (s.maximum === Number.MAX_SAFE_INTEGER) delete s.maximum;
    },
  }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
