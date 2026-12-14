import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { Breaker } from '../src/providers/breaker.js';
import {
  createRouter, estimatePromptTokens, ProviderError,
  type ProviderEvent, type ProviderInput,
} from '../src/providers/index.js';

const sample: ProviderInput = {
  messages: [{ role: 'user', content: 'How do leases work?' }],
  maxTokens: 100,
};
const mock = { mock: true, retries: 0, mockLatencyMs: 0, mockTokenDelayMs: 0 };
const paid = {
  mock: false, openaiKey: 'fixture-key-1', groqKey: 'fixture-key-2',
  openaiModel: 'first', groqModel: 'second', retryBaseMs: 0,
};
async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const result: ProviderEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}
function text(events: ProviderEvent[]): string {
  return events.map(e => e.type === 'text' ? e.text : '').join('');
}
const fault = (code: ProviderError['code']) => (error: unknown) =>
  error instanceof ProviderError && error.code === code;

test('mock preserves full first passage and accounts for UTF-8 evidence', async () => {
  const router = createRouter(mock);
  const evidence = [{ id: 'jobs', text: 'Leases expire.\nWorkers resume.  🚀' }, { id: 'b', text: 'extra' }];
  const input = { ...sample, evidence };
  const tokens = estimatePromptTokens(input);
  assert.ok(tokens >= estimatePromptTokens(sample) + Buffer.byteLength(evidence[0].text));
  const out = await collect(router.run(input));
  assert.equal(text(out), '[jobs] ' + evidence[0].text);
  assert.equal(out[0].provider, 'mock-openai');
  const end = out.at(-1);
  assert.ok(end?.type === 'done');
  assert.equal(end.usage?.promptTokens, tokens);
  assert.equal(end.finishReason, 'stop');
  const short = await collect(router.run({ ...input, maxTokens: 1 }));
  const last = short.at(-1);
  assert.ok(last?.type === 'done');
  assert.equal(last.finishReason, 'length');
  assert.equal(last.usage?.completionTokens, 1);
});

test('primary retries, opens, is bypassed, then recovers after a successful probe', async () => {
  const router = createRouter({ ...mock, retries: 1, retryBaseMs: 0, failureThreshold: 2, cooldownMs: 40 });
  const out = await collect(router.run({ ...sample, fault: 'primary' }));
  assert.ok(out.every(event => event.provider === 'mock-groq' && event.fallback));
  assert.equal(router.states().openai, 'open');
  assert.ok((await collect(router.run(sample)))[0].fallback);
  await wait(50);
  assert.equal(router.states().openai, 'half-open');
  const probe = router.run(sample);
  const chunk = await probe.next();
  assert.ok(!chunk.done);
  assert.equal(chunk.value.provider, 'mock-openai');
  assert.ok((await collect(router.run(sample)))[0].fallback);
  await collect(probe);
  assert.equal(router.states().openai, 'closed');
});

test('late results cannot close a tripped circuit or override a newer probe', () => {
  let t = 0;
  const breaker = new Breaker(1, 15, () => t);
  const slow = breaker.acquire();
  const failure = breaker.acquire();
  assert.ok(slow && failure);
  breaker.settle(failure, 'failure');
  breaker.settle(slow, 'success');
  assert.equal(breaker.acquire(), null);
  t += 15;
  const probe = breaker.acquire();
  assert.ok(probe);
  assert.equal(breaker.acquire(), null);
  breaker.settle(probe, 'neutral');
  const next = breaker.acquire();
  assert.ok(next);
  breaker.settle(next, 'failure');
  assert.equal(breaker.state(), 'open');
  t += 15;
  const retry = breaker.acquire();
  assert.ok(retry);
  breaker.settle(retry, 'success');
  breaker.settle(slow, 'failure');
  assert.equal(breaker.state(), 'closed');
});

test('timeout falls back before text, cancellation never counts as upstream failure', async () => {
  const router = createRouter({ ...mock, failureThreshold: 1, firstTimeoutMs: 8 });
  const out = await collect(router.run({ ...sample, fault: 'timeout', primary: 'groq' }));
  assert.ok(out.every(e => e.provider === 'mock-openai' && e.fallback));
  assert.equal(router.states().groq, 'open');
  const controller = new AbortController();
  const request = collect(router.run({ ...sample, fault: 'timeout', signal: controller.signal }));
  controller.abort();
  await assert.rejects(request, fault('aborted'));
  assert.equal(router.states().openai, 'closed');
});

test('cut stream never retries after first text or emits a successful terminal event', async () => {
  const router = createRouter({ ...mock, retries: 3, failureThreshold: 1 });
  const it = router.run({ ...sample, fault: 'cut' });
  assert.equal((await it.next()).value?.type, 'text');
  await assert.rejects(it.next(), fault('interrupted'));
  assert.deepEqual(router.states(), { openai: 'open', groq: 'closed' });
});

