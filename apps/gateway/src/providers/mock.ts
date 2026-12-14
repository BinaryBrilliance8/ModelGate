import { setTimeout as wait } from 'node:timers/promises';
import { estimatePromptTokens, ProviderError } from './contract.js';
import type { Chunk, ProviderInput, Settings } from './contract.js';

// This adapter is selected only by server configuration. No request can
// switch real traffic to the fixture or inject faults in a paid endpoint.
export class MockLLMProvider {
  constructor(private readonly cfg: Settings) {}

  async *stream(input: ProviderInput, fallback: boolean, signal: AbortSignal): AsyncGenerator<Chunk> {
    const { fault } = input;
    const stall = !fallback && fault === 'timeout';
    const delay = stall ? this.cfg.firstTimeoutMs + 5 : this.cfg.mockLatencyMs;
    if (delay) await wait(delay, undefined, { signal });
    signal.throwIfAborted();
    if (fault === 'all' || (!fallback && fault === 'primary')) throw new ProviderError('unavailable');
    const passage = input.evidence?.[0];
    const text = passage
      ? '[' + passage.id + '] ' + passage.text
      : 'Mock response: ' + (input.messages.at(-1)?.content ?? '');
    const words = text.match(/\s*\S+\s*/gu) ?? [];
    let count = 0;
    for (const word of words) {
      if (count >= input.maxTokens) break;
      if (count && this.cfg.mockTokenDelayMs) await wait(this.cfg.mockTokenDelayMs, undefined, { signal });
      signal.throwIfAborted();
      count++;
      yield { type: 'text', text: word };
      if (fault === 'cut') throw new ProviderError('protocol');
    }
    yield {
      type: 'done', finishReason: count < words.length ? 'length' : 'stop',
      usage: { promptTokens: estimatePromptTokens(input), completionTokens: count },
    };
  }
}
