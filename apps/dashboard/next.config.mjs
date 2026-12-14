import { z } from 'zod';

const endpoint = new URL(z.string().url().parse(process.env.GATEWAY_URL || 'http://gateway:8080'));
if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.pathname !== '/' ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  throw new Error('GATEWAY_URL must be an HTTP(S) origin without credentials.');
}
const config = {
  output: 'standalone',
  poweredByHeader: false,
  serverExternalPackages: ['pino'],
  async rewrites() {
    return ['admin', 'v1'].map(name => ({
      source: '/' + name + '/:path*',
      destination: endpoint.origin + '/' + name + '/:path*'
    }));
  },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' }
      ]
    }, ...['admin', 'v1'].map(name => ({
      source: '/' + name + '/:path*', headers: [{ key: 'Cache-Control', value: 'no-store' }]
    }))];
  }
};

export default config;
