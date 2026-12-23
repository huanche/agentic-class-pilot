'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, media, names, watch, type Data } from './client';
import { modes, levels, type Outline } from '../../../packages/contracts/index';
import { Player } from './player';
import { Chat } from './chat';

function Script({ page, save }: { page: Data; save: (data: Data) => void }) {
  const [texts, update] = useState<string[]>(page.content?.segments.map((s: Data) => s.text) || []);
  return (
    <details className="script">
      <summary>
        <b>{String(page.n).padStart(2, '0')}</b>　{page.spec.title}
        <small>
          {page.video_id ? '可播放' : page.audio_id ? '已配音' : page.content ? '配音中' : '生成中'}
        </small>
      </summary>
      {page.content && (
        <>
          {texts.map((s, i) => (
            <label key={i}>
              第 {i + 1} 段 · {page.content.segments[i].label.slice(0, 45)}
              <textarea
                value={s}
                onChange={(e) => update(texts.map((x, j) => (i === j ? e.target.value : x)))}
              />
            </label>
          ))}
          <div className="row">
            {page.audio_id && <audio controls preload="none" src={media(page.audio_id)} />}
            <button onClick={() => save({ regenerate: true })}>重新生成本页讲稿</button>
            <button
              className="primary"
              disabled={texts.some((s) => !s.trim())}
              onClick={() => save({ texts })}
            >
              保存并重配
            </button>
          </div>
        </>
      )}
    </details>
  );
}
export function Workspace({ course }: { course: Data }) {
  const base = 'courses/' + course.id;
  const [data, setData] = useState<Data>(),
    [draft, setDraft] = useState<Data>(),
    [lines, edit] = useState<Outline[]>([]),
    [mode, choose] = useState<string>(modes[1]);
  const [material, pick] = useState(''),
    [overview, setGoal] = useState(''),
    [model, switchModel] = useState('default'),
    [available, models] = useState<string[]>(['default']);
  const [busy, setBusy] = useState(false),
    [message, notify] = useState(''),
    [preview, open] = useState(false),
    [error, fail] = useState('');
  const current = useRef(''),
    requestKey = useRef('');
  const load = useCallback(async (id: string, reset = false) => {
    if (reset) {
      current.current = id;
      open(false);
      edit([]);
      notify('');
    }
    const result = await api('drafts/' + id);
    if (current.current === id) {
      setDraft(result);
      if (!result.approved && result.outline)
        edit((prev) => (prev.length && !reset ? prev : result.outline));
    }
  }, []);
  const refresh = useCallback(async () => {
    const workspace = await api(base + '/workspace');
    setData(workspace);
    pick((v) => v || workspace.materials[0]?.id || '');
    return workspace;
  }, [base]);
  useEffect(() => {
    refresh()
      .then((w) => {
        if (w.drafts.length) void load(w.drafts[0].id, true);
      })
      .catch((e) => fail(e.message));
    api('models')
      .then((m) => models(m.available))
      .catch((e) => fail(e.message));
  }, [refresh, load]);
  const pending = (draft?.tasks || []).filter((t: Data) =>
    ['pending_dispatch', 'queued', 'running', 'retry_wait', 'cancel_requested'].includes(t.status),
  );
  const watchId = (pending.find((t: Data) => t.type !== 'thumbnail') || pending[0])?.id;
  useEffect(() => {
    if (!watchId || !draft) return;
    const id = draft.id;
    const sync = () => load(id).catch((e) => fail(e.message));
    const stop = watch('tasks/' + watchId, (kind, d) => {
      if (
        kind === 'status' &&
        d.executionVersion === draft.tasks.find((task: Data) => task.id === watchId)?.executionVersion &&
        ['succeeded', 'failed', 'waiting_approval', 'cancelled'].includes(d.status)
      )
        void sync();
    });
    const timer = setInterval(sync, 4000);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [watchId, draft?.id, load]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    fail('');
    notify('');
    try {
      await action();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const path = 'drafts/' + draft?.id;
  const call = async (suffix: string, body: Data = {}, method = 'POST') => {
    const result = await api(path + suffix, body, method);
    await load(draft!.id);
    return result;
  };
  function change(i: number, patch: Partial<Outline>) {
    edit(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }
  function create() {
    void run(async () => {
      const input = {
        courseId: course.id,
        materialId: material,
        mode,
        overview,
        title: course.title + ' · ' + mode,
        model,
      };
      const signature = JSON.stringify(input);
      const cache = sessionStorage.getItem('lastSubmission');
      const old = cache ? JSON.parse(cache) : null;
      requestKey.current = old?.signature === signature ? old.key : crypto.randomUUID();
      sessionStorage.setItem('lastSubmission', JSON.stringify({ signature, key: requestKey.current }));
      const t = await api('tasks', input, 'POST', requestKey.current);
      sessionStorage.removeItem('lastSubmission');
      await refresh();
      await load(t.resourceId, true);
    });
  }
  const retry = (id: string) =>
    run(async () => {
      await api('tasks/' + id + '/retry', {});
      await load(draft!.id);
    });
  return (
    <>
      <div className="row">
        <h1>{course.title}</h1>
        <span className="spacer" />
        <small>
          {course.history ? '新版选课码' : '选课码'}　<b>{course.code}</b>
        </small>
      </div>
      {error && <p role="alert">{error}</p>}
      {message && <p className="notice">{message}</p>}
      {preview && draft?.pages[0]?.video_id ? (
        <Player pages={draft.pages} close={() => open(false)} />
      ) : (
        <>
          <details className="create" open={!draft}>
            <summary>生成课件</summary>
            <div className="row">
              <label className="upload">
                ＋ 上传资料
                <input
                  type="file"
                  accept=".md,.txt,.pdf,.docx,.pptx"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    void run(async () => {
                      const form = new FormData();
                      form.append('file', f);
                      const item = await api(base + '/materials', form);
                      pick(item.id);
                      await refresh();
                    });
                  }}
                />
              </label>
              <select
                aria-label="课程资料"
                className="spacer"
                value={material}
                onChange={(e) => pick(e.target.value)}
              >
                <option value="">选择资料</option>
                {data?.materials.map((m: Data) => (
                  <option value={m.id} key={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
              <select aria-label="生成模型" value={model} onChange={(e) => switchModel(e.target.value)}>
                {available.map((x) => (
                  <option key={x} value={x}>
                    {x === 'default' ? '默认模型' : x}
                  </option>
                ))}
              </select>
            </div>
            <label>
              本节课概述
              <textarea
                placeholder="输入学习目标和随堂题的位置"
                value={overview}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <div className="row">
              {modes.map((m, i) => (
                <button
                  key={m}
                  className={i > 1 ? 'trial' : ''}
                  aria-pressed={m === mode}
                  onClick={() => choose(m)}
                >
                  {m}
                </button>
              ))}
              <span className="spacer" />
              <button
                className="primary"
                disabled={!overview.trim() || !material || busy}
                onClick={create}
              >
                生成大纲 →
              </button>
            </div>
          </details>
          {data?.drafts.length > 0 && (
            <select
              className="picker"
              aria-label="选择草稿"
              value={draft?.id || ''}
              onChange={(e) => run(() => load(e.target.value, true))}
            >
              {data!.drafts.map((d: Data, i: number) => (
                <option key={d.id} value={d.id}>
                  草稿 {data!.drafts.length - i}　{d.title}
                </option>
              ))}
            </select>
          )}
          {draft && (
            <section className="sheet">
              {pending.length > 0 && (
                <div className="row">
                  <div className="wheel" />
                  <span>
                    {pending.find((v: Data) => v.id === watchId).status === 'pending_dispatch'
                      ? '任务已保存，等待投递'
                      : '正在处理'}{' '}
                    · {pending.length} 项
                  </span>
                  <button
                    onClick={() =>
                      run(async () => {
                        await api('tasks/' + watchId + '/cancel', {});
                        await load(draft.id);
                      })
                    }
                  >
                    取消当前任务
                  </button>
                </div>
              )}
              {draft.tasks
                .filter(
                  (t: Data) => ['failed', 'cancelled'].includes(t.status) && t.type !== 'thumbnail',
                )
                .map((t: Data) => (
                  <div key={t.id} role="alert" className="row">
                    {t.type}　{names[t.errorCode] || t.errorCode || '已取消'}
                    <button onClick={() => retry(t.id)}>重试此项</button>
                  </div>
                ))}
              {!draft.approved && lines.length > 0 && (
                <>
                  <h2>教学大纲</h2>
                  {draft.mode.startsWith('高保真') && !draft.previews?.length && (
                    <small>当前未启用原稿缩略图服务。高保真视频需连接 ONLYOFFICE。</small>
                  )}
                  {draft.tasks.some((t: Data) => t.type === 'thumbnail' && t.status === 'failed') && (
                    <p role="alert">
                      部分缩略图未就绪。
                      <button
                        onClick={() =>
                          retry(
                            draft.tasks.find(
                              (t: Data) => t.type === 'thumbnail' && t.status === 'failed',
                            ).id,
                          )
                        }
                      >
                        重试首个失败项
                      </button>
                    </p>
                  )}
                  {lines.map((l, i) => (
                    <div className="outline row" key={i}>
                      {draft.previews?.[i]?.asset_id && (
                        <a href={media(draft.previews[i].asset_id)} target="_blank" rel="noreferrer">
                          <img
                            alt={'核对原稿第' + l.page + '页'}
                            width={100}
                            src={media(draft.previews[i].asset_id)}
                            loading="lazy"
                          />
                        </a>
                      )}
                      <small>
                        {draft.mode.startsWith('高保真') ? '原稿 ' : ''}
                        {String(l.page).padStart(2, '0')}
                      </small>
                      <input
                        aria-label="标题"
                        className="spacer"
                        value={l.title}
                        onChange={(e) => change(i, { title: e.target.value })}
                      />
                      <select
                        aria-label="学习要求"
                        className={'level level' + levels.indexOf(l.level)}
                        value={l.level}
                        onChange={(e) => change(i, { level: e.target.value as Outline['level'] })}
                      >
                        {levels.map((v) => (
                          <option key={v}>{v}</option>
                        ))}
                      </select>
                      <button aria-pressed={l.quiz} onClick={() => change(i, { quiz: !l.quiz })}>
                        {l.quiz ? '讲完后 · 随堂题 1 道 ×' : '＋ 随堂题'}
                      </button>
                    </div>
                  ))}
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await call('/approve', { lines, revision: draft.revision });
                      })
                    }
                  >
                    确认并生成课件 →
                  </button>
                </>
              )}
              {draft.approved && (
                <>
                  <div className="row">
                    <h2>逐页讲稿与原稿检查</h2>
                    <span className="spacer" />
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await call('/render');
                          open(true);
                        })
                      }
                    >
                      全屏打开 ↗
                    </button>
                    <button
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          const v = await call('/publish', { revision: draft.revision });
                          notify(
                            v.status === 'published'
                              ? '已发布到学生端。'
                              : '视频准备中，全部通过验证后请再次确认发布。',
                          );
                        })
                      }
                    >
                      发布课件
                    </button>
                  </div>
                  {preview && <p>正在准备第一页，完成后自动打开预览。</p>}
                  {draft.pages.map((p: Data) => (
                    <Script
                      key={p.id + '-' + p.revision + '-' + !!p.content}
                      page={p}
                      save={(b) =>
                        run(async () => {
                          await call('/pages/' + p.id, { ...b, revision: p.revision }, 'PATCH');
                        })
                      }
                    />
                  ))}
                </>
              )}
            </section>
          )}
        </>
      )}
      <Chat
        courseId={course.id}
        draft={draft?.approved ? draft : undefined}
        changed={(id) => void load(id)}
      />
    </>
  );
}
