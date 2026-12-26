'use client';
import { useState, useEffect, type FormEvent } from 'react';
import { PublishedLessons, Report } from './legacy-learning';
import { Users, Settings } from './accounts';
import { Workspace } from './workspace';
import { Chat } from './chat';
import { Player } from './player';
import { History, signIn, signOut, joinCourse } from './platform';
import { api, linked, type Data } from './client';

function Admin() {
  const [tasks, list] = useState<Data[]>([]),
    [stats, setStats] = useState<Data>(),
    [error, fail] = useState('');
  async function load() {
    try {
      list(await api('admin/tasks'));
      setStats(await api('admin/metrics'));
    } catch (e) {
      fail((e as Error).message);
    }
  }
  useEffect(() => {
    void load();
  }, []);
  return (
    <section className="sheet">
      <div className="row">
        <h2>任务监控</h2>
        <button onClick={load}>刷新</button>
      </div>
      {error && <p role="alert">{error}</p>}
      {stats && (
        <small>
          平均响应 {Math.round(stats.apiMs)} ms　在线连接 {stats.connections}　Redis{' '}
          {Math.round(stats.redis.memory / 1048576)} MB {stats.redis.alert ? '· 内存告警' : ''}
          　数据库等待 {stats.postgres.waiting}
        </small>
      )}
      {stats?.counts.map((v: Data) => (
        <div className="row outline" key={v.name}>
          <b className="spacer">{v.name}</b>等待 {v.waiting + v.prioritized}　运行 {v.active}　失败{' '}
          {v.failed}
        </div>
      ))}
      {tasks.map((t) => (
        <div key={t.id} className="row outline">
          <small>{t.id.slice(0, 8)}</small>
          <span className="spacer">
            {t.type} · {t.status}
          </span>
          {t.errorCode}
          {['running', 'queued', 'pending_dispatch', 'failed', 'cancelled', 'retry_wait'].includes(
            t.status,
          ) && (
            <button
              onClick={async () => {
                try {
                  await api(
                    'tasks/' +
                      t.id +
                      (['failed', 'cancelled'].includes(t.status) ? '/retry' : '/cancel'),
                    {},
                  );
                  await load();
                } catch (e) {
                  fail((e as Error).message);
                }
              }}
            >
              {['failed', 'cancelled'].includes(t.status) ? '重试' : '取消'}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
function Student({ course }: { course: Data }) {
  const [pub, set] = useState<Data>(),
    [error, fail] = useState(''),
    [watch, play] = useState(true);
  function read() {
    fail('');
    api('courses/' + course.id + '/published-content')
      .then(set)
      .catch((e) => fail(e.message));
  }
  useEffect(read, [course.id]);
  return (
    <>
      <h1>{course.title}</h1>
      {linked && course.history && <PublishedLessons course={course} />}
      {error ? (
        <p role="alert">
          {error}　<button onClick={read}>重新加载</button>
        </p>
      ) : !pub ? (
        <p>正在读取已发布的课件…</p>
      ) : pub.status === 'unpublished' ? (
        course.history ? null : (
          <p className="notice">等待教师发布课件。</p>
        )
      ) : (
        <>
          {watch ? (
            <Player pages={pub.pages} publication={pub.publicationId} close={() => play(false)} />
          ) : (
            <button onClick={() => play(true)}>继续学习 →</button>
          )}
          <Chat courseId={course.id} publication={pub.publicationId} />
        </>
      )}
    </>
  );
}
export default function Home() {
  const [user, account] = useState<Data | null>(),
    [courses, list] = useState<Data[]>([]),
    [course, pick] = useState<Data>(),
    [error, fail] = useState(''),
    [signup, join] = useState(false),
    [busy, working] = useState(false),
    [model, mode] = useState('');
  const teacher = user?.role === 'teacher';
  async function load() {
    try {
      const data = await api('courses');
      list(data);
      const preferred = new URLSearchParams(location.search).get('course');
      pick(data.find((c: Data) => c.id === preferred) || data[0]);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  useEffect(() => {
    api('me')
      .then((v) => {
        if (linked) localStorage.setItem('platform_session_known', '1');
        account(v);
      })
      .catch(() => account(null));
    api('health')
      .then((v) => mode(v.model))
      .catch(() => fail('课堂服务暂时不可用，请稍后重试'));
  }, []);
  useEffect(() => {
    if (user) void load();
  }, [user]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      data = Object.fromEntries(new FormData(form));
    working(true);
    fail('');
    try {
      if (!user) {
        if (signup) await api('auth/register', data);
        account(linked ? await signIn(data) : await api('auth/login', data));
      } else {
        if (linked && !teacher) await joinCourse(data);
        else await api(teacher ? 'courses' : 'courses/join', data);
        form.reset();
        await load();
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      working(false);
    }
  }
  const logo = (
    <div className="brand">
      <svg width="38" height="38" viewBox="0 0 40 40" aria-hidden="true">
        <path fill="#a40046" d="M3 6 Q13 4 19 10 V36 Q12 30 3 32M37 6 Q27 4 21 10 V36 Q28 30 37 32" />
        <path fill="white" d="m11 11 6 13-6-4-5 4zm18 0 5 13-5-4-6 4z" />
      </svg>
      <div>
        AI 教育平台<small>Agentic Class Pilot</small>
      </div>
    </div>
  );
  if (user === undefined)
    return (
      <main className="loading">
        {logo}
        <div className="wheel" />
      </main>
    );
  if (!user)
    return (
      <main className="signin">
        <section className="poster">
          {logo}
          <div className="art">
            <svg viewBox="0 0 520 350" aria-hidden="true">
              <defs>
                <pattern id="lines" width="9" height="9" patternUnits="userSpaceOnUse">
                  <path d="M0 0v9" stroke="#ba225d" strokeWidth="3" />
                </pattern>
              </defs>
              <circle cx="279" cy="151" r="119" fill="url(#lines)" />
              <path fill="#aa154d" d="m65 175 184 42 194-89-153 145-125 37z" />
              <path
                fill="#faf6ed"
                stroke="#8d133b"
                strokeWidth="2"
                d="M67 116q119-8 198 91 44-101 180-128l-25 108q-92 31-130 93-73-71-205-71z"
              />
              <path
                stroke="#8d133b"
                strokeWidth="2"
                d="m265 207 25 73M87 135q76-1 143 56M92 149q72 3 128 48M95 163q53 0 95 30M300 197q25-54 117-90M306 210q37-54 102-80M310 222q29-43 83-63"
                fill="none"
              />
              <path
                d="M49 224q-39 36 19 60T389 263t44-99"
                stroke="#aa154d"
                strokeWidth="1.5"
                fill="none"
              />
              <circle r="9" cx="69" cy="284" fill="#dc784b" />
              <path d="m409 27 8 19 20 8-20 6-8 21-7-21-21-6 21-8z" fill="#da794a" />
            </svg>
          </div>
          <div>
            <h1>课堂工作台</h1>
            <p>从备课到随堂练习，连接教与学。</p>
          </div>
        </section>
        <form onSubmit={submit}>
          <small>AGENTIC CLASS PILOT{linked ? '' : '　/　LOCAL'}</small>
          <h1>{signup ? '注册账号' : '登录课堂'}</h1>
          <label>
            邮箱
            <input
              required
              type="email"
              name="email"
              autoComplete="username"
              placeholder="name@example.com"
            />
          </label>
          <label>
            密码
            <input
              type="password"
              required
              name="password"
              minLength={8}
              autoComplete={signup ? 'new-password' : 'current-password'}
              placeholder="至少 8 位"
            />
          </label>
          {signup && (
            <label>
              教师邀请码（按需）
              <input name="invite" type="password" autoComplete="off" />
            </label>
          )}
          {signup && (
            <label>
              身份
              <select name="role">
                <option value="teacher">教师</option>
                <option value="student">学生</option>
              </select>
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={busy}>
            {signup ? '创建账号' : '登录'}　→
          </button>
          <button
            type="button"
            onClick={() => {
              if (linked) {
                window.location.assign('/pilot/signup');
                return;
              }
              join(!signup);
              fail('');
            }}
          >
            {signup ? '已有账号，返回登录' : linked ? '注册账号' : '注册本地账号'}
          </button>
          {linked && <a href="/pilot/recover">找回密码</a>}
          {model === 'mock' && <small>本地验证模式 · 模型回答为模拟内容</small>}
        </form>
      </main>
    );
  return (
    <>
      <header>
        {logo}
        <span className="spacer" />
        {linked && <a href="/pilot">课程中心</a>}
        {model === 'mock' && <small>本地模拟模型</small>}
        <button
          onClick={async () => {
            try {
              if (linked) await signOut();
              else await api('auth/logout', {});
            } catch (e) {
              fail((e as Error).message);
              return;
            }
            account(null);
            list([]);
            pick(undefined);
            join(false);
          }}
        >
          退出登录
        </button>
      </header>
      <main className="desk">
        {user.role === 'admin' ? (
          <article style={{ gridColumn: '1 / -1' }}>
            {linked && <Users />}
            <Admin />
          </article>
        ) : (
          <>
            <aside>
              <small>{teacher ? '教师工作区' : '学生学习空间'}</small>
              <h2>我的课程</h2>
              {courses.map((c) => (
                <button
                  aria-pressed={course?.id === c.id}
                  key={c.id}
                  onClick={() => {
                    pick(c);
                    history.replaceState(null, '', '?course=' + encodeURIComponent(c.id));
                  }}
                >
                  {c.title}
                </button>
              ))}
              <form onSubmit={submit}>
                <label>
                  {teacher ? '新建课程' : '加入课程'}
                  <input
                    required
                    name={teacher ? 'title' : 'code'}
                    placeholder={teacher ? '输入课程名称' : '输入选课码'}
                  />
                </label>
                <button disabled={busy}>{teacher ? '＋ 创建' : '加入 →'}</button>
              </form>
              {error && <p role="alert">{error}</p>}
              {linked && <Settings />}
            </aside>
            <article>
              {linked && teacher && course?.history && (
                <History key={'history' + course.id} course={course} teacher={teacher} />
              )}
              {course ? (
                teacher ? (
                  <>
                    <Report course={course} key={'report' + course.id} />
                    <Workspace key={course.id} course={course} />
                  </>
                ) : (
                  <Student key={course.id} course={course} />
                )
              ) : (
                <div className="empty">
                  <h2>{teacher ? '创建你的第一门课' : '加入你的第一门课'}</h2>
                  <p>
                    {teacher
                      ? '在课程列表下方输入名称，开始准备本节课。'
                      : '使用老师提供的选课码加入课程。'}
                  </p>
                </div>
              )}
            </article>
          </>
        )}
      </main>
    </>
  );
}
