import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import pino from 'pino';

export const log=pino({level:process.env.LOG_LEVEL??'info',base:{service:'modelgate'}});
const flag=z.enum(['true','false']).default('false').transform(v=>v==='true');
const secret=z.string().min(24).max(256).regex(/^[!-~]+$/);
const positive=z.coerce.number().int().positive().max(1_000_000_000);
const price=z.coerce.number().positive().max(1000);
const config=z.object({
  PORT:positive.default(8080),
  DATABASE_URL:z.string().url(), REDIS_URL:z.string().url(), RAG_URL:z.string().url(),
  ADMIN_TOKEN:secret, INTERNAL_TOKEN:secret, MOCK_LLM:flag, ENABLE_FIXTURES:flag,
  DEMO_API_KEY:secret.optional(), EVAL_API_KEY:secret.optional(), BURST_API_KEY:secret.optional(),
  TPM_API_KEY:secret.optional(), BUDGET_API_KEY:secret.optional(),
  OPENAI_API_KEY:z.string().optional(),GROQ_API_KEY:z.string().optional(),
  OPENAI_MODEL:z.string().min(1).default('gpt-4o-mini'),
  GROQ_MODEL:z.string().min(1).default('llama-3.3-70b-versatile'),
  PRIMARY_PROVIDER:z.enum(['openai','groq']).default('openai'),
  MOCK_LATENCY_MS:positive.default(60),MOCK_TOKEN_DELAY_MS:positive.default(1),
  BREAKER_COOLDOWN_MS:positive.default(6000), FIRST_TIMEOUT_MS:positive.default(3500),
  SEMANTIC_THRESHOLD:z.coerce.number().min(.8).max(1).default(.97),
  MAX_INFLIGHT:positive.max(500).default(96),
  PG_POOL:positive.max(64).default(12),
  OPENAI_INPUT_USD_M:price.default(1), OPENAI_OUTPUT_USD_M:price.default(4),
  GROQ_INPUT_USD_M:price.default(1), GROQ_OUTPUT_USD_M:price.default(2),
}).superRefine((c,ctx)=>{
  const fail=(message:string)=>ctx.addIssue({code:'custom',message});
  if(c.ENABLE_FIXTURES&&!c.MOCK_LLM) fail('Disable fixtures before enabling paid inference');
  if(c.ENABLE_FIXTURES&&![c.DEMO_API_KEY,c.EVAL_API_KEY,c.BURST_API_KEY,c.TPM_API_KEY,c.BUDGET_API_KEY].every(Boolean)) fail('Missing demo credentials');
  if(!c.MOCK_LLM&&(!c.OPENAI_API_KEY&&!c.GROQ_API_KEY)) fail('At least one provider key is required');
  if(!c.MOCK_LLM&&[c.ADMIN_TOKEN,c.INTERNAL_TOKEN].some(k=>k?.startsWith('mg_local_'))) fail('Replace development credentials');
  const secrets=[c.ADMIN_TOKEN,c.INTERNAL_TOKEN,c.DEMO_API_KEY,c.EVAL_API_KEY,c.BURST_API_KEY,c.TPM_API_KEY,c.BUDGET_API_KEY].filter(Boolean);
  if(new Set(secrets).size!==secrets.length) fail('Each principal must have a distinct credential');
});
export type Config=z.infer<typeof config>;
export const parseConfig=(env:NodeJS.ProcessEnv)=>config.parse(env);
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const matches=(a:string,b:string)=>timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));
export class Problem extends Error{
  constructor(readonly status:number,readonly code:string,readonly retry?:number){super(code)}
}
export const chatSchema=z.object({
  model:z.enum(['auto','openai','groq']).default('auto'),
  messages:z.array(z.object({role:z.enum(['user','assistant','system']),content:z.string().min(1).max(16000)
    .refine(s=>s.trim().length>0&&s.isWellFormed()&&!s.includes('\x00'))}).strict()).min(1).max(32),
  stream:z.boolean().default(false),
  temperature:z.number().min(0).max(2).default(0),
  max_tokens:z.number().int().positive().max(4096).default(256),
  stream_options:z.object({include_usage:z.boolean()}).strict().optional(),
  rag_collection_id:z.string().regex(/^[A-Za-z0-9_:-]{1,80}$/).optional()
}).strict().refine(body=>body.messages.at(-1)?.role==='user');
export type Chat=z.infer<typeof chatSchema>;
