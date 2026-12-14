import pino from 'pino';

const logger = pino({ name: 'modelgate-dashboard', base: undefined });
export const dynamic = 'force-dynamic';

export function GET() {
  logger.debug({ event: 'health' });
  return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
}
