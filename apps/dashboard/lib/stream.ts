import { packet } from './contracts';

export class RequestProblem extends Error {}

const tooLarge = 1024 * 1024;

// The browser receives arbitrary UTF-8 chunks, not complete tokens or lines.
// Only [DONE] commits success. An interrupted stream must remain visibly partial.
export async function readCompletion(
  body: ReadableStream<Uint8Array>,
  receive: (text: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > tooLarge) throw new RequestProblem('Stream exceeded the 1 MiB display limit.');
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll('\r\n', '\n');
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const raw = block.split('\n').filter(s => s.startsWith('data:'))
          .map(s => s.slice(5).trimStart()).join('\n');
        if (raw.trim() === '[DONE]') return;
        if (raw) {
          const item = packet.safeParse(JSON.parse(raw) as unknown);
          if (!item.success) throw new RequestProblem('Gateway interrupted the stream.');
          const content = item.data.choices[0]?.delta?.content;
          if (content) receive(content);
        }
        end = buffer.indexOf('\n\n');
      }
    }
    throw new RequestProblem('Stream ended before confirmation. Partial output only.');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
