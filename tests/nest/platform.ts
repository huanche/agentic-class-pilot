import { Pool } from 'pg';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';

const base = process.env.PILOT_TEST_DB!;
const url = new URL(base);
assert(url.pathname === '/pilot_test' && ['127.0.0.1', 'localhost'].includes(url.hostname));
const dbname = 'fixture_' + randomBytes(6).toString('hex');
const master = new Pool({ connectionString: base });
url.pathname = '/' + dbname;
const db = new Pool({ connectionString: url.href });
const people = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const id = randomUUID(),
  teacherKey = randomBytes(32).toString('hex');
const secret = randomBytes(32).toString('base64url');
const origin = 'http://127.0.0.1:35480';
const mock = createServer((req, res) => {
  const p = req.url || '';
  if (p.startsWith('/classroom-player/')) {
    res.setHeader('Content-Type', 'text/html');
    return res.end(
      '<html><head></head><body><div>Fixture Lesson</div><script>parent.postMessage({source:"teacher-workspace",type:"PLAYER_READY",payload:{classroomId:"published"}},location.origin)</script></body></html>',
    );
  }
  if (p.startsWith('/classroom/')) {
    res.setHeader('Content-Type', 'text/html');
    return res.end(
      '<!doctype html><html><head></head><body><header><button><svg class="lucide-arrow-left"></svg></button></header><button><img alt="MENTRA"></button></body></html>',
    );
  }
  assert.equal(req.headers['x-platform-service-key'], teacherKey);
  res.setHeader('Content-Type', 'application/json');
  const lesson = {
    id: 'old-lesson',
    title: 'Example',
    publishedAt: 20,
    classroom: {
      id: 'published',
      scenes: [{ id: 's1', type: 'slide', title: 'Hello', visibleText: 'example' }],
    },
  };
  if (p.endsWith('/published-lesson'))
    return res.end(
      JSON.stringify({
        published: true,
        lesson: { ...lesson, lessonId: lesson.id, courseId: 'oldref', classroomId: 'published' },
      }),
    );
  if (p.endsWith('/published-content'))
    return res.end(
      JSON.stringify({
        published: true,
        content: {
          course: { id: 'oldref' },
          publication: { publicationId: 'pub', version: 2 },
          lessons: [lesson],
          entries: [],
        },
      }),
    );
  if (p.endsWith('/publication')) return res.end('{"published":true}');
  if (p.endsWith('/visibility'))
    return res.end(
      JSON.stringify({
        courseId: 'oldref',
        published: p.includes('/published/'),
        visible: p.includes('/ok/'),
      }),
    );
  res.writeHead(404);
  res.end('{}');
});
await new Promise<void>((ok) => mock.listen(35481, '127.0.0.1', ok));
let child: ReturnType<typeof spawn> | undefined;
const helpers: ReturnType<typeof spawn>[] = [];
let api: ReturnType<typeof spawn> | undefined;
const started = Date.now();
try {
  await master.query('CREATE DATABASE ' + dbname);
  await db.query(await readFile('tests/nest/platform-fixture.sql', 'utf8'));
  const migrations = (await readdir('infra/migrations')).filter((n) => /^\d+.*\.sql$/.test(n)).sort();
  const ddl = await Promise.all(migrations.map((n) => readFile('infra/migrations/' + n, 'utf8')));
  await db.query(
    'BEGIN; CREATE SCHEMA pilot;SET LOCAL search_path=pilot,public;' + ddl.join('\n') + ';COMMIT;',
  );
  const pass = await hash(secret);
  for (const [i, uid] of people.entries())
    await db.query(
      'insert into "user"(id,email,role,hashed_password,is_active,is_superuser)values($1,$2,$3,$4,true,false)',
      [uid, 'u' + i + '@demo.invalid', i === 1 ? 'student' : 'teacher', pass],
    );
  await db.query('insert into course(id,title,owner_id,enroll_code)values($1,$2,$3,$4)', [
    id,
    'Demo',
    people[0],
    'ABC567',
  ]);
  await db.query('insert into teacher_course_link values($1,$2)', [id, 'oldref']);
  const old = randomBytes(48).toString('base64url');
  await db.query(
    "insert into browser_session(token_hash,user_id,expires_at)values($1,$2,now()+interval '1 hour')",
    [createHash('sha256').update(old).digest('hex'), people[0]],
  );
  child = spawn(process.execPath, ['--import', 'tsx', 'apps/platform/main.ts'], {
    env: {
      ...process.env,
      WEB_ORIGIN: origin,
      PLATFORM_PORT: '35480',
      PILOT_API_ORIGIN: 'http://127.0.0.1:35482',
      TEACHER_URL: 'http://127.0.0.1:35481',
      PLATFORM_DATABASE_URL: url.href,
      SECRET_KEY: secret,
      TEACHER_SERVICE_KEY: teacherKey,
      CONFIG_ENCRYPTION_KEY: secret,
      PILOT_MODEL_SERVICE_KEY: secret,
      PILOT_ENV: 'test',
    },
    stdio: 'inherit',
  });
  const request = async (
    path: string,
    method = 'GET',
    cookie = '',
    body?: any,
    status = 200,
    extra: Record<string, string> = {},
  ) => {
    const res = await fetch(origin + path, {
      method,
      headers: {
        cookie: 'agentedu_session=' + cookie,
        origin,
        'content-type': 'application/json',
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    assert.equal(
      res.status,
      status,
      method + ' ' + path + ' ' + res.status + ' ' + (res.status >= 400 ? text.slice(0, 85) : ''),
    );
    return {
      value: res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text,
      session: res.headers.get('set-cookie')?.split(';')[0].split('=')[1] || '',
    };
  };
  const v = '/api/v1/',
    c = v + 'courses/' + id;
  for (let n = 0; n < 180; n++) {
    if (
      await fetch(origin + v + 'utils/health-check/')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    if (child.exitCode !== null) throw Error('platform start failed');
    await wait(150);
  }
  assert.equal((await request(v + 'users/me', 'GET', old)).value.id, people[0]);
  const login = async (i: number) =>
    (
      await request(v + 'login/access-token', 'POST', '', {
        username: 'u' + i + '@demo.invalid',
        password: secret,
      })
    ).session;
  const t = await login(0),
    s = await login(1),
    stranger = await login(2);
  await request(v + 'users/me', 'GET', old, undefined, 401);
  await request(c, 'GET', stranger, undefined, 403);
  await request(c + '/published-content', 'GET', s, undefined, 403);
  await request(v + 'enrollments/join', 'POST', s, { code: 'ABC567' }, 201);
  await request(v + 'enrollments/join', 'POST', s, { code: 'ABC567' }, 201);
  assert.equal((await request(v + 'enrollments/my-courses', 'GET', s)).value.count, 1);
  await db.query(
    "insert into student.student_sessions(session_key,course_id,user_id,publication_id,classroom_id,publication_version,snapshot,last_active_at) values('ses',$1,$2,'pub','published',2,'{\"phase\":\"discussion\"}',now())",
    [id, people[1]],
  );
  await db.query("insert into student.playback_progress values('ses',$1,$2,'pub','published','s1')", [
    people[1],
    id,
  ]);
  const lesson = (await request(c + '/published-content', 'GET', s)).value.lessons[0];
  assert.equal(lesson.phase, 'discussion');
  assert.deepEqual(lesson.seen, ['s1']);
  await request(c + '/history?classroom=published', 'GET', s);
  await request(c + '/learning-data', 'GET', s, undefined, 403);
  assert.equal((await request(c + '/learning-data', 'GET', t)).value.students[0].pages, 1);
  const pilot = 'http://127.0.0.1:35482/api/';
  api = spawn(process.execPath, ['--import', 'tsx', 'apps/api/main.ts'], {
    env: {
      ...process.env,
      PILOT_ENV: 'test',
      MODEL_PROVIDER: 'mock',
      WEB_ORIGIN: origin,
      API_HOST: '127.0.0.1',
      API_PORT: '35482',
      PILOT_MODEL_SERVICE_KEY: secret,
      DATABASE_URL: url.href,
      REDIS_URL: 'redis://:' + randomBytes(18).toString('hex') + '@127.0.0.1:35483',
      PLATFORM_SESSION_ORIGIN: origin,
    },
    stdio: 'inherit',
  });
  for (let n = 0; n < 220; n++) {
    if (
      await fetch(pilot + 'health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    if (api.exitCode !== null) throw Error('api start failed');
    await wait(150);
  }
  const learn = async (path: string, cookie = s, data?: any, status = data ? 201 : 200) => {
    const res = await fetch(pilot + path, {
      method: data ? 'POST' : 'GET',
      headers: { cookie: 'agentedu_session=' + cookie, origin, 'content-type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
    const result = await res.json();
    assert.equal(res.status, status, path + ' ' + JSON.stringify(result).slice(0, 130));
    return result as any;
  };
  assert.equal((await learn('courses', t))[0].id, id);
  assert.equal((await learn('courses'))[0].history, true);
  const prefix = 'courses/' + id + '/history/';
  const record = await learn(prefix + 'published/open', s, {});
  assert.equal(record.stage, 3);
  assert.deepEqual(record.completed, ['s1']);
  assert.equal((await learn(prefix + 'published/open', s, {})).id, record.id);
  await learn(prefix + 'draft/open', s, {}, 409);
  const prog = prefix + record.id + '/progress';
  await learn(prog, s, { event: 'complete', scene: 'bad' }, 400);
  assert.deepEqual((await learn(prog, s, { event: 'complete', scene: 's1' })).completed, ['s1']);
  const response = { event: 'advance', revision: record.revision, response: '本次讨论记录' };
  assert.equal((await learn(prog, s, response)).stage, 4);
  await learn(prog, s, response, 409);
  assert.ok((await learn('agent/sessions', s, { historyId: record.id, courseId: id })).id);
  assert.equal((await learn('courses/' + id + '/report', t))[0].history[0].stage, 4);
  await learn('courses/' + id + '/report', s, undefined, 403);
  await learn('internal/editor/turn', t, {}, 403);
  if (process.env.PILOT_TEST_REDIS) {
    const redis = new URL(process.env.PILOT_TEST_REDIS);
    assert.equal(redis.hostname, '127.0.0.1');
    assert.equal(redis.port, '35483');
    for (const entry of ['relay', 'teacher-worker'])
      helpers.push(
        spawn(process.execPath, ['--import', 'tsx', 'apps/' + entry + '/main.ts'], {
          env: {
            ...process.env,
            PILOT_ENV: 'test',
            MODEL_PROVIDER: 'mock',
            TEACHER_PROVIDER: 'mock',
            DATABASE_URL: url.href,
            REDIS_URL: redis.href,
            RELAY_MS: '100',
          },
          stdio: 'inherit',
        }),
      );
    const turn = () =>
      request(
        v + 'internal/teacher/pi-turn',
        'POST',
        '',
        { course: 'oldref', session: 'testsession', text: '请解释函数与数组的联系' },
        200,
        { 'x-teacher-service-key': teacherKey },
      );
    const reply = await turn();
    assert.ok(reply.value.text);
    assert.equal((await turn()).value.id, reply.value.id);
    console.log('PASS teacher bridge, Pi Worker, durable duplicate suppression');
  }
  if (process.env.PILOT_TEST_WEB === '1') {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROME_PATH,
      args: ['--mute-audio'],
    });
    const app = 'http://127.0.0.1:35484';
    try {
      for (const [kind, cookie] of [
        ['student', s],
        ['teacher', t],
      ]) {
        const page = await browser.newPage({ viewport: { width: 1460, height: 900 }, locale: 'zh-CN' });
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.context().addCookies([{ name: 'agentedu_session', value: cookie, url: app }]);
        await page.route('**/*', async (route) => {
          const req = route.request(),
            u = new URL(req.url()),
            path = u.pathname + u.search;
          if (u.origin !== app) return route.abort();
          let target = '';
          if (path.startsWith('/pilot/api/')) target = pilot + path.slice('/pilot/api/'.length);
          else if (path.startsWith('/api/v1/') || path.startsWith('/classroom-player/'))
            target = origin + path;
          if (!target) return route.continue();
          return route.fulfill({
            response: await route.fetch({ url: target, headers: { ...req.headers(), origin } }),
          });
        });
        page.setDefaultTimeout(12000);
        await page.goto(app + '/pilot?course=' + id);
        if (kind === 'student') {
          await page.getByRole('button', { name: /进入课堂/ }).click();
          await page.getByRole('button', { name: '回看课件' }).click();
          await page.frameLocator('iframe').getByText('Fixture Lesson').waitFor();
          await page.getByRole('button', { name: '返回学习记录' }).click();
          await page.getByLabel('总结', { exact: true }).fill('总结函数的定义和调用');
          await page.getByRole('button', { name: /进入课后/ }).click();
          await page.getByLabel('课后', { exact: true }).waitFor();
        } else {
          await page.getByText('学生名单与学习情况').click();
          await page.getByText(/Example · 课后/).waitFor();
        }
        assert.deepEqual(errors, []);
        await page.close();
        console.log('PASS browser', kind);
      }
    } finally {
      await browser.close();
    }
  }
  const a = v + 'internal/teacher/authorize';
  const auth = (cookie: string, path: string, status: number, method = 'GET') =>
    request(a, 'POST', '', { method, path, cookie, origin }, status, {
      'x-teacher-service-key': teacherKey,
    });
  await request(a, 'POST', '', {}, 403);
  await auth(t, '/classroom/draft?embedded=course-workspace', 200);
  await auth(stranger, '/classroom/draft', 403);
  await auth(s, '/classroom/draft', 403);
  await auth(s, '/classroom-player/published', 200);
  await auth(s, '/api/classroom?id=published', 200);
  await auth(s, '/api/classroom?id=published&id=draft', 403);
  await auth(s, '/api/classroom?id=published', 403, 'POST');
  await auth(s, '/api/course-space/oldref/materials/ok', 200);
  await auth(s, '/api/course-space/oldref/materials/draft', 403);
  await auth(s, '/api/generate/scene-actions', 403, 'POST');
  const preview = await request('/classroom/draft?embedded=course-workspace', 'GET', t);
  assert(preview.value.includes('data-pilot-embed'));
  const headers = { 'x-teacher-service-key': teacherKey, 'x-platform-subject': people[0] };
  const notify = () =>
    request(
      v + 'internal/teacher/published-lesson-knowledge',
      'POST',
      '',
      { course_id: id, artifact_id: 'artifact' },
      200,
      headers,
    );
  assert.equal((await notify()).value.videoRevision, (await notify()).value.videoRevision);
  assert.equal((await db.query('select * from student.published_lesson_knowledge')).rowCount, 1);
  await request(
    v + 'internal/teacher/courses/' + id + '/roster-progress',
    'GET',
    '',
    undefined,
    200,
    headers,
  );
  await request(
    v + 'internal/teacher/courses/' + id + '/student-profiles',
    'PUT',
    '',
    { entries: [{ name: 'demo', studentNumber: 'ABC', studentId: people[1] }], previous: [] },
    200,
    headers,
  );
  const csrf = (await request(v + 'login/session', 'GET', t)).value.csrfToken;
  const cfg = v + 'users/me/model-config',
    model = {
      baseUrl: 'https://api.deepseek.com',
      model: 'test',
      apiKey: randomBytes(32).toString('hex'),
      useInPilot: true,
    };
  const change = { 'x-csrf-token': csrf };
  const saved = await request(cfg, 'PUT', t, { llm: model }, 200, change);
  assert.equal(saved.value.llm.apiKeySet, true);
  assert.equal(saved.value.llm.apiKey, undefined);
  assert.equal((await request(cfg, 'GET', s)).value.llm, undefined);
  await request(cfg, 'PUT', t, { llm: { baseUrl: 'https://api.openai.com' } }, 422, change);
  const access = v + 'internal/worker/' + people[0] + '/model-config';
  await request(access, 'GET', s, undefined, 403);
  assert.ok(
    (await request(access, 'GET', '', undefined, 200, { 'x-pilot-key': secret })).value.apiKey ===
      model.apiKey,
  );
  await request(c + '/members/' + people[1], 'DELETE', t, undefined, 403);
  await request(c + '/members/' + people[1], 'DELETE', t, undefined, 200, { 'x-csrf-token': csrf });
  await auth(s, '/classroom-player/published', 403);
  await learn(prog, s, { event: 'complete', scene: 's1' }, 403);
  await request(v + 'logout', 'POST', t, undefined, 201, { 'x-csrf-token': csrf });
  await request(v + 'users/me', 'GET', t, undefined, 401);
  console.log(
    'PASS session continuity, sign-in, stale login, course ownership, enrolment, publication, progress, history, teacher authorization, preview, roster, CSRF, revocation, sign-out',
    Date.now() - started,
  );
} finally {
  for (const helper of helpers) helper.kill('SIGTERM');
  api?.kill('SIGTERM');
  child?.kill('SIGTERM');
  mock.closeAllConnections();
  mock.close();
  await db.end();
  await master.query('DROP DATABASE IF EXISTS ' + dbname + ' WITH (FORCE)');
  await master.end();
}
