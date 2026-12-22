import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Client } from './client';
import { db, one, sql, pool } from '../../packages/database/index';
import { profile, config } from '../../packages/config/index';
import { receipt, disconnectModel } from '../../packages/model-provider/index';
import type { Task } from '../../packages/database/schema';

test('uncertain paid call is blocked until admin confirms non-execution', async () => {
  assert.ok(
    profile !== 'production' &&
      config.provider === 'mock' &&
      ['127.0.0.1', 'localhost', 'postgres'].includes(new URL(config.url).hostname),
  );
  const teacher = new Client(),
    admin = new Client();
  let syntheticAdmin: string | undefined;
  try {
    await teacher.login();
    const { input } = await teacher.draft('高保真', '非演示文稿');
    const task = await teacher.call('/tasks', input, randomUUID());
    assert.match(await teacher.follow(task.id), /failed/);
    const t = await one<Task>(db, sql`select * from task where id=${task.id}`);
    let calls = 0;
    const send = () =>
      receipt<string>(t, 'fixture', 'synthetic', 'no-network', async () => {
        calls++;
        throw Error('uncertain');
      });
    for (let i = 0; i < 2; i++) await assert.rejects(send(), { code: 'VERIFY_PROVIDER_RESULT' });
    assert.equal(calls, 1);
    assert.equal((await teacher.raw('/tasks/' + task.id + '/retry', {})).status, 409);
    const a = await admin.login('student');
    syntheticAdmin = a.id;
    await db.execute(
      sql`update account set role='admin' where id=${a.id} and email like '%@example.invalid'`,
    );
    const list = await admin.call('/admin/receipts');
    const match = list.find((m: any) => m.task_id === task.id);
    assert.ok(match);
    assert.equal(match.response, undefined);
    const endpoint = '/admin/receipts/' + match.id + '/confirm-not-run';
    const b = { evidence: 'local-fixture-only', confirmedNotExecuted: true };
    assert.equal((await teacher.raw(endpoint, b)).status, 403);
    assert.equal((await admin.call(endpoint, b)).released, true);
    assert.equal((await admin.raw(endpoint, b)).status, 409);
    assert.equal((await teacher.call('/tasks/' + task.id + '/retry', {})).executionVersion, 2);
  } finally {
    if (syntheticAdmin)
      await db.execute(
        sql`update account set active=false where id=${syntheticAdmin} and email like '%@example.invalid'`,
      );
    disconnectModel();
    await pool.end();
  }
});
