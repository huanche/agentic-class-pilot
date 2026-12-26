'use client';
import { useEffect, useRef, useState } from 'react';
import { stages } from '../../../packages/contracts/index';
import { api, type Data } from './client';
import { request, csrf } from './platform';
import { Chat } from './chat';

export function PublishedLessons({ course }: { course: Data }) {
  const [materials, files] = useState<Data[]>([]),
    [items, list] = useState<Data[]>(),
    [lesson, choose] = useState<Data>(),
    [error, fail] = useState('');
  const path = 'courses/' + course.id;
  useEffect(() => {
    let active = true;
    request(path + '/published-content')
      .then((r) => {
        if (active) {
          list(r.lessons);
          files(r.knowledgePackage?.entries || []);
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [path]);
  if (lesson)
    return (
      <Lesson
        key={lesson.classroomId}
        path={path}
        course={course}
        lesson={lesson}
        back={() => choose(undefined)}
      />
    );
  return (
    <section className="sheet">
      <h2>已发布课时</h2>
      {error ? (
        <p role="alert">{error}</p>
      ) : !items ? (
        <p>正在读取课时…</p>
      ) : !items.length ? (
        <p>{course.publication_id || materials.length ? '暂无历史视频课时' : '等待教师发布课件。'}</p>
      ) : (
        items.map((l) => (
          <div className="row outline" key={l.classroomId}>
            <small>第 {l.week} 周</small>
            <b className="spacer">{l.title}</b>
            <small>{l.pages.length} 页</small>
            <button onClick={() => choose(l)}>进入课堂 →</button>
          </div>
        ))
      )}
      {materials.length > 0 && (
        <details>
          <summary>已发布资料 · {materials.length}</summary>
          {materials.map((m, i) => (
            <details className="outline" key={i}>
              <summary>{m.title || '课程资料'}</summary>
              {typeof m.url === 'string' && m.url.startsWith('/api/course-space/') && (
                <a href={m.url} rel="noreferrer" target="_blank">
                  打开原文件
                </a>
              )}
              {typeof m.content === 'string' && (
                <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{m.content}</p>
              )}
            </details>
          ))}
        </details>
      )}
    </section>
  );
}
function Lesson({
  path,
  course,
  lesson,
  back,
}: {
  path: string;
  course: Data;
  lesson: Data;
  back: () => void;
}) {
  const [record, update] = useState<Data>(),
    [old, remember] = useState<Data>(),
    [error, fail] = useState(''),
    [busy, lock] = useState(false),
    [text, edit] = useState(''),
    [height, size] = useState<number>(),
    [attempt, reload] = useState(0),
    [replay, show] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);
  const root = path + '/history/',
    key = lesson.classroomId;
  const id = record?.id;
  const watch = !!id && (!record?.stage || replay);
  useEffect(() => {
    let active = true;
    api(root + key + '/open', {})
      .then((r) => {
        if (active) update(r);
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    request(path + '/history?classroom=' + encodeURIComponent(key))
      .then((v) => {
        if (active) remember(v);
      })
      .catch(() => {
        if (active) remember({ unavailable: true });
      });
    return () => {
      active = false;
    };
  }, [root, key, path]);
  useEffect(() => {
    if (!watch) return;
    let active = true;
    const timer = setTimeout(() => fail('播放器加载较慢，可重新加载本课时。'), 25000);
    function message(e: MessageEvent) {
      const { source, type, payload } = e.data || {};
      if (
        e.origin !== location.origin ||
        e.source !== frame.current?.contentWindow ||
        source !== 'teacher-workspace' ||
        payload?.classroomId !== key
      )
        return;
      if (
        type === 'PLAYER_LAYOUT' &&
        Number.isInteger(payload.height) &&
        payload.height >= 120 &&
        payload.height <= 4096
      )
        size(payload.height);
      if (['PLAYER_READY', 'SCENE_COMPLETED', 'PLAYBACK_ENDED', 'CLASSROOM_COMPLETED'].includes(type))
        clearTimeout(timer);
      if (type === 'PLAYER_READY') fail('');
      if (type === 'PLAYER_ERROR') fail('播放器遇到问题，请重新加载。');
      if (type !== 'SCENE_COMPLETED' || !payload.sceneId) return;
      api(root + id + '/progress', { event: 'complete', scene: payload.sceneId })
        .then((v) => {
          if (active)
            update((r) =>
              r && r.id === id ? { ...r, completed: [...new Set([...r.completed, ...v.completed])] } : r,
            );
        })
        .catch((e) => {
          if (active) fail(e.message);
        });
    }
    window.addEventListener('message', message);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener('message', message);
    };
  }, [id, watch, attempt, root, key]);
  async function advance() {
    if (!record || busy) return;
    const skip =
      !record.stage &&
      lesson.pages.some((p: Data) => p.type === 'slide' && !record.completed.includes(p.id));
    if (skip && !confirm('还有内容未播放完，确认提前进入复述吗？')) return;
    lock(true);
    fail('');
    try {
      const next = await api(root + id + '/progress', {
        event: 'advance',
        revision: record.revision,
        skip,
        response: text,
      });
      update(next);
      edit('');
      show(false);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <section className="sheet">
      <div className="row">
        <button onClick={back}>← 课时列表</button>
        <h2 className="spacer">{lesson.title}</h2>
        {record && record.stage > 0 && (
          <button onClick={() => show(!replay)}>{replay ? '返回学习记录' : '回看课件'}</button>
        )}
      </div>
      {error && (
        <p role="alert">
          {error}{' '}
          <button
            onClick={() => {
              if (!watch) location.reload();
              else {
                fail('');
                reload(attempt + 1);
              }
            }}
          >
            重新加载
          </button>
        </p>
      )}
      {!record && !error && <p>正在恢复学习进度…</p>}
      {watch && (
        <iframe
          key={attempt}
          ref={frame}
          title="课程播放器"
          src={lesson.playerUrl + (replay ? '&replay=1' : '')}
          allow="autoplay; fullscreen"
          allowFullScreen
          referrerPolicy="same-origin"
          style={{
            border: 0,
            width: '100%',
            aspectRatio: '16 / 9',
            minHeight: 300,
            height,
            display: 'block',
          }}
        />
      )}
      {record && (
        <>
          <p>
            <b>{stages[record.stage]}</b>　已看 {record.completed.length} / {lesson.pages.length} 页
          </p>
          {record.stage > 0 && record.stage < stages.length - 1 && (
            <textarea
              value={text}
              onChange={(e) => edit(e.target.value)}
              maxLength={2000}
              aria-label={stages[record.stage]}
              placeholder={
                [
                  '',
                  '用自己的话复述本节课的要点',
                  '举一个运用本节知识的例子',
                  '描述讨论中得到的启发或疑问',
                  '总结关键方法和常见错误',
                  '记录课后练习与反思',
                ][record.stage]
              }
            />
          )}
          {record.stage < stages.length - 1 && (
            <button
              className="primary"
              disabled={busy || (record.stage > 0 && text.trim().length < 2)}
              onClick={advance}
            >
              进入{stages[record.stage + 1]} →
            </button>
          )}
          <Chat courseId={course.id} historyId={record.id} key={record.id} />
          <details>
            <summary>学习记录与原课堂讨论</summary>
            {Object.entries(record.responses).map(
              ([s, v]) =>
                typeof v === 'string' && (
                  <p key={s}>
                    <b>{stages[Number(s)]}　</b>
                    {v}
                  </p>
                ),
            )}
            {old?.unavailable && <p>原课堂讨论暂时无法加载。</p>}
            {old?.messages?.map((m: Data, i: number) => (
              <p key={i}>
                <b>{m.role === 'user' ? '我' : '助教'}　</b>
                {m.content}
              </p>
            ))}
            {old?.reports?.map((m: Data, i: number) => (
              <p key={i}>
                {typeof m.teacher_summary === 'string'
                  ? m.teacher_summary
                  : JSON.stringify(m.teacher_summary)}
              </p>
            ))}
            {old?.assessments?.map((a: Data, i: number) => (
              <p key={i}>
                {a.knowledge_point_id}　{a.stars} 星
              </p>
            ))}
          </details>
        </>
      )}
    </section>
  );
}
export function Report({ course }: { course: Data }) {
  const [rows, put] = useState<Data[]>(),
    [error, fail] = useState('');
  const path = 'courses/' + course.id;
  async function load() {
    fail('');
    try {
      const [fresh, old]: [Data[], Data] = await Promise.all([
        api(path + '/report'),
        course.history ? request(path + '/learning-data') : { students: [] },
      ]);
      const prior = new Map<string, Data>(old.students.map((v: Data) => [v.id, v]));
      for (const r of fresh) {
        if (r.from_platform && !prior.has(r.user_id)) continue;
        prior.set(r.user_id, {
          ...prior.get(r.user_id),
          ...r,
          name: prior.get(r.user_id)?.name || r.email || r.user_id.slice(0, 8),
        });
      }
      put([...prior.values()]);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  async function remove(s: Data) {
    if (!confirm('确认将该学生移出本课程？')) return;
    try {
      await request(path + '/members/' + s.id, { method: 'DELETE', headers: await csrf() });
      await load();
    } catch (e) {
      fail((e as Error).message);
    }
  }
  return (
    <details
      className="sheet"
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>学生名单与学习情况</summary>
      {error && <p role="alert">{error}</p>}
      {rows && !rows.length && <p>暂时没有学生加入。</p>}
      {rows?.map((r) => (
        <div key={r.id || r.user_id} className="outline">
          <div className="row">
            <b className="spacer">{r.name}</b>
            <small>
              {stages[r.stage || 0]} · 新课件 {r.completed ?? 0} 页 · 答对 {r.correct || 0} 题 ·
              原课堂已看 {r.pages || 0} 页
            </small>
            {r.id && <button onClick={() => remove(r)}>移出课程</button>}
          </div>
          {r.history?.map((h: Data, i: number) => (
            <details key={i}>
              <summary>
                {h.title} · {stages[h.stage]} · 已看 {h.pages} 页
              </summary>
              {Object.entries(h.responses).map(
                ([s, v]) =>
                  typeof v === 'string' && (
                    <p key={s}>
                      {stages[Number(s)]}　{v}
                    </p>
                  ),
              )}
            </details>
          ))}
        </div>
      ))}
    </details>
  );
}
