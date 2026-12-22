import { Redis } from 'ioredis';
import { config, prefix } from '../config/index';
export function connection(consumer = false) {
  const u = config.redis;
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    password: decodeURIComponent(u.password),
    username: decodeURIComponent(u.username) || undefined,
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
    db: Number(u.pathname.slice(1) || 0),
    connectTimeout: 2000,
    maxRetriesPerRequest: consumer ? null : 1,
    enableOfflineQueue: consumer,
    retryStrategy: (n: number) => Math.min(250 * n, 5000),
  };
}
export function redis(consumer = false) {
  const client = new Redis({ ...connection(consumer), ...(consumer ? {} : { commandTimeout: 3000 }) });
  client.on('error', () => {});
  return client;
}
export const channel = prefix + '-cancel';
