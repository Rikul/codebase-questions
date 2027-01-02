import { config } from '../config.js';

/**
 * Output token limits for every model call, in one place.
 *
 * A limit is a ceiling, not a cost: only the tokens the model writes are billed, and it stops when
 * it is done. So limits are generous. Too low a limit cuts replies off (a broken JSON answer, an
 * Ask answer ending mid-sentence), and reasoning models spend part of it thinking before they
 * write anything.
 *
 * Every limit is capped by `LLM_MAX_OUTPUT_TOKENS` (config.llm.maxOutputTokens) and by the model's
 * own maximum once the API has reported it (see withOutputLimit). A structured reply that still
 * hits its limit is asked again with 4x the room, and an agent turn that hits it gives the next turn
 * twice the room, up to the same caps.
 */
export const OUTPUT_TOKENS = {
  /** Ask: which category a question is (a one-word reply). */
  askCategory: 2_048,
  /** Ask: each turn of the answering agent, including the streamed answer. */
  askAnswer: 16_384,
  /** Per-file summaries: one batch of up to 8 files, 2-4 sentences each. */
  fileSummaries: 8_192,
  /** Commit types: one batch of 80 commits. */
  commitTypes: 8_192,
  /** One insights category (several markdown sections and suggested questions). */
  insights: 32_768,
  /** Explaining a file or symbol: each agent turn, including the submitted explanation. */
  explain: 16_384,
  /** Review of one file: each agent turn, including the submitted findings. */
  fileReview: 16_384,
  /** Full codebase review: each agent turn, including the submitted findings. */
  fullReview: 32_768,

  /** Defaults for calls that do not give a limit. */
  defaultText: 8_192,
  defaultJson: 16_384,
  defaultAgentTurn: 16_384,
} as const;

/** Embedding input: characters of each text sent at first, and texts per request. See OpenAIEmbeddings. */
export const EMBEDDING_INPUT = {
  maxChars: 24_000,
  /** Below this, a text the API still calls too long is an error rather than shortened again. */
  minChars: 1_000,
  batchSize: 96,
} as const;

/** Output-token maximums the API reported for models whose own limit is below LLM_MAX_OUTPUT_TOKENS. */
const modelMaximums = new Map<string, number>();

/** `wanted`, capped by LLM_MAX_OUTPUT_TOKENS and the model's known maximum. */
export function outputTokens(model: string, wanted: number): number {
  return Math.max(1, Math.min(wanted, config.llm.maxOutputTokens, modelMaximums.get(model) ?? Infinity));
}

/**
 * More room for a reply that hit `current`: `factor` times as much, within the caps. Undefined
 * when the caps leave no more room.
 */
export function moreOutputTokens(model: string, current: number, factor: number): number | undefined {
  const next = outputTokens(model, current * factor);
  return next > current ? next : undefined;
}

/**
 * Runs a request with `wanted` output tokens (capped). When the API answers that this is over the
 * model's own maximum (older or smaller models allow less than LLM_MAX_OUTPUT_TOKENS), the maximum
 * it reports is remembered for the model and the request is sent again with it.
 */
export async function withOutputLimit<R>(model: string, wanted: number, run: (maxTokens: number) => Promise<R>): Promise<R> {
  const first = outputTokens(model, wanted);
  try {
    return await run(first);
  } catch (err) {
    const maximum = reportedMaximum(err, first);
    if (maximum === undefined) throw err;
    modelMaximums.set(model, maximum);
    return run(maximum);
  }
}

/**
 * The model's output maximum from an API error about the requested limit, e.g. Anthropic's
 * "max_tokens: 64000 > 32000, which is the maximum allowed number of output tokens for ..." or
 * OpenAI's "max_tokens is too large: 64000. This model supports at most 16384 completion tokens".
 * It is the largest number in the message below what was asked for.
 */
export function reportedMaximum(err: unknown, requested: number): number | undefined {
  const e = err as { status?: number; message?: unknown } | null;
  const msg = String(e?.message ?? '');
  if (e?.status !== 400 || !/max_tokens|max_completion_tokens|output tokens|completion tokens/i.test(msg)) return undefined;
  const below = [...msg.matchAll(/\d[\d,]*/g)].map((m) => Number(m[0].replace(/,/g, ''))).filter((n) => n >= 256 && n < requested);
  return below.length ? Math.max(...below) : undefined;
}

/** For tests: forget the maximums learned from the API. */
export function resetModelMaximums() {
  modelMaximums.clear();
}
