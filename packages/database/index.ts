import { drizzle } from 'drizzle-orm/node-postgres';
import { sql, type SQL } from 'drizzle-orm';
import { Pool } from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config/index';
export { sql, randomUUID };
export const pool = new Pool({
  connectionString: config.url,
  max: 12,
  connectionTimeoutMillis: 5000,
  options:
    '-c search_path=pilot,public -c lock_timeout=8000 -c idle_in_transaction_session_timeout=15000',
});
pool.on('error', () => console.error('postgres.connection_error'));
export const db = drizzle(pool);
export type Tx = Pick<typeof db, 'execute'>;
export type Row = Record<string, any>;
export async function all<T = Row>(tx: Tx, q: SQL) {
  return (await tx.execute(q)).rows as T[];
}
export async function one<T = Row>(tx: Tx, q: SQL) {
  return (await all<T>(tx, q))[0];
}
export const json = (value: unknown) => sql`${JSON.stringify(value)}::jsonb`;
export function hash(data: unknown) {
  return createHash('sha256')
    .update(
      Buffer.isBuffer(data)
        ? data
        : JSON.stringify(data, (_k, v) =>
            v && typeof v === 'object' && !Array.isArray(v)
              ? Object.fromEntries(
                  Object.keys(v)
                    .sort()
                    .map((k) => [k, v[k]]),
                )
              : v,
          ),
    )
    .digest('hex');
}
export async function mutex(tx: Tx, value: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${value},0))`);
}
