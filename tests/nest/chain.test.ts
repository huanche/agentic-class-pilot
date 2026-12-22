import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { Client } from './client';
test('teacher → reviewed outline → native speech → first video → publication → learner', async () => {
  const teacher = new Client(),
    student = new Client(),
    other = new Client();
  await teacher.login();
  await student.login('student');
  await other.login('student');
  const { c, input } = await teacher.draft();
  const key = randomUUID();
  const [a, b] = await Promise.all([
    teacher.call('/tasks', input, key),
    teacher.call('/tasks', input, key),
  ]);
  assert.equal(a.id, b.id);
  assert.equal((await teacher.raw('/tasks', { ...input, title: '不同' }, key)).status, 409);
  const id = a.resourceId,
    path = '/drafts/' + id;
  assert.equal((await other.raw(path)).status, 403);
  assert.equal((await other.raw('/tasks/' + a.id + '/events')).status, 403);
  assert.match(await teacher.follow(a.id), /waiting_approval/);
  const d = await teacher.poll(id, (d) => d.outline);
  assert.equal(d.outline.length, 3);
  assert.equal(d.outline[0].level, '掌握');
  d.outline[0].quiz = true;
  await teacher.call(path + '/approve', { revision: 1, lines: d.outline });
  const start = Date.now();
  await teacher.call(path + '/render', {});
  const first = await teacher.poll(id, (d) => d.pages[0].video_id);
  console.log(
    'first_ms',
    Date.now() - start,
    'ready',
    first.pages.filter((p: any) => p.video_id).length,
  );
  const complete = await teacher.poll(id, (d) => d.pages.every((p: any) => p.video_id));
  console.log('complete_ms', Date.now() - start);
  const published = await teacher.call(path + '/publish', { revision: 1 });
  await student.call('/courses/join', { code: c.code });
  const url = '/courses/' + c.id + '/published-content';
  const s = await student.call(url);
  assert.equal(s.publicationId, published.publicationId);
  assert.equal(s.pages[0].content.quiz.answer, undefined);
  assert.equal((await other.raw(url)).status, 403);
  const asset = '/files/' + s.pages[0].video_id;
  assert.equal((await other.raw(asset)).status, 403);
  assert.equal((await student.raw(asset)).headers.get('content-type'), 'video/mp4');
  const learning = '/learning/' + s.publicationId;
  assert.equal(
    (await student.raw(learning + '/progress', { page: 1, revision: 1, seconds: 0, advance: true }))
      .status,
    409,
  );
  const grade = await student.call(learning + '/quiz', { page: 1, choice: 0 });
  assert.equal(grade.correct, true);
  let row = await student.call(learning);
  for (const p of s.pages)
    row = await student.call(learning + '/progress', {
      page: p.n,
      revision: row.revision,
      seconds: p.captions.at(-1).end,
      advance: p.n === 3,
    });
  assert.equal(row.stage, 1);
  assert.equal(
    (
      await student.raw(learning + '/progress', {
        page: 3,
        revision: row.revision,
        seconds: 0,
        advance: true,
      })
    ).status,
    409,
  );
  for (let stage = 2; stage <= 6; stage++) {
    row = await student.call(learning + '/progress', {
      page: 3,
      revision: row.revision,
      seconds: 0,
      advance: true,
      response: '我发现数组从第零项开始计数。',
    });
    assert.equal(row.stage, stage);
  }
  assert.equal((await student.call(learning)).stage, 6);
  for (const agent of [student, teacher]) {
    const conv = await agent.call('/agent/sessions', { courseId: c.id });
    const messages = '/agent/sessions/' + conv.id + '/messages';
    const job = await agent.call(messages, { revision: 0, text: '数组下标从几开始？' }, randomUUID());
    assert.match(await agent.follow(job.id), /succeeded/);
    const history = await agent.call(messages);
    assert.equal(history.length, 2);
    assert.equal((await agent.raw(messages, { revision: 0, text: '旧轮次' }, randomUUID())).status, 409);
  }
  const p = complete.pages[1];
  await teacher.call(
    path + '/pages/' + p.id,
    { revision: 1, texts: ['修改后只配这一页。'] },
    undefined,
    'PATCH',
  );
  const old = await student.call(url);
  assert.equal(old.publicationId, s.publicationId);
  const changed = await teacher.poll(id, (d) => d.pages[1].video_id);
  assert.notEqual(changed.pages[1].video_id, p.video_id);
  assert.equal(changed.pages[0].video_id, s.pages[0].video_id);
  assert.equal((await student.raw('/files/' + changed.pages[1].video_id)).status, 403);
  assert.equal((await teacher.raw(path + '/publish', { revision: 1 })).status, 409);
  const second = await teacher.call(path + '/publish', { revision: changed.revision });
  assert.notEqual(second.publicationId, published.publicationId);
  assert.equal((await student.call(url)).publicationId, second.publicationId);
  assert.equal((await student.raw(learning)).status, 409);
  assert.equal((await student.raw('/files/' + p.video_id)).status, 403);
  assert.equal((await student.raw('/files/' + changed.pages[1].video_id)).status, 200);
  console.log('single_page_regenerated', changed.pages[1].revision);
});
