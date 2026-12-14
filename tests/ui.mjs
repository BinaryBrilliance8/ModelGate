// Test the actual dashboard and both Next rewrites with no browser dependencies.
// Only the fixture-mode preflight talks directly to the gateway.
import { randomUUID } from 'node:crypto';

class CheckFailed extends Error {}
function check(ok, detail) {
  if (!ok) throw new CheckFailed(detail);
}

function loopback(raw, name) {
  const url = new URL(raw);
  check(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/',
  name + ' must point to a loopback HTTP origin.');
  return url.origin;
}

let phase = 'configuration';
const admin = process.env.ADMIN_TOKEN;
const demo = process.env.DEMO_API_KEY;
const chatPath = '/v1/chat/completions';

async function request(origin, path, expected, { key, data, method = data ? 'POST' : 'GET', headers } = {}) {
  const response = await fetch(origin + path, {
    method, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: {
      ...(key ? {Authorization: 'Bearer ' + key} : {}),
      ...(data ? {'Content-Type': 'application/json'} : {}),
      ...headers,
    },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (response.status !== expected) {
    await response.body?.cancel().catch(() => undefined);
    throw new CheckFailed(phase + ' expected HTTP ' + expected + ', got ' + response.status);
  }
  return response;
}

function checkSecrets(text, extra) {
  for (const value of [admin, demo, extra]) {
    if (value) check(!text.includes(value), phase + ' exposed a full credential.');
  }
}

async function overview(origin, newKey) {
  const response = await request(origin, '/admin/overview', 200, {key:admin});
  const text = await response.text();
  checkSecrets(text, newKey);
  const body = JSON.parse(text);
  check(Array.isArray(body.tenants) && body.tenants.some(row => row.id === 'demo'),
    'Demo tenant missing from proxied overview.');
  check(Array.isArray(body.keys) && body.keys.every(k => !('hash' in k) && !('key' in k)),
    'Expected a sanitized key list in proxied overview.');
  check(Number.isInteger(body.stats?.requests) && 'eval' in body, 'Overview metrics or evaluation field missing.');
  return body;
}

async function chat(origin, key, prompt, status = 200) {
  const response = await request(origin, chatPath, status, {
    key, headers: {'X-Cache-Mode':'exact','Accept':'text/event-stream'},
    data: {model:'auto', temperature:0, stream:true, messages:[{role:'user', content:prompt}]},
  });
  if (status === 401) {
    check((await response.json()).error?.code === 'invalid_key', 'Expected the revoked-key authentication error.');
    return;
  }
  check(response.headers.get('content-type')?.includes('text/event-stream'), phase + ' did not return SSE.');
  check(['mock-groq', 'mock-openai'].includes(response.headers.get('x-provider')),
    'Provider metadata missing from the proxied stream.');
  const text = (await response.text()).replaceAll('\r\n','\n');
  checkSecrets(text, key);
  const packets = text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  check(packets.pop() === '[DONE]', 'Missing SSE terminal marker.');
  let output = '';
  let stopped = false;
  for (const raw of packets) {
    const frame = JSON.parse(raw);
    check(!frame.error && frame.object === 'chat.completion.chunk', 'Proxied SSE delivered an invalid frame.');
    const delta = frame.choices[0];
    if (delta?.delta.content) output += delta.delta.content;
    if (delta?.finish_reason === 'stop') stopped = true;
  }
  check(stopped && output === 'Mock response: ' + prompt, phase + ' failed to reconstruct the fixture reply.');
  return response.headers.get('x-cache');
}

async function main() {
  const host = loopback(process.env.DASHBOARD_URL || 'http://127.0.0.1:3088','DASHBOARD_URL');
  const gateway = loopback(process.env.BASE_URL || 'http://127.0.0.1:8088','BASE_URL');
  check(admin && demo && admin !== demo, 'Set distinct ADMIN_TOKEN and DEMO_API_KEY fixture variables.');
  phase = 'fixture guard';
  const health = await (await request(gateway,'/healthz',200)).json();
  check(health.ok && health.mock === true, 'Refusing inference outside the local mock stack.');

  phase = 'dashboard health';
  check((await (await request(host,'/api/health',200)).json()).ok === true, 'Dashboard is unhealthy.');
  phase = 'dashboard HTML';
  const page = await (await request(host,'/',200)).text();
  checkSecrets(page);
  const rendered = page.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  for (const marker of ['ModelGate', 'Overview', 'API keys', 'Playground', 'Tenant API key', 'Ready for a request', 'Run request']) {
    check(rendered.includes(marker), 'Missing server-rendered control ' + marker);
  }

  phase = 'admin rewrite and access control';
  await (await request(host, '/admin/overview',403,{key:demo})).body?.cancel();
  await overview(host);
  const id = randomUUID();
  const prompt = 'ModelGate UI check ' + id;
  phase = 'tenant playground request';
  check(await chat(host, demo, prompt) === 'MISS', 'A unique prompt should miss the exact cache.');

  const label = 'ui-' + id;
  phase = 'test credential creation';
  const issued = await (await request(host, '/admin/keys',201,{
    key:admin, data:{tenantId:'demo',label},
  })).json();
  check(typeof issued.key === 'string' && issued.key.startsWith('mg_') && issued.key !== demo,
    'Issuance returned no distinct tenant credential.');
  phase = 'new credential lookup';
  const record = (await overview(host, issued.key)).keys.find(k =>
    k.label === label && k.tenantId === 'demo' && issued.key.startsWith(k.prefix));
  check(record && record.revokedAt === null && /^[0-9a-f-]{36}$/.test(record.id),
    'Issued credential missing, already revoked, or invalid in admin key list.');
  try {
    phase = 'active credential against cached prompt';
    check(await chat(host, issued.key, prompt) === 'HIT', 'Fresh tenant key did not retrieve its tenant cache entry.');
  } finally {
    const prior = phase;
    phase = 'credential revocation';
    const response = await request(host, '/admin/keys/' + record.id, 200, {key:admin,method:'DELETE'});
    check((await response.json()).revoked === true, 'Admin DELETE did not confirm revocation.');
    phase = prior;
  }

  phase = 'revoked credential against the same cached prompt';
  await chat(host, issued.key, prompt, 401);
  phase = 'persisted revocation';
  const updated = (await overview(host, issued.key)).keys.find(k => k.id === record.id);
  check(updated && Number.isFinite(Date.parse(updated.revokedAt)), 'Admin list did not persist revocation.');
  phase = 'original tenant credential after revocation';
  check(await chat(host, demo, prompt) === 'HIT', 'Revoking one key disrupted the original tenant credential.');
  console.log(JSON.stringify({
    status:'passed', dashboardHealth:true, serverRendered:true,
    adminRewrite:true, streamingRewrite:true, tenantCacheHit:true,
    activeKeyAccepted:true, revokedKeyHttp:401, originalKeyStillWorks:true,
  }));
}

main().catch(err => {
  // Never print raw JSON, credentials, headers or exception bodies from fetch.
  console.error(err instanceof CheckFailed ? err.message : 'Dashboard verification failed during ' + phase + '.');
  process.exitCode = 1;
});