test('all faults and global budgets terminate with sanitized errors', async () => {
  const router = createRouter({ ...mock, failureThreshold: 1 });
  await assert.rejects(collect(router.run({ ...sample, fault: 'all' })), fault('unavailable'));
  assert.deepEqual(router.states(), { openai: 'open', groq: 'open' });
  await assert.rejects(collect(router.run(sample)), fault('unavailable'));
  const limited = createRouter({ ...mock, mockLatencyMs: 100, totalTimeoutMs: 8 });
  await assert.rejects(collect(limited.run(sample)), fault('timeout'));
  assert.throws(() => createRouter({ mock: false }));
});

const sse = (payload: unknown) => 'data: ' + JSON.stringify(payload) + '\r\n\r\n';
const delta = (content: unknown) => sse({ choices: [{ index: 0, delta: { content } }] });
const start = sse({ choices: [{ delta: { role: 'assistant' } }] });
const finish = sse({ choices: [{ delta: {}, finish_reason: 'stop' }] });
const done = 'data: [DONE]\r\n\r\n';
const usage = { prompt_tokens: 12, completion_tokens: 4 };
const mime = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const stream = (data: string) => new Response(data, { headers: mime });

test('paid adapter retries 5xx, then Groq reads correct model, provider key and native usage', async () => {
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body: unknown = JSON.parse(String(init?.body));
    assert.equal(init?.redirect, 'error');
    assert.ok(typeof body === 'object' && body && 'model' in body && 'stream' in body);
    assert.equal(body.stream, true);
    calls.push(String(url));
    if (String(url).startsWith('https://api.openai.com/')) {
      assert.equal(headers.get('authorization'), 'Bearer fixture-key-1');
      assert.equal(body.model, 'first');
      return new Response('private upstream error', { status: 503 });
    }
    assert.equal(headers.get('authorization'), 'Bearer fixture-key-2');
    assert.equal(body.model, 'second');
    return stream(start + delta('Hi') + sse({ choices: [{ delta: {}, finish_reason: 'stop' }], x_groq: { usage } }) + done);
  };
  const out = await collect(createRouter(paid, request).run(sample));
  assert.equal(calls.length, 3);
  assert.equal(calls[0], calls[1]);
  assert.match(calls[2], /^https:\/\/api\.groq\.com\//);
  assert.equal(text(out), 'Hi');
  const last = out.at(-1);
  assert.ok(last?.type === 'done' && last.provider === 'groq' && last.fallback);
  assert.deepEqual(last.usage, { promptTokens: 12, completionTokens: 4 });
});

test('OpenAI SSE parsing supports split UTF-8, comments, usage-only event and consumes HTTP EOF', async () => {
  const bytes = Buffer.from(': ping\r\n\r\n' + start + delta('مرحبا 🚀') + finish + sse({ choices: [], usage }) + done);
  let offset = 0;
  let drained = false;
  const request: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) {
        drained = true;
        controller.close();
      } else {
        controller.enqueue(bytes.subarray(offset, ++offset));
      }
    },
  }, { highWaterMark: 0 }), { headers: mime });
  const out = await collect(createRouter(paid, request).run(sample));
  assert.equal(text(out), 'مرحبا 🚀');
  assert.equal(out[0].provider, 'openai');
  assert.ok(drained);
  const last = out.at(-1);
  assert.ok(last?.type === 'done' && !last.fallback);
  assert.deepEqual(last.usage, { promptTokens: 12, completionTokens: 4 });
});

test('role prelude can still fail over, malformed data after text never can', async () => {
  let calls = 0;
  const request: typeof fetch = async () => ++calls === 1 ? stream(start + done) : stream(delta('ok') + finish + done);
  const out = await collect(createRouter({ ...paid, retries: 0 }, request).run(sample));
  assert.ok(out.every(e => e.provider === 'groq'));
  for (const tail of [done, finish, delta(false), finish + done + delta('late'), 'data: invalid\n\n']) {
    let attempts = 0;
    const adapter = createRouter(paid, async () => {
      attempts++;
      return stream(delta('committed') + tail);
    });
    await assert.rejects(collect(adapter.run(sample)), fault('interrupted'));
    assert.equal(attempts, 1);
  }
});

test('input errors do not trip provider breakers and mock injection stays disabled for paid routes', async () => {
  let calls = 0;
  const router = createRouter({ ...paid, failureThreshold: 1 }, async () => {
    calls++;
    return new Response('private input details', { status: 400 });
  });
  await assert.rejects(collect(router.run(sample)), fault('rejected'));
  await assert.rejects(collect(router.run({ ...sample, fault: 'cut' })), fault('rejected'));
  assert.equal(calls, 1);
  assert.deepEqual(router.states(), { openai: 'closed', groq: 'closed' });
});
