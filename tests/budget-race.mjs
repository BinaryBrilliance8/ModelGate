// Run only against the local mock Compose profile with its default prices.
// Two independent API keys race for one tenant-wide hold in PostgreSQL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = (process.env.BASE_URL || 'http://127.0.0.1:8088').replace(/\/$/, '');
assert.match(base, /^http:\/\/(?:localhost|127\.0\.0\.1|gateway)(?::\d{1,5})?$/);
const admin = process.env.ADMIN_TOKEN;
assert.ok(admin, 'ADMIN_TOKEN required');
const tenantId = 'race-' + randomUUID();
const clients = 16;
const maxTokens = 2048;
// Equal-length prompts keep every reservation identical. A long streamed
// answer leaves time for the competitors and an independent balance read.
const prompt = index => 'job-' + String(index).padStart(2, '0') + ' ' + 'x '.repeat(1000) + 'end';
const promptTokens = 8 + 16 + Buffer.byteLength('user') + Buffer.byteLength(prompt(0));
const completionTokens = ('Mock response: ' + prompt(0)).split(/\s+/).length;
const hold = promptTokens + 4 * maxTokens;
const debit = promptTokens + 4 * completionTokens;
const budgetMicros = hold + debit;
assert.ok(hold > debit);

async function json(path, method = 'GET', body, expected = 200) {
  const response = await fetch(base + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json', ...(path.startsWith('/admin/') ? { Authorization: 'Bearer ' + admin } : {}) },
    body: body && JSON.stringify(body),
  });
  assert.equal(response.status, expected, 'unexpected HTTP status for ' + method + ' ' + path);
  return response.json();
}

const health = await json('/healthz');
assert.ok(health.ok && health.mock === true, 'This proof requires a confirmed mock provider');
const overview = () => json('/admin/overview');
const balance = async () => {
  const tenant = (await overview()).tenants.find(t => t.id === tenantId);
  assert.ok(tenant);
  assert.equal(tenant.budgetMicros, budgetMicros);
  assert.ok(Number.isSafeInteger(tenant.spentMicros) && tenant.spentMicros >= 0 && tenant.spentMicros <= budgetMicros);
  return tenant.spentMicros;
};

const keys = [];
async function submit(index) {
  const response = await fetch(base + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: {
      'Content-Type': 'application/json', 'X-Cache-Mode': 'exact',
      Authorization: 'Bearer ' + keys[index % keys.length],
    },
    body: JSON.stringify({
      model: 'auto', messages: [{ role: 'user', content: prompt(index) }],
      max_tokens: maxTokens, temperature: 0, stream: true, stream_options: { include_usage: true },
    }),
  });
  if (response.status === 402) {
    assert.equal((await response.json()).error.code, 'budget_exhausted');
    return { index, accepted: false };
  }
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Cache'), 'MISS');
  assert.equal(response.headers.get('X-Provider'), 'mock-openai');
  const [held, stream] = await Promise.all([balance(), response.text()]);
  assert.ok(stream.endsWith('data: [DONE]\n\n'));
  const frames = stream.split('\n\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  assert.equal(frames.map(f => f.choices[0]?.delta.content ?? '').join(''), 'Mock response: ' + prompt(index));
  assert.deepEqual(frames.at(-1)?.usage, {
    prompt_tokens: promptTokens, completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  });
  return { index, accepted: true, held };
}

await json('/admin/tenants', 'POST', {
  id: tenantId, name: 'Reservation concurrency proof', rpm: 1000, tpm: 1000000, budgetMicros,
}, 201);

let result;
try {
  for (const label of ['writer A', 'writer B']) {
    const issued = await json('/admin/keys', 'POST', { tenantId, label }, 201);
    assert.ok(typeof issued.key === 'string' && issued.key.length >= 24 && !keys.includes(issued.key));
    keys.push(issued.key);
  }
  assert.equal(await balance(), 0);
  const wave = await Promise.all(Array.from({ length: clients }, (_, i) => submit(i)));
  const winners = wave.filter(r => r.accepted);
  const refused = wave.filter(r => !r.accepted);
  assert.equal(winners.length, 1, 'more than one hold admitted in the concurrent wave');
  assert.equal(refused.length, clients - 1);
  assert.equal(winners[0].held, hold, 'in-flight hold not externally observable');
  assert.equal(await balance(), debit, 'the unused portion of the first hold was not refunded');

  // The same request, same key and same token cap can now use the released
  // funds. Force the retry to use the other key to prove shared accounting.
  const rejected = refused.find(r => r.index % 2 !== winners[0].index % 2);
  assert.ok(rejected);
  const retry = await submit(rejected.index);
  assert.equal(retry.accepted, true, 'refunded balance was unavailable to the other key');
  assert.equal(retry.held, budgetMicros, 'incorrect debit plus second hold');
  assert.equal(await balance(), 2 * debit);
  const finalCandidate = refused.find(r => r.index !== rejected.index);
  assert.ok(finalCandidate);
  assert.equal((await submit(finalCandidate.index)).accepted, false, 'final hold would exceed the limit');
  assert.equal(await balance(), 2 * debit, 'rejection changed the settled balance');
  result = {
    status: 'passed', concurrentRequests: clients, keys: keys.length, accepted: winners.length,
    rejected402: refused.length, budgetMicros, firstHoldMicros: winners[0].held,
    firstSettledMicros: debit, retrySucceeded: retry.accepted,
    secondHoldPlusSpendMicros: retry.held, finalSpentMicros: 2 * debit, lastAdmissionDenied: true,
  };
} finally {
  const created = (await overview()).keys.filter(k => k.tenantId === tenantId && !k.revokedAt);
  for (const key of created) await json('/admin/keys/' + encodeURIComponent(key.id), 'DELETE');
}
console.log(JSON.stringify(result, null, 2));
