import type { NextConfig } from 'next';
const config: NextConfig = {
  devIndicators: false,
  basePath: process.env.NEXT_PUBLIC_PILOT_BASE || '',
  experimental: { proxyClientMaxBodySize: '66mb', cpus: 2 },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: (process.env.API_ORIGIN || 'http://127.0.0.1:3411') + '/api/:path*',
      },
    ];
  },
};
export default config;
