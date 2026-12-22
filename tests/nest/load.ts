import { Client, root } from './client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { db, one, sql, all, pool, hash } from '../../packages/database/index';
import { profile, config } from '../../packages/config/index';
import { redis } from '../../packages/redis/index';
assert.notEqual(profile, 'production');
assert.equal(config.provider, 'mock');
assert.equal(new URL(config.url).hostname, '127.0.0.1');
assert.equal((await (await fetch(root + '/health')).json()).model, 'mock');
const teacher = new Client(),
  u = await teacher.login();
const { c, input } = await teacher.draft('AI 课件', '函数调用示例');
const outline = await teacher.call('/tasks', input, randomUUID());
const path = '/drafts/' + outline.resourceId;
const d = await teacher.poll(outline.resourceId, (d) => d.outline);
await teacher.call(path + '/approve', { revision: 1, lines: d.outline });
await teacher.call(path + '/render', {});
await teacher.poll(outline.resourceId, (d) => d.pages[0].video_id);
const pub = await teacher.call(path + '/publish', { revision: 1 });
const tc = await teacher.call('/agent/sessions', { courseId: c.id });
const users: { client: Client; id: string }[] = [];
for (let i = 0; i < 200; i++) {
  const client = new Client(),
    token = randomUUID(),
    id = randomUUID();
  client.cookie = 'pilot_sid=' + token;
  await db.transaction(async (tx) => {
    const student = await one(
      tx,
      sql`insert into account(tenant,email,passwd,role)values(${u.tenant},${randomUUID() + '@load.invalid'},'disabled','student') returning id`,
    );
    await tx.execute(sql`insert into member values(${c.id},${student.id})`);
    await tx.execute(
      sql`insert into login_session values(${hash(token)},${student.id},now()+interval '1 hour')`,
    );
    await tx.execute(
      sql`insert into conversation(id,user_id,course_id,publication_id)values(${id},${student.id},${c.id},${pub.publicationId})`,
    );
  });
  users.push({ client, id });
}
let teacherRevision = 0;
const client = redis(true);
const results: any[] = [];
const quantile = (arr: number[], percent = 0.95) =>
  Math.round(arr.sort((a, b) => a - b)[Math.ceil(percent * arr.length) - 1]);
const mem = async () => Number((await client.info('memory')).match(/used_memory:(\d+)/)?.[1] || 0);
try {
  for (const count of [10, 30, 50, 100, 200]) {
    const batch = users.slice(200 - count);
    const start = performance.now();
    const ack: number[] = [],
      finish: number[] = [];
    const begin = await mem();
    let peak = begin;
    const send = async (
      { client, id }: { client: Client; id: string },
      revision: number,
      isTeacher = false,
    ) => {
      const begin = performance.now();
      const job = await client.call(
        '/agent/sessions/' + id + '/messages',
        { revision, text: '请讲解函数调用。' },
        randomUUID(),
      );
      if (!isTeacher) ack.push(performance.now() - begin);
      const stream = await client.follow(job.id);
      assert.match(stream, /succeeded/);
      if (!isTeacher) finish.push(performance.now() - begin);
      return job.id;
    };
    const stats: { cpu: number; rss: number }[] = [];
    const sample = async () => {
      const snapshot = await one(
        db,
        sql`select sum(rss)::float rss,sum(cpu)::float cpu from worker_health where queue='student-agent' and seen>now()-interval '10 seconds'`,
      );
      stats.push(snapshot as any);
      peak = Math.max(peak, await mem());
    };
    const tick = setInterval(() => void sample().catch(() => {}), 350);
    const jobs = await Promise.allSettled([
      send({ client: teacher, id: tc.id }, teacherRevision++, true),
      ...batch.map((b) => send(b, 0)),
    ]);
    const elapsed = performance.now() - start;
    clearInterval(tick);
    await sample();
    const ids = jobs.slice(1).flatMap((j) => (j.status === 'fulfilled' ? [j.value] : []));
    const rows = await all(
      db,
      sql`select extract(epoch from started_at-created_at)*1000 delay,extract(epoch from finished_at-started_at)*1000 execution from task where id in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)::uuid)`,
    );
    const record = {
      students: count,
      teacherOk: jobs[0].status === 'fulfilled',
      failed: count - ids.length,
      ackP95ms: quantile(ack),
      finishP95ms: quantile(finish),
      queueP95ms: quantile(rows.map((x) => +x.delay)),
      executionP95ms: quantile(rows.map((x) => +x.execution)),
      wallMs: Math.round(elapsed),
      workerRssMiB: Math.round(Math.max(...stats.map((x) => +x.rss)) / 1048576),
      workerCpuPctSample: Math.round(Math.max(...stats.map((x) => +x.cpu))),
      redisMiB: +(peak / 1048576).toFixed(2),
    };
    console.log(record);
    results.push(record);
    await writeFile('docs/testing/load.json', JSON.stringify(results, null, 2));
    if (jobs.some((j) => j.status === 'rejected'))
      console.log('failures', jobs.filter((j) => j.status === 'rejected').slice(0, 1));
    users.splice(
      200 - count,
      count,
      ...(await Promise.all(
        batch.map(async (v) => ({
          client: v.client,
          id: (await v.client.call('/agent/sessions', { courseId: c.id })).id,
        })),
      )),
    );
    await wait(450);
  }
  const a = users[0],
    res = await Promise.all(
      [1, 2].map(() =>
        a.client.raw(
          '/agent/sessions/' + a.id + '/messages',
          { revision: 0, text: '同步提交' },
          randomUUID(),
        ),
      ),
    );
  assert.deepEqual(res.map((r) => r.status).sort(), [201, 409]);
  console.log('PASS same session serialized');
} finally {
  client.disconnect();
  await pool.end();
}
