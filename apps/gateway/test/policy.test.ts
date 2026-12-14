import test from 'node:test';
import assert from 'node:assert/strict';
import { chatSchema, hash, matches, parseConfig } from '../src/config.js';
import { completion, cosine, identity } from '../src/policy.js';
import { estimatePromptTokens, type ProviderInput } from '../src/providers/index.js';

const env = {
  DATABASE_URL: 'postgresql://user@localhost/modelgate',
  REDIS_URL: 'redis://localhost:6379', RAG_URL: 'http://localhost:8000',
  ADMIN_TOKEN: 'a'.repeat(32), INTERNAL_TOKEN: 'b'.repeat(32), MOCK_LLM: 'true',
};
const config = parseConfig(env);
const request = { messages: [{ role: 'user', content: 'private question' }] };
const chat = chatSchema.parse(request);
const input: ProviderInput = { messages: chat.messages, maxTokens: chat.max_tokens, primary: 'openai' };
const namespace = identity(config, 't1', chat, input);

test('chat defaults are explicit and numeric coercion cannot change inference costs', () => {
  assert.deepEqual(chat, { ...request, model: 'auto', max_tokens: 256, temperature: 0, stream: false });
  for (const invalid of [
    { max_tokens: -1 }, { max_tokens: 0 }, { max_tokens: 4097 }, { max_tokens: '1' },
    { max_tokens: 0.5 }, { temperature: -0.01 }, { temperature: 2.1 },
    { temperature: Number.NaN }, { stream: 'true' }, { model: 'bogus' },
    { stream_options: { include_usage: 1 } }, { stream_options: { extra: true } },
    { rag_collection_id: '../shared' }, { rag_collection_id: 'a'.repeat(81) },
    { tenantId: 't2' }, { providerKey: 'secret' }, { mock: true }, { fault: 'all' },
  ]) assert.equal(chatSchema.safeParse({ ...request, ...invalid }).success, false);
  assert.ok(chatSchema.safeParse({ ...request, max_tokens: 4096, temperature: 2,
    stream: true, stream_options: { include_usage: true }, rag_collection_id: 'tech_v1:docs' }).success);
});

test('untrusted text is bounded, well formed and cannot inject an extra role', () => {
  const user = { role: 'user', content: 'ok' };
  for (const messages of [
    [], Array(33).fill(user), [{ ...user, role: 'system' }], [{ ...user, role: 'assistant' }],
    [{ ...user, role: 'tool' }, user], [{ ...user, name: 'admin' }],
    ...['', ' \t', 'invalid\0db', '\ud800', '\udfff', 'x'.repeat(16_001)].map(content => [{ ...user, content }]),
  ]) assert.equal(chatSchema.safeParse({ messages }).success, false);
  assert.ok(chatSchema.safeParse({ messages: [{ ...user, content: '🦋'.repeat(8000) }] }).success);
  assert.ok(chatSchema.safeParse({ messages: Array(32).fill(user) }).success);
});

test('admin and internal credentials must be distinct, fixtures cannot use paid inference', () => {
  const paid = { ...env, MOCK_LLM: 'false', OPENAI_API_KEY: 'fixture-provider' };
  assert.equal(parseConfig(paid).MOCK_LLM, false);
  assert.equal(parseConfig({ ...env, GROQ_INPUT_USD_M: '0.5' }).GROQ_INPUT_USD_M, 0.5);
  for (const bad of [
    { ...env, MOCK_LLM: 'false' }, { ...paid, ENABLE_FIXTURES: 'true' },
    { ...env, ENABLE_FIXTURES: 'true' }, { ...env, MOCK_LLM: 'yes' },
    { ...paid, ADMIN_TOKEN: 'mg_local_' + 'a'.repeat(32) },
    { ...env, ADMIN_TOKEN: env.INTERNAL_TOKEN }, { ...env, ADMIN_TOKEN: 'short' },
    { ...env, INTERNAL_TOKEN: 'a b'.repeat(12) }, { ...env, REDIS_URL: 'not-a-url' },
    { ...env, SEMANTIC_THRESHOLD: '0' }, { ...env, SEMANTIC_THRESHOLD: '1.1' },
    { ...env, MAX_INFLIGHT: '0' }, { ...env, PG_POOL: '65' },
    { ...env, OPENAI_OUTPUT_USD_M: '-1' }, { ...env, GROQ_INPUT_USD_M: '1001' },
  ]) assert.throws(() => parseConfig(bad));
  assert.equal(matches(env.INTERNAL_TOKEN, env.ADMIN_TOKEN), false);
  assert.equal(matches(env.ADMIN_TOKEN, env.ADMIN_TOKEN), true);
  assert.equal(matches('', env.ADMIN_TOKEN), false);
  assert.match(hash(env.ADMIN_TOKEN), /^[a-f0-9]{64}$/);
});

