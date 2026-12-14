import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const count = z.number().int().nonnegative();
const ratio = z.number().min(0).max(1);
const score = z.object({
  recall_at_5: ratio, mrr: ratio, groundedness: ratio, citation_accuracy: ratio
});
const scorecard = z.object({
  status: z.enum(['passed', 'failed']), questions: count,
  collection_id: z.string().max(128), generated_at: z.iso.datetime({ offset: true }),
  vector: score, hybrid: score
});

export const secret = z.string().trim().regex(/^[!-~]{1,4096}$/, 'Enter a single key without spaces.');
export const create = z.object({ tenantId: id, label: z.string().trim().min(1).max(48) });
export const issued = z.object({ key: secret });
export const revoked = z.object({ revoked: z.literal(true) });
export const keyId = id;

export const overview = z.object({
  tenants: z.array(z.object({
    id, name: z.string(), rpm: count, tpm: count, budgetMicros: count, spentMicros: count
  })),
  keys: z.array(z.object({
    id, tenantId: id, prefix: z.string(), label: z.string(),
    createdAt: z.iso.datetime({ offset: true }), revokedAt: z.iso.datetime({ offset: true }).nullable()
  })),
  stats: z.object({
    requests: count, cacheHits: count, fallbacks: count, costMicros: count, savedMicros: count,
    p95Ms: z.number().nonnegative().nullable(), ttftMs: z.number().nonnegative().nullable()
  }),
  eval: z.unknown().transform(value => {
    if (value == null) return null;
    const parsed = scorecard.safeParse(value);
    return parsed.success ? parsed.data : 'unsupported' as const;
  })
});

export type Overview = z.infer<typeof overview>;
export type Scorecard = z.infer<typeof scorecard>;
export const cacheMode = z.enum(['off', 'exact', 'semantic']);
export const playground = z.object({
  apiKey: secret,
  prompt: z.string().trim().min(1).max(8000),
  cache: cacheMode,
  collection: z.union([z.literal(''), z.string().regex(/^[A-Za-z0-9_:-]{1,80}$/)])
});

export const packet = z.object({
  choices: z.array(z.object({
    delta: z.object({ content: z.string().nullish() }).optional(),
    finish_reason: z.string().nullish()
  })).max(1),
  error: z.never().optional()
});

export const responseInfo = z.object({
  provider: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,128}$/).nullable(),
  cache: z.enum(['HIT', 'MISS', 'BYPASS']).nullable()
});
export type Info = z.infer<typeof responseInfo>;
