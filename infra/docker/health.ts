import { db, one, sql, pool } from '../../packages/database/index';
import { redis } from '../../packages/redis/index';
const q = process.argv[2];
const client = redis(true);
try {
  if ((await client.ping()) !== 'PONG') throw Error('redis');
  if (
    q !== 'relay' &&
    !(await one(
      db,
      sql`select 1 from worker_health where queue=${q} and seen>now()-interval '25 seconds'`,
    ))
  )
    throw Error('worker');
  if (q === 'relay') await db.execute(sql`select 1 from outbox limit 1`);
} finally {
  client.disconnect();
  await pool.end();
}
