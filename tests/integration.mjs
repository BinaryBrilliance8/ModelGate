// Requires a fresh local Compose stack with the eval corpus already indexed.
// Run as one file, in sequence. The burst tenants deliberately exhaust their quotas.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

const base = (process.env.BASE_URL || 'http://127.0.0.1:8088').replace(/\/$/, '');
const run = randomUUID();
const probes = new Map();
const env = process.env;
const admin = env.ADMIN_TOKEN;
const demo = env.DEMO_API_KEY;
const evalKey = env.EVAL_API_KEY;
const chatPath = '/v1/chat/completions';
const bearer = key => key ? { Authorization: 'Bearer ' + key } : {};
const injected = fault => ({ 'X-Mock-Fault': fault, 'X-Test-Token': admin });
const elapsed = start => performance.now() - start;
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function request(path, { key, method = 'GET', body, headers } = {}) {
  return fetch(base + path, {
    method, signal: AbortSignal.timeout(25_000), redirect: 'error',
    headers: { ...bearer(key), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body && JSON.stringify(body),
  });
}

async function read(response, status = 200) {
  // Do not dump headers, credentials or arbitrary error bodies in CI.
  assert.equal(response.status, status, 'expected HTTP ' + status + ', received ' + response.status);
  return response.json();
}

function chat(prompt, { key = demo, mode = 'off', headers, ...overrides } = {}) {
  return request(chatPath, {
    method: 'POST', key, headers: { 'X-Cache-Mode': mode, ...headers },
    body: { model: 'auto', stream: false, temperature: 0, max_tokens: 64,
      messages: [{ role: 'user', content: prompt }], ...overrides },
  });
}

async function complete(prompt, options) {
  const start = performance.now();
  const response = await chat(prompt, options);
  const body = await read(response);
  const ms = elapsed(start);
  const content = body.choices?.[0]?.message?.content;
  assert.ok(typeof content === 'string' && content.length > 0, 'no assistant completion');
  return {
    id: body.id, content, ms, cache: response.headers.get('X-Cache'),
    type: response.headers.get('X-Cache-Type'), provider: response.headers.get('X-Provider'),
  };
}

async function overview() {
  return read(await request('/admin/overview', { key: admin }));
}

async function eventually(predicate, timeoutMs, failure) {
  const start = performance.now();
  do {
    const state = await overview();
    if (predicate(state)) return state;
    await pause(150);
  } while (elapsed(start) < timeoutMs);
  assert.fail(failure);
}

let initial;
before(async () => {
  assert.match(base, /^http:\/\/(?:127\.0\.0\.1|localhost|gateway)(?::\d{1,5})?$/);
  for (const name of ['ADMIN_TOKEN', 'DEMO_API_KEY', 'EVAL_API_KEY', 'BURST_API_KEY', 'TPM_API_KEY', 'BUDGET_API_KEY']) {
    assert.ok(env[name], 'Missing ' + name);
  }
  const health = await read(await request('/healthz'));
  assert.ok(health.ok && health.mock === true, 'Refusing integration traffic without active fixture mode');
  initial = await overview();
  assert.equal(initial.circuits.openai, 'closed');
});

test('tenant credentials never confer admin or fault-injection access', async () => {
  await read(await chat('no auth', { key: null }), 401);
  await read(await chat('unknown key', { key: 'unknown-' + run }), 401);
  const denied = await request('/admin/overview', { key: demo });
  assert.ok([401, 403].includes(denied.status));
  await denied.body?.cancel();
  await read(await chat('no injection', { headers: { 'X-Mock-Fault': 'primary' } }), 403);
  await read(await chat('invalid length', { max_tokens: 0 }), 400);
});

test('a freshly issued key works, is never listed in clear text and stops working after revocation', async () => {
  const label = 'integration-' + run.slice(0, 12);
  const created = await read(await request('/admin/keys', {
    key: admin, method: 'POST', body: { tenantId: 'demo', label },
  }), 201);
  assert.ok(typeof created.key === 'string' && created.key.length > 24);
  const snapshot = await overview();
  const listed = snapshot.keys.find(k => k.label === label && k.tenantId === 'demo');
  assert.ok(listed?.id);
  try {
    assert.ok(!JSON.stringify(snapshot).includes(created.key), 'admin list exposed a plaintext key');
    assert.ok(!Object.hasOwn(listed, 'hash'), 'admin list exposed a key digest');
    assert.equal((await complete('key check', { key: created.key })).provider, 'mock-openai');
  } finally {
    const revoked = await read(await request('/admin/keys/' + encodeURIComponent(listed.id), {
      key: admin, method: 'DELETE',
    }));
    assert.equal(revoked.revoked, true);
  }
  await read(await chat('revoked', { key: created.key }), 401);
});

async function stream(prompt, headers = {}) {
  const response = await chat(prompt, { stream: true, headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream\b/i);
  assert.equal(response.headers.get('X-Provider'), 'mock-openai');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts = [];
  let pending = '', done = false, error = null, readsWithText = 0;
  for await (const packet of response.body) {
    const previous = parts.length;
    pending += decoder.decode(packet, { stream: true });
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop() ?? '';
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
      if (!data) continue;
      assert.equal(done, false, 'event appeared after DONE');
      if (data === '[DONE]') { done = true; continue; }
      const event = JSON.parse(data);
      if (event.error) { error = event.error.code; continue; }
      const part = event.choices?.[0]?.delta?.content;
      if (part) parts.push(part);
    }
    if (parts.length > previous) readsWithText++;
  }
  assert.equal((pending + decoder.decode()).trim(), '');
  return { text: parts.join(''), done, error, readsWithText };
}

test('real TCP stream delivers incremental UTF-8 text and one terminal marker', async () => {
  const prompt = 'Resume 🚀 ' + 'count slowly '.repeat(18) + 'end';
  const result = await stream(prompt);
  assert.equal(result.text, 'Mock response: ' + prompt);
  assert.equal(result.error, null);
  assert.equal(result.done, true);
  assert.ok(result.readsWithText >= 2, 'gateway buffered the entire stream');
});

test('exact hits save work while a different tenant receives an independent miss', async t => {
  const prompt = run + ' isolated';
  const opts = { mode: 'exact' };
  assert.equal((await complete(prompt, opts)).cache, 'MISS');
  assert.equal((await complete(prompt, { ...opts, key: evalKey })).cache, 'MISS');
  const misses = [], hits = [];
  for (let i = 0; i < 7; i++) {
    const question = run + ' pair ' + i;
    const first = await complete(question, opts);
    const again = await complete(question, opts);
    assert.equal(first.cache, 'MISS');
    assert.equal(again.cache, 'HIT');
    assert.equal(again.type, 'exact');
    assert.equal(again.content, first.content);
    probes.set('miss', first.id);
    probes.set('hit', again.id);
    misses.push(first.ms);
    hits.push(again.ms);
  }
  t.diagnostic('HTTP exact median miss=' + median(misses).toFixed(2) + ' ms hit=' + median(hits).toFixed(2) + ' ms');
  assert.ok(median(hits) < median(misses));
});

test('semantic lookup reuses paraphrases and preserves tenant boundaries', async t => {
  const opts = { mode: 'semantic' };
  const pairs = [
    ['How do I restart the service?', 'Reboot service please'],
    ['Explain durable database', 'Describe persistent db'],
    ['What is the cache eviction policy?', 'Explain caching eviction policy'],
    ['Why retry failed jobs?', 'Describe retries failure jobs'],
    ['How to set a connection timeout?', 'Set connection deadline please'],
  ];
  const misses = [], hits = [];
  for (const [question, paraphrase] of pairs) {
    const cold = await complete(run + " " + question, opts);
    assert.equal(cold.cache, 'MISS');
    const warm = await complete(run + " " + paraphrase, opts);
    assert.equal(warm.cache, 'HIT');
    assert.equal(warm.type, 'semantic');
    assert.equal(warm.content, cold.content);
    misses.push(cold.ms);
    hits.push(warm.ms);
  }
  const independent = await complete(run + ' Reboot service please', { ...opts, key: evalKey });
  assert.equal(independent.cache, 'MISS');
  t.diagnostic('HTTP semantic median miss=' + median(misses).toFixed(2) + ' ms hit=' + median(hits).toFixed(2) + ' ms');
  assert.ok(median(hits) < median(misses));
});

async function burst(key, expected, prompt, maxTokens) {
  const results = await Promise.all(Array.from({ length: 12 }, async () => {
    const response = await chat(prompt, { key, max_tokens: maxTokens });
    if (response.status === 429) {
      const retry = Number(response.headers.get('Retry-After'));
      assert.ok(Number.isInteger(retry) && retry >= 1, '429 lacks a positive integral retry delay');
    } else assert.equal(response.status, 200);
    await response.arrayBuffer();
    return response.status;
  }));
  assert.equal(results.filter(s => s === 200).length, expected);
  assert.equal(results.filter(s => s === 429).length, 12 - expected);
}

test('atomic RPM and TPM limits hold across concurrent bursts', async () => {
  async function quota(prefix, rpm, tpm) {
    const id = prefix + '-' + run;
    await read(await request('/admin/tenants', {key:admin,method:'POST',
      body:{id,name:'Disposable quota test',rpm,tpm,budgetMicros:1000000}}), 201);
    const result = await read(await request('/admin/keys',{key:admin,method:'POST',
      body:{tenantId:id,label:'Burst quota test'}}),201);
    return result.key;
  }
  await burst(await quota('rpm',3,100000), 3, 'short', 16);
  // 60 ASCII bytes plus role/framing and 32 reserved completion tokens fit once in 160 TPM.
  await burst(await quota('tpm',1000,160), 1, 't'.repeat(60), 32);
});

test('a refused budget reservation cannot change the balance', async () => {
  const balance = state => state.tenants.find(tenant => tenant.id === 'budget').spentMicros;
  const beforeSpend = balance(await overview());
  await read(await chat('over budget', { key: env.BUDGET_API_KEY, max_tokens: 256 }), 402);
  assert.equal(balance(await overview()), beforeSpend);
});

test('gateway returns cited evidence from the indexed evaluation collection', async () => {
  const question = 'Which token bucket setting bounds the initial burst?';
  const opts = { rag_collection_id: 'technical-v1', max_tokens: 2048 };
  const result = await complete(question, { ...opts, key: evalKey });
  assert.match(result.content, /^\[bucket\]\s+\S/);
  await read(await chat(question, opts), 404); // same collection name, different tenant
});

test('a post-commit fault ends the prefix with an error and never splices a fallback', async () => {
  const cut = await stream('interrupted', injected('cut'));
  assert.equal(cut.text, 'Mock ');
  assert.equal(cut.error, 'stream_interrupted');
  assert.equal(cut.done, false);
  assert.equal((await complete('reset after cut')).provider, 'mock-openai');
});

test('timeouts before first text select the secondary without exposing partial data', async () => {
  const result = await complete('deadline', { headers: injected('timeout') });
  assert.equal(result.provider, 'mock-groq');
  probes.set('fallback', result.id);
  assert.equal(result.content, 'Mock response: deadline');
  assert.equal((await complete('reset after timeout')).provider, 'mock-openai');
});

test('a failing primary opens its circuit, gets bypassed, then accepts one recovery probe', async () => {
  for (let i = 0; i < 2; i++) {
    const result = await complete('trip', { headers: injected('primary') });
    assert.equal(result.provider, 'mock-groq');
  }
  assert.equal((await overview()).circuits.openai, 'open');
  assert.equal((await complete('bypass')).provider, 'mock-groq');
  await eventually(s => s.circuits.openai === 'half-open', 12_000, 'circuit never allowed a probe');
  assert.equal((await complete('recover')).provider, 'mock-openai');
  assert.equal((await overview()).circuits.openai, 'closed');
});

test('the asynchronous telemetry log records usage, timings, fallbacks and cache savings', async () => {
  assert.equal(probes.size, 3);
  for (const [kind, id] of probes) {
    const path = '/admin/requests/' + id;
    await read(await request(path, {key:demo}), 403);
    const start = performance.now();
    for (;;) {
      const response = await request(path, {key:admin});
      if (response.status === 404 && elapsed(start) < 5000) {
        await response.arrayBuffer();
        await pause(100);
        continue;
      }
      const row = await read(response);
      assert.equal(row.id, id);
      assert.equal(row.tenantId, 'demo');
      assert.equal(row.fallback, kind === 'fallback');
      assert.equal(row.cacheHit, kind === 'hit');
      assert.equal(row.costMicros > 0, kind !== 'hit');
      assert.equal(row.savedMicros > 0, kind === 'hit');
      assert.ok(row.promptTokens && row.completionTokens && row.latencyMs > 0 && row.ttftMs >= 0);
      break;
    }
  }
});
