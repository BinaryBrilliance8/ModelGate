import { z } from 'zod';
import { create, issued, keyId, overview, playground, responseInfo, revoked, secret, type Info } from './contracts';
import { readCompletion, RequestProblem } from './stream';

export function describe(error: unknown): string {
  // Do not surface provider bodies, validation inputs or bearer headers.
  if (error instanceof RequestProblem) return error.message;
  if (error instanceof DOMException && error.name === 'AbortError') return 'Stopped by user.';
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'Gateway deadline exceeded.';
  if (error instanceof z.ZodError) return 'Unexpected data format. Check the gateway version.';
  if (error instanceof SyntaxError) return 'Invalid JSON in gateway response.';
  return 'Cannot reach the gateway. Check the service and try again.';
}

export function httpProblem(status: number, retry: string | null): RequestProblem {
  const seconds = z.string().regex(/^\d{1,6}$/).safeParse(retry);
  if (status === 429) return new RequestProblem(seconds.success
    ? 'Rate limit reached. Retry after ' + seconds.data + ' seconds.' : 'Rate limit reached. Try again later.');
  const errors: Record<number, string> = {
    400:'The gateway rejected these parameters.', 401:'Credential rejected. Check the key and its scope.',
    402:'The tenant budget is exhausted.', 403:'This key does not have access.', 404:'Requested resource unavailable.',
    409:'The record changed. Refresh before retrying.', 413:'Prompt too large for this gateway.',
    503:'Service unavailable. Check the gateway dependencies.', 504:'The upstream model timed out.'
  };
  return new RequestProblem(errors[status] ?? 'Gateway returned HTTP ' + status + '.');
}

async function send(path: string, bearer: string, signal: AbortSignal, init: RequestInit = {}) {
  const response = await fetch(path, {
    ...init, signal, cache: 'no-store', redirect: 'error', credentials: 'omit',
    headers: { ...init.headers, Authorization: 'Bearer ' + secret.parse(bearer) }
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw httpProblem(response.status, response.headers.get('retry-after'));
  }
  return response;
}

export async function loadOverview(admin: string, signal: AbortSignal) {
  const res = await send('/admin/overview', admin, signal);
  return overview.parse(await res.json());
}

export async function issue(admin: string, tenantId: string, label: string, signal: AbortSignal) {
  const args = create.safeParse({ tenantId, label });
  if (!args.success) throw new RequestProblem('Select a tenant and enter a label up to 48 characters.');
  const res = await send('/admin/keys', admin, signal, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args.data)
  });
  return issued.parse(await res.json()).key;
}

export async function revoke(admin: string, id: string, signal: AbortSignal) {
  const res = await send('/admin/keys/' + keyId.parse(id), admin, signal, { method: 'DELETE' });
  revoked.parse(await res.json());
}

export async function complete(
  input: z.input<typeof playground>,
  signal: AbortSignal,
  onInfo: (info: Info) => void,
  onToken: (text: string) => void
) {
  const args = playground.safeParse(input);
  if (!args.success) throw new RequestProblem('Check the API key, prompt and optional collection ID.');
  const { apiKey, prompt, cache, collection } = args.data;
  const res = await send('/v1/chat/completions', apiKey, signal, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', Accept: 'text/event-stream', 'X-Cache-Mode': cache
    },
    body: JSON.stringify({
      model: 'auto', stream: true, temperature: 0,
      messages: [{ role: 'user', content: prompt }],
      ...(collection && { rag_collection_id: collection })
    })
  });
  if (!res.body || !res.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    throw new RequestProblem('Expected a streaming response.');
  }
  onInfo(responseInfo.parse({ provider: res.headers.get('x-provider'), cache: res.headers.get('x-cache') }));
  await readCompletion(res.body, onToken);
}
