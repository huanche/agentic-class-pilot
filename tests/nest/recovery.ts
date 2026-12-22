// Dedicated local fault lab. Never stops a user-supplied Redis or touches a shared database.
import 'dotenv/config';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { Pool } from 'pg';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
const url = new URL(process.env.DATABASE_URL!);
assert.equal(process.env.PILOT_ENV, 'dev');
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.port, '55439');
assert.equal(process.env.MODEL_PROVIDER, 'mock');
const stamp = randomBytes(6).toString('hex'),
  dir = '/tmp/pilot-lab-' + stamp,
  port = 56433;
const check = net.createServer();
check.listen(port, '127.0.0.1');
await once(check, 'listening');
check.close();
const admin = new Pool({ connectionString: url.href });
await admin.query('CREATE DATABASE lab_' + stamp);
await admin.end();
url.pathname = '/lab_' + stamp;
const pass = randomBytes(24).toString('hex');
Object.assign(process.env, {
  PILOT_ENV: 'test',
  MODEL_PROVIDER: 'mock',
  DATABASE_URL: url.href,
  API_PORT: '3413',
  TEST_BASE: 'http://127.0.0.1:3413/api',
  REDIS_URL: 'redis://:' + pass + '@127.0.0.1:' + port,
  RELAY_MS: '90',
  LEASE_MS: '4000',
  STORAGE_ROOT: '.runtime/lab-' + stamp,
});
const { Client, root } = await import('./client');
const { db, pool, one, sql } = await import('../../packages/database/index');
const { producers, jobId } = await import('../../packages/queue/index');
const { Redis } = await import('ioredis');
const migration = spawnSync(process.execPath, ['--import', 'tsx', 'infra/migrations/run.ts'], {
  windowsHide: true,
  stdio: 'inherit',
});
assert.equal(migration.status, 0);
const workers: ChildProcess[] = [];
function start(app: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/' + app + '/main.ts'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  workers.push(child);
  return child;
}
async function stop(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) {
    const done = once(child, 'exit');
    child.kill('SIGKILL');
    await done;
  }
}
async function until<T>(fn: () => Promise<T>, check: (x: T) => boolean, ms = 25000) {
  const s = Date.now();
  let x;
  while (Date.now() - s < ms) {
    try {
      x = await fn();
      if (check(x)) return x;
    } catch {}
    await wait(130);
  }
  throw Error('timeout: ' + JSON.stringify(x)?.slice(0, 240));
}
const report: string[] = [];
function passCase(name: string) {
  console.log('PASS', name);
  report.push(name);
}
function wsl(script: string, input?: string) {
  const result = spawnSync('wsl.exe', ['-d', 'PilotNestLocal', '--', 'sh', '-c', script], {
    input,
    windowsHide: true,
  });
  assert.equal(result.status, 0, 'local WSL failure ' + result.stderr?.toString().slice(-130));
}
function openRedis() {
  wsl('cd ' + dir + ' && /opt/pilot/usr/bin/redis-server ./redis.conf');
}
const conn = new Redis(process.env.REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 1 });
conn.on('error', () => {});
async function halt() {
  const client = new Redis(process.env.REDIS_URL!, {
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  client.on('error', () => {});
  try {
    await client.shutdown('SAVE');
  } catch {
  } finally {
    client.disconnect();
  }
}
const teacher = new Client();
let api = start('api');
const waitApi = () =>
  until(
    () => fetch(root + '/health'),
    (r) => r.ok,
  );
const status = (id: string, name: string) =>
  until(
    () => one(db, sql`select id,status,execution_version from task where id=${id}`),
    (r) => r?.status === name,
  );
let queues: ReturnType<typeof producers> | undefined;
try {
  wsl(
    'umask 077; mkdir -p ' + dir + '; cat > ' + dir + '/redis.conf',
    'bind 127.0.0.1\nport ' +
      port +
      '\ndir ' +
      dir +
      '\nrequirepass ' +
      pass +
      '\nmaxmemory-policy noeviction\nappendonly yes\nappendfsync everysec\ndaemonize yes\nlogfile ' +
      dir +
      '/log\n',
  );
  await waitApi();
  await teacher.login();
  const { input } = await teacher.draft();
  const relay = start('relay');
  const key = randomUUID(),
    job = await teacher.call('/tasks', input, key);
  await wait(1500);
  await status(job.id, 'pending_dispatch');
  assert.equal(
    (await one(db, sql`select count(*) n from outbox where task_id=${job.id} and sent_at is null`)).n,
    '1',
  );
  passCase('Redis offline → durable pending_dispatch');
  await stop(api);
  api = start('api');
  await waitApi();
  assert.equal((await teacher.call('/tasks', input, key)).id, job.id);
  passCase('API restart + duplicate request');
  openRedis();
  await status(job.id, 'queued');
  passCase('automatic dispatch after Redis recovery');
  queues = producers();
  const q = queues.courseware;
  await q.waitUntilReady();
  const jid = job.id + '-v1';
  await until(
    () => q.getJobState(jid),
    (x) => x === 'prioritized',
  );
  await stop(relay);
  await db.transaction(async (tx) => {
    await tx.execute(sql`update task set status='pending_dispatch' where id=${job.id}`);
    await tx.execute(sql`update outbox set sent_at=null where task_id=${job.id}`);
  });
  start('relay');
  await status(job.id, 'queued');
  assert.equal(await q.getPrioritizedCount(), 1);
  passCase('lost enqueue ack and duplicate outbox');
  await q.remove(jid);
  await until(
    () => one(db, sql`select execution_version,status from task where id=${job.id}`),
    (r) => r.execution_version === 2 && r.status === 'queued',
  );
  passCase('missing Redis job reconciled');
  const blocker = await pool.connect();
  await blocker.query('begin');
  await blocker.query('lock table pilot.material in access exclusive mode');
  const worker = start('generation-worker');
  await status(job.id, 'running');
  await stop(worker);
  await blocker.query('rollback');
  blocker.release();
  await halt();
  await wait(750);
  openRedis();
  start('generation-worker');
  await status(job.id, 'waiting_approval');
  passCase('kill -9 Worker + Redis restart mid-flight');
  const recovered = await one(db, sql`select * from task where id=${job.id}`);
  await q.add(
    'outline',
    { id: job.id, version: recovered.execution_version },
    { jobId: 'late-ack-' + stamp },
  );
  await until(
    () => q.getJobState('late-ack-' + stamp),
    (s) => s === 'completed',
  );
  assert.equal(
    (
      await one(
        db,
        sql`select count(*) n from event where task_id=${job.id} and data->>'status'='waiting_approval'`,
      )
    ).n,
    '1',
  );
  const done = await q.getJob(jobId(recovered as any));
  await done?.remove();
  assert.equal((await teacher.call('/tasks', input, key)).id, job.id);
  passCase('post-commit duplicate and deduplication after job removal');
  const stream = await teacher.follow(job.id);
  const events = [...stream.matchAll(/^id: (\d+)/gm)];
  assert.ok(events.length >= 3);
  const res = await fetch(root + '/tasks/' + job.id + '/events', {
    headers: { cookie: teacher.cookie, 'last-event-id': events.at(-2)![1] },
    signal: AbortSignal.timeout(6000),
  });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let chunk = '';
  while (!chunk.includes('waiting_approval')) chunk += (await reader.read()).value;
  assert.ok(!chunk.includes('id: ' + events.at(-2)![1] + '\n'));
  await reader.cancel();
  passCase('SSE Last-Event-ID replay');
  await q.pause();
  const second = await teacher.call('/tasks', input, randomUUID());
  await status(second.id, 'queued');
  const lock = await pool.connect();
  await lock.query('begin');
  await lock.query('lock table pilot.material in access exclusive mode');
  await q.resume();
  await status(second.id, 'running');
  await teacher.call('/tasks/' + second.id + '/cancel', {});
  await lock.query('rollback');
  lock.release();
  await status(second.id, 'cancelled');
  assert.equal((await teacher.call('/drafts/' + second.resourceId)).outline, null);
  passCase('cancel fences late worker result');
  await teacher.call('/tasks/' + second.id + '/retry', {});
  await status(second.id, 'waiting_approval');
  passCase('manual retry with fresh execution version');
  const stale = await teacher.call('/tasks', input, randomUUID());
  await db.execute(sql`update draft set revision=revision+1 where id=${stale.resourceId}`);
  await status(stale.id, 'cancelled');
  passCase('resource revision fence');
  const before = await one(db, sql`select count(*) n from draft`);
  await db.execute(sql.raw('alter table outbox add constraint reject_test check (version<0) not valid'));
  const bad = await teacher.raw('/tasks', input, randomUUID());
  assert.equal(bad.status, 503);
  assert.equal((await one(db, sql`select count(*) n from draft`)).n, before.n);
  passCase('outbox write failure rolls back entire draft');
  await db.execute(sql.raw('alter table outbox drop constraint reject_test'));
  await writeFile('docs/testing/recovery.json', JSON.stringify(report, null, 2));
} finally {
  await Promise.all(workers.map(stop));
  if (queues) await Promise.all(Object.values(queues).map((q) => q.close()));
  conn.disconnect();
  await halt();
  await pool.end();
}
