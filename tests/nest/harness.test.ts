import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Client } from './client';
test('teacher grants are scoped, consumed once, and excluded from student sessions', async () => {
  const teacher = new Client(),
    other = new Client(),
    learner = new Client();
  await teacher.login();
  await other.login();
  await learner.login('student');
  const { input, c } = await teacher.draft(),
    otherDraft = await other.draft();
  const session = await teacher.call('/agent/sessions', { courseId: c.id });
  const path = '/agent/sessions/' + session.id + '/messages';
  const key = randomUUID(),
    body = { text: '请生成大纲', revision: 0, operation: { kind: 'outline', input } };
  assert.equal(
    (await teacher.raw(path, { ...body, operation: { kind: 'outline', input: otherDraft.input } }, key))
      .status,
    403,
  );
  const t = await teacher.call(path, body, key);
  assert.match(await teacher.follow(t.id), /succeeded/);
  assert.equal((await teacher.call(path, body, key)).id, t.id);
  const workspace = await teacher.call('/courses/' + c.id + '/workspace');
  assert.equal(workspace.drafts.length, 1);
  const id = workspace.drafts[0].id;
  const d = await teacher.poll(id, (x) => x.outline);
  await teacher.call('/drafts/' + id + '/approve', { lines: d.outline, revision: 1 });
  const render = await teacher.call(
    path,
    { text: '请录制此课件', revision: 1, operation: { kind: 'render', draftId: id, revision: 1 } },
    randomUUID(),
  );
  assert.match(await teacher.follow(render.id), /succeeded/);
  await teacher.poll(id, (x) => x.pages.length === 3 && x.pages.every((p: any) => p.video_id));
  await teacher.call('/drafts/' + id + '/publish', { revision: 1 });
  await learner.call('/courses/join', { code: c.code });
  const s = await learner.call('/agent/sessions', { courseId: c.id });
  assert.equal(
    (await learner.raw('/agent/sessions/' + s.id + '/messages', body, randomUUID())).status,
    403,
  );
  assert.equal((await learner.raw('/admin/receipts')).status, 403);
  assert.equal((await learner.raw('/agent/sessions/' + session.id + '/events')).status, 403);
  assert.equal(
    (await learner.raw('/agent/sessions/' + session.id + '/messages', body, randomUUID())).status,
    403,
  );
});