test('exact identity hashes the final prompt and semantic groups isolate the rest of context', () => {
  assert.ok(!namespace.key.includes(request.messages[0].content));
  assert.match(namespace.key, /^mg:cache:\{[a-f0-9]{64}\}:[a-f0-9]{64}$/);
  const changed = chatSchema.parse({ messages: [{ role: 'user', content: 'other question' }] });
  const other = identity(config, 't1', changed, { ...input, messages: changed.messages });
  assert.equal(namespace.group, other.group);
  assert.notEqual(namespace.key, other.key);

  // Transport format has no bearing on the canonical text result.
  assert.deepEqual(namespace, identity(config, 't1', { ...chat, stream: true }, input));
  const variants = [
    identity(config, 't2', chat, input),
    identity({ ...config, MOCK_LLM: false }, 't1', chat, input),
    identity({ ...config, GROQ_MODEL: 'changed' }, 't1', chat, input),
    identity({ ...config, OPENAI_MODEL: 'changed' }, 't1', chat, input),
    identity(config, 't1', chat, { ...input, primary: 'groq' }),
    identity(config, 't1', { ...chat, model: 'openai' }, input),
    identity(config, 't1', { ...chat, max_tokens: 50 }, { ...input, maxTokens: 50 }),
    identity(config, 't1', { ...chat, temperature: 1 }, { ...input, temperature: 1 }),
    identity(config, 't1', { ...chat, rag_collection_id: 'docs' }, input),
    identity(config, 't1', { ...chat, messages: [{ role: 'system', content: 'history' }, ...chat.messages] }, input),
    ...['old', 'new'].map(text => identity(config, 't1', { ...chat, rag_collection_id: 'docs' },
      { ...input, evidence: [{ id: 'd', text }] })),
  ];
  const all = [namespace, ...variants];
  assert.equal(new Set(all.map(id => id.group)).size, all.length);
  assert.equal(new Set(all.map(id => id.key)).size, all.length);
});

test('the conservative hold includes evidence, UTF-8 bytes and the more expensive route in each direction', () => {
  const messages = [{ role: 'user' as const, content: '🧠 سعر' }];
  const plain = estimatePromptTokens({ ...input, messages });
  const evidence = [{ id: 'lease', text: 'Rendezvous "δ" and 🚀\n' }];
  const amount = estimatePromptTokens({ ...input, messages, evidence });
  assert.equal(plain, 8 + 16 + Buffer.byteLength('user') + Buffer.byteLength(messages[0].content));
  assert.ok(amount >= plain + Buffer.byteLength(JSON.stringify(evidence)) + 16);
  const rates = [[1, 4], [3, 2]];
  const hold = amount * Math.max(...rates.map(([p]) => p)) + input.maxTokens * Math.max(...rates.map(([, c]) => c));
  for (const [p, c] of rates) assert.ok(hold >= p * amount + c * input.maxTokens);
});

test('cosine rejects degenerate dimensions and distinguishes opposite and orthogonal vectors', () => {
  assert.equal(cosine([], []), -1);
  assert.equal(cosine([1], [1, 1]), -1);
  assert.equal(cosine([1], [0]), -1);
  assert.equal(cosine([3, 4], [6, 8]), 1);
  assert.equal(cosine([3, 4], [-3, -4]), -1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
});

test('malformed Redis completion fields cannot masquerade as a priced successful response', () => {
  const item = {
    content: 'ok', model: 'fixture', provider: 'mock-openai', finish: 'stop', fallback: false,
    promptTokens: 10, completionTokens: 2, costMicros: 18,
  };
  assert.deepEqual(completion.parse(item), item);
  for (const invalid of [
    { content: false }, { content: 'X'.repeat(262145) }, { provider: 'other' }, { finish: 'unknown' },
    { fallback: 1 }, { promptTokens: 0.5 }, { completionTokens: -1 }, { costMicros: -4 },
  ]) assert.equal(completion.safeParse({ ...item, ...invalid }).success, false);
});
