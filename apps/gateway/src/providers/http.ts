import { z } from 'zod';
import { messagesFor, ProviderError } from './contract.js';
import type { Chunk, FinishReason, ProviderInput, Route } from './contract.js';

const endpoints: Record<Route, string> = {
  openai: 'https://api.openai.com/v1/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
};
const tokens = z.number().int().nonnegative().max(100_000_000);
const usage = z.object({ prompt_tokens: tokens, completion_tokens: tokens });
const frame = z.object({
  choices: z.array(z.object({
    index: z.literal(0).optional(),
    delta: z.object({
      role: z.literal('assistant').optional(),
      content: z.string().nullish(),
      refusal: z.null().optional(),
    }).strict(),
    finish_reason: z.enum(['stop', 'length', 'content_filter']).nullish(),
  })).max(1),
  usage: usage.nullish(),
  x_groq: z.object({ usage: usage.nullish() }).optional(),
  error: z.never().optional(),
});

// Network chunks may split a UTF-8 code point or contain several SSE events.
// Treat comments as keepalives and join multi-line data per the SSE format.
async function* dataEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let line = '';
  let data: string[] = [];
  let eof = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        eof = true;
        line += decoder.decode();
        if (line.trim() || data.length) throw new ProviderError('protocol');
        return;
      }
      bytes += next.value.byteLength;
      if (bytes > 1_048_576) throw new ProviderError('protocol');
      const parts = decoder.decode(next.value, { stream: true }).split('\n');
      parts[0] = line + parts[0];
      line = parts.pop() ?? '';
      for (const value of parts) {
        const row = value.endsWith('\r') ? value.slice(0, -1) : value;
        if (row === '') {
          if (data.length > 0) yield data.join('\n');
          data = [];
        } else if (row.startsWith('data:')) {
          data.push(row.slice(5).replace(/^ /, ''));
        } else if (!/^(?::|event:|id:|retry:)/.test(row)) {
          throw new ProviderError('protocol');
        }
      }
    }
  } finally {
    if (!eof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function* remoteStream(
  route: Route, model: string, key: string, input: ProviderInput, signal: AbortSignal, send: typeof fetch,
): AsyncGenerator<Chunk> {
  const response = await send(endpoints[route], {
    method: 'POST', signal, redirect: 'error',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({
      model, messages: messagesFor(input), temperature: input.temperature ?? 0,
      max_completion_tokens: input.maxTokens, stream: true,
      ...(route === 'openai' ? { stream_options: { include_usage: true } } : {}),
    }),
  });
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (response.status !== 200 || !response.body || mime !== 'text/event-stream') {
    await response.body?.cancel().catch(() => undefined);
    // Never expose provider diagnostics, prompt text, or API credentials.
    if ([400, 413, 422].includes(response.status)) throw new ProviderError('rejected');
    throw new ProviderError(response.status === 200 ? 'protocol' : 'unavailable');
  }
  let finished: FinishReason | null = null;
  let ended = false;
  let counts: z.infer<typeof usage> | null = null;
  for await (const value of dataEvents(response.body)) {
    if (ended) throw new ProviderError('protocol');
    if (value.trim() === '[DONE]') {
      ended = true;
      continue; // consume through HTTP EOF for connection reuse and trailer validation
    }
    let payload: unknown;
    try { payload = JSON.parse(value); } catch { throw new ProviderError('protocol'); }
    const decoded = frame.safeParse(payload);
    if (!decoded.success) throw new ProviderError('protocol');
    const event = decoded.data;
    const metering = event.usage ?? event.x_groq?.usage;
    if (metering) counts = metering;
    const choice = event.choices[0];
    if (choice) {
      if (finished) throw new ProviderError('protocol');
      if (choice.finish_reason) finished = choice.finish_reason;
      if (choice.delta.content) yield { type: 'text', text: choice.delta.content };
    } else if (!metering) throw new ProviderError('protocol');
  }
  if (!ended || !finished) throw new ProviderError('protocol');
  yield {
    type: 'done', finishReason: finished,
    usage: counts ? { promptTokens: counts.prompt_tokens, completionTokens: counts.completion_tokens } : null,
  };
}
