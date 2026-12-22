import { setTimeout as wait } from 'node:timers/promises';
import { Relay } from '../../packages/queue/index';
import { config } from '../../packages/config/index';
import { pool } from '../../packages/database/index';
const relay = new Relay();
let stopping = false,
  last = 0;
for (const s of ['SIGINT', 'SIGTERM'] as const)
  process.on(s, () => {
    stopping = true;
  });
while (!stopping) {
  try {
    if (Date.now() - last > 2500) {
      await relay.prepare();
      await relay.reconcile();
      last = Date.now();
    }
    if (!(await relay.send())) await wait(config.poll);
  } catch {
    console.warn('relay.unavailable');
    await wait(1000);
  }
}
await relay.close();
await pool.end();
