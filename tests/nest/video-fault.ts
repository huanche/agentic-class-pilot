// Only touch the unique synthetic course created by this run.
import { Client } from './client';
import { randomUUID } from 'node:crypto';
import { rename } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { db, one, sql, pool } from '../../packages/database/index';
import { config, profile } from '../../packages/config/index';
import { producers } from '../../packages/queue/index';

assert.ok(
  profile !== 'production' &&
    config.provider === 'mock' &&
    !process.env.S3_BUCKET &&
    !process.env.TTS_URL,
);
assert.ok(['127.0.0.1', 'localhost', 'postgres'].includes(new URL(config.url).hostname));
const queues = producers();
try {
  const videos = queues['video-render'];
  assert.equal(await videos.getGlobalConcurrency(), 2);
  const workerCount = (await videos.getWorkers()).length;
  assert.ok(workerCount >= 2, 'Start a second video worker before this test');
  const teacher = new Client();
  await teacher.login();
  const { c, input } = await teacher.draft(
    'AI 课件',
    Array.from({ length: 6 }, (_, i) => '数组的第' + (i + 1) + '个元素').join('\n---\n'),
  );
  const a = await teacher.call('/tasks', input, randomUUID()),
    id = a.resourceId,
    path = '/drafts/' + id;
  const draft = await teacher.poll(id, (d) => d.outline);
  await teacher.call(path + '/approve', { revision: 1, lines: draft.outline });
  const ready = await teacher.poll(
    id,
    (d) => d.pages.length === 6 && d.pages.every((p: any) => p.audio_id),
  );
  const page = ready.pages[1];
  const asset = await one(
    db,
    sql`select sha from asset where id=${page.audio_id} and course_id=${c.id} and kind='audio'`,
  );
  assert.match(asset.sha, /^[0-9a-f]{64}$/);
  const file = join(config.root, c.id, 'audio', asset.sha),
    missing = file + '.fault-' + randomUUID();
  const start = Date.now();
  let first = 0,
    max = 0,
    failed: any,
    d;
  await rename(file, missing);
  try {
    await teacher.call(path + '/render', {});
    while (Date.now() - start < 120000) {
      d = await teacher.call(path);
      if (!first && d.pages[0].video_id) first = Date.now() - start;
      const tasks = d.tasks.filter((t: any) => t.type === 'video');
      if (!first) assert.ok(tasks.every((t: any) => t.resourceId === ready.pages[0].id));
      max = Math.max(max, tasks.filter((t: any) => t.status === 'running').length);
      failed = tasks.find((t: any) => t.resourceId === page.id && t.status === 'failed');
      if (failed && d.pages.filter((p: any) => p.video_id).length === 5) break;
      await wait(75);
    }
  } finally {
    await rename(missing, file);
  }
  assert.ok(first && failed);
  assert.equal(max, 2);
  assert.equal(failed.attempts, config.attempts);
  assert.equal(d.pages.filter((p: any) => p.video_id).length, 5);
  const retry = await teacher.call('/tasks/' + failed.id + '/retry', {});
  assert.equal(retry.executionVersion, failed.executionVersion + 1);
  const complete = await teacher.poll(id, (d) => d.pages.every((p: any) => p.video_id));
  for (const p of complete.pages) if (p.n !== 2) assert.equal(p.video_id, d.pages[p.n - 1].video_id);
  console.log(
    JSON.stringify({
      workers: workerCount,
      max,
      first_ms: first,
      attempts: failed.attempts,
      unaffected: 5,
      ready: complete.pages.length,
      elapsed_ms: Date.now() - start,
    }),
  );
} finally {
  await Promise.all(Object.values(queues).map((q) => q.close()));
  await pool.end();
}
