import { setTimeout as wait } from 'node:timers/promises';
import { configSchema, ProviderError } from './contract.js';
import type { Chunk, Provider, ProviderConfig, ProviderEvent, ProviderInput, Route } from './contract.js';
import { Breaker } from './breaker.js';
import { remoteStream } from './http.js';
import { MockLLMProvider } from './mock.js';

export { estimatePromptTokens, ProviderError } from './contract.js';
export type { Provider, ProviderConfig, ProviderEvent, ProviderInput, Route } from './contract.js';

export function createRouter(config: ProviderConfig, send: typeof fetch = fetch) {
  const cfg = configSchema.parse(config);
  const circuits = {
    openai: new Breaker(cfg.failureThreshold, cfg.cooldownMs),
    groq: new Breaker(cfg.failureThreshold, cfg.cooldownMs),
  };
  const fixture = cfg.mock ? new MockLLMProvider(cfg) : null;

  async function* run(input: ProviderInput): AsyncGenerator<ProviderEvent> {
    if (input.fault && !fixture) throw new ProviderError('rejected');
    const first = input.primary ?? cfg.primary;
    const order: Route[] = [first, first === 'openai' ? 'groq' : 'openai'];
    const total = AbortSignal.timeout(cfg.totalTimeoutMs);
    const lifetime = input.signal ? AbortSignal.any([total, input.signal]) : total;
    let last = new ProviderError('unavailable');
    const abortError = () => new ProviderError(input.signal?.aborted ? 'aborted' : 'timeout');

    for (const route of order) {
      const key = route === 'openai' ? cfg.openaiKey : cfg.groqKey;
      if (!fixture && !key) continue;
      const provider: Provider = fixture ? 'mock-' + route as Provider : route;
      const model = route === 'openai' ? cfg.openaiModel : cfg.groqModel;
      const fallback = route !== first;
      const circuit = circuits[route];

      for (let attempt = 0; attempt <= cfg.retries; attempt++) {
        if (lifetime.aborted) throw abortError();
        const ticket = circuit.acquire();
        if (!ticket) break;
        let outcome: 'neutral' | 'failure' | 'success' = 'neutral';
        let committed = false;
        let done: Extract<Chunk, { type: 'done' }> | undefined;
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), cfg.firstTimeoutMs);
        const signal = AbortSignal.any([lifetime, timeout.signal]);
        try {
          const source = fixture
            ? fixture.stream(input, fallback, signal)
            : remoteStream(route, model, key ?? '', input, signal, send);
          for await (const event of source) {
            signal.throwIfAborted();
            if (event.type === 'done') {
              done = event;
              continue;
            }
            // The first nonempty text event commits both provider and route.
            // A role-only prelude can still be retried safely.
            if (!committed) {
              committed = true;
              clearTimeout(timer);
            }
            yield { ...event, provider, model, fallback };
          }
          if (!committed || !done) throw new ProviderError('protocol');
          outcome = 'success';
        } catch (error) {
          if (input.signal?.aborted) throw new ProviderError('aborted');
          if (error instanceof ProviderError && error.code === 'rejected') throw error;
          outcome = 'failure';
          if (committed) throw new ProviderError('interrupted');
          if (total.aborted) throw new ProviderError('timeout');
          last = timeout.signal.aborted ? new ProviderError('timeout')
            : error instanceof ProviderError ? error : new ProviderError('unavailable');
        } finally {
          clearTimeout(timer);
          circuit.settle(ticket, outcome);
        }
        // Settle before handing out done, even if the reader stops at that event.
        if (outcome === 'success' && done) {
          yield { ...done, provider, model, fallback };
          return;
        }
        if (attempt < cfg.retries && circuit.state() === 'closed') {
          const cap = Math.min(2000, cfg.retryBaseMs * (2 ** attempt));
          const delay = Math.floor(Math.random() * (cap + 1));
          if (delay) {
            try { await wait(delay, undefined, { signal: lifetime }); }
            catch { throw abortError(); }
          }
        }
      }
    }
    if (lifetime.aborted) throw abortError();
    throw last;
  }

  return {
    run,
    states: () => ({ openai: circuits.openai.state(), groq: circuits.groq.state() }),
  };
}
