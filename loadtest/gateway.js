import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// No credentials are embedded in the script, summaries, or metric tags.
const base = (__ENV.BASE_URL || 'http://gateway:8080').replace(/\/$/, '');
const out = __ENV.OUT || '/reports/load.json';
const headers = {
  Authorization: 'Bearer ' + __ENV.API_KEY,
  'Content-Type': 'application/json',
  'X-Cache-Mode': 'exact',
};
const requests = new Counter('gateway_requests');
const errors = new Rate('gateway_error_rate');
const hits = new Rate('gateway_hit_rate');
const overhead = new Trend('proxy_overhead_ms', true);
const hitTime = new Trend('hit_http_ms', true);
const missTime = new Trend('miss_http_ms', true);

export const options = {
  scenarios: {
    steady: { executor: 'constant-vus', vus: 16, duration: '20s', gracefulStop: '15s' },
  },
  thresholds: {
    gateway_requests: ['count>=200'],
    gateway_error_rate: ['rate==0'],
    gateway_hit_rate: ['rate==0.5'],
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
  },
  summaryTrendStats: ['count', 'med', 'p(95)', 'p(99)', 'max'],
};

function request(content, name) {
  return http.post(base + '/v1/chat/completions', JSON.stringify({
    model: 'auto', temperature: 0, stream: false, max_tokens: 64,
    messages: [{ role: 'user', content }],
  }), { headers, redirects: 0, timeout: '6s', tags: { name } });
}

function matches(response, prompt, cache) {
  if (response.status !== 200 || response.headers['X-Provider'] !== 'mock-openai' ||
      response.headers['X-Cache'] !== cache) return false;
  try {
    return response.json().choices[0].message.content === 'Mock response: ' + prompt;
  } catch {
    return false;
  }
}

export function setup() {
  if (!/^http:\/\/(?:localhost|127\.0\.0\.1|gateway)(?::\d{1,5})?$/.test(base) ||
      !__ENV.API_KEY || (__ENV.MOCK_LLM && __ENV.MOCK_LLM !== 'true')) {
    throw new Error('Use the local fixture gateway with API_KEY and MOCK_LLM=true');
  }
  const health = http.get(base + '/healthz', { redirects: 0, timeout: '5s' });
  if (health.status !== 200 || health.json().ok !== true || health.json().mock !== true) {
    throw new Error('Refusing to load test without confirmed server-side mock mode');
  }
  // Fresh namespace prevents previous trials from turning cold samples into hits.
  const prefix = 'trial-' + Date.now().toString(36);
  const hot = prefix + ' hot';
  if (!matches(request(hot, 'prime'), hot, 'MISS')) throw new Error('Failed to prime a new mock entry');
  if (!matches(request(hot, 'verify'), hot, 'HIT')) throw new Error('Exact cache unavailable');
  return { prefix, hot };
}

function measure(prompt, repeat) {
  const response = request(prompt, repeat ? 'repeat' : 'unique');
  const hit = response.headers['X-Cache'] === 'HIT';
  const raw = response.headers['X-Proxy-Overhead-Ms'];
  const elapsed = Number(raw);
  const valid = matches(response, prompt, repeat ? 'HIT' : 'MISS') &&
    (hit || (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(elapsed) && elapsed >= 0));
  requests.add(1);
  errors.add(!valid);
  hits.add(hit);
  check(response, { 'mock response, cache decision and timing are correct': () => valid });
  if (valid && hit) hitTime.add(response.timings.duration);
  if (valid && !hit) {
    missTime.add(response.timings.duration);
    overhead.add(elapsed);
  }
}

export default function (trial) {
  // Two sequential requests per iteration. Alternate order to avoid synchronized waves.
  const cold = trial.prefix + ' unique ' + __VU + '-' + __ITER;
  const hotFirst = (__VU + __ITER) % 2 === 0;
  measure(hotFirst ? trial.hot : cold, hotFirst);
  measure(hotFirst ? cold : trial.hot, !hotFirst);
}

export function handleSummary(data) {
  const metrics = {};
  for (const name of ['gateway_requests', 'gateway_error_rate', 'gateway_hit_rate',
    'proxy_overhead_ms', 'hit_http_ms', 'miss_http_ms', 'http_req_failed', 'checks', 'iterations']) {
    metrics[name] = data.metrics[name]?.values || null;
  }
  const result = {
    scenario: 'steady', virtualUsers: 16, targetSeconds: 20, mock: true, cache: 'exact',
    runDurationMs: data.state.testRunDurationMs, metrics,
  };
  const json = JSON.stringify(result, null, 2) + '\n';
  return { [out]: json, stdout: json };
}
