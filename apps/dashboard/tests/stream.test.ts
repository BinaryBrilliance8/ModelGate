import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCompletion } from '../lib/stream';
import { describe, httpProblem } from '../lib/client';
import { overview, create, secret, playground } from '../lib/contracts';

function stream(input: string, length = 3) {
  const bytes = new TextEncoder().encode(input);
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (let i=0; i<bytes.length; i+=length) c.enqueue(bytes.slice(i,i+length));
      c.close();
    }
  });
}
const packet = (s: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: s } }] }) + '\n\n';

test('SSE survives UTF-8 splits, CRLF and keepalives', async () => {
  let text = '';
  const raw = ': ready\n\n' + packet('مرحبا') + packet(' 🌎') + 'data: [DONE]\n\n';
  await readCompletion(stream(raw.replaceAll('\n','\r\n'),1), t => { text += t; });
  assert.equal(text, 'مرحبا 🌎');
});

test('an interrupted response must remain partial', async () => {
  const received: string[] = [];
  await assert.rejects(readCompletion(stream(packet('hi')), t => received.push(t)), /Partial/);
  assert.deepEqual(received, ['hi']);
  await assert.rejects(readCompletion(stream('data: {"error":"oops"}\n\n'), () => {}), /interrupted/);
  await assert.rejects(readCompletion(stream('data: {"choices":[{"delta":{"content":false}}]}\n\n'), () => {}));
});

test('bounded display and cancellation on terminal frame', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); },
    cancel() { cancelled = true; }
  });
  await readCompletion(body, () => {});
  assert.ok(cancelled);
  await assert.rejects(readCompletion(stream('x'.repeat(1024*1024+1),1024*1024+1), () => {}), /display limit/);
});

test('no untrusted error body or header is rendered', () => {
  assert.equal(describe(new Error('api_key=secret')), 'Cannot reach the gateway. Check the service and try again.');
  assert.doesNotMatch(describe(httpProblem(429,'secret')), /secret/);
  assert.match(describe(httpProblem(429,'10')), /10 seconds/);
  assert.equal(secret.safeParse('x\ny').success, false);
  assert.equal(create.safeParse({tenantId:'../unsafe',label:'hi'}).success,false);
  assert.equal(playground.safeParse({apiKey:'ok',collection:'foo/bar',cache:'off',prompt:'x'}).success,false);
});

test('stats preserve a null scorecard and flag invalid reports without discarding usage', () => {
  const shape = { keys: [], tenants: [], stats: {
    requests: 0, cacheHits: 0, fallbacks: 0, p95Ms: null, ttftMs: null, costMicros: 0, savedMicros: 0
  } };
  assert.equal(overview.parse({ ...shape, eval: null }).eval, null);
  assert.equal(overview.parse({ ...shape, eval: { status: 'passed' }}).eval, 'unsupported');
  const values = { recall_at_5: 1, mrr: 0.8, groundedness: 1, citation_accuracy: 0.9 };
  const evalData = { status: 'passed', collection_id:'sample', questions:25,
    generated_at:'2026-12-14T10:05:00+00:00', vector:values, hybrid:values };
  assert.deepEqual(overview.parse({ ...shape, eval: evalData }).eval,evalData);
});
