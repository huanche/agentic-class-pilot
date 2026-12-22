'use client';
import { useEffect, useState, useRef } from 'react';
import { api, media, type Data } from './client';
import { stages } from '../../../packages/contracts/index';
export function Player({
  pages,
  publication,
  close,
  initial = 0,
}: {
  pages: Data[];
  publication?: string;
  close: () => void;
  initial?: number;
}) {
  const [p, select] = useState(initial),
    [pos, setPos] = useState(0),
    [cc, captions] = useState(true),
    [rate, speed] = useState(1),
    [quiz, showQuiz] = useState(false),
    [feedback, setFeedback] = useState(''),
    [error, setError] = useState(''),
    [progress, setLearning] = useState<Data>(),
    [answer, response] = useState('');
  const restore = useRef<{ id: string; time: number } | null>(null);
  const player = useRef<HTMLVideoElement>(null),
    shell = useRef<HTMLDivElement>(null),
    saving = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function showControls() {
    clearTimeout(timer.current);
    shell.current?.classList.remove('idle');
    timer.current = setTimeout(() => {
      if (player.current && !player.current.paused) shell.current?.classList.add('idle');
    }, 2600);
  }
  useEffect(() => () => clearTimeout(timer.current), []);
  const current = pages[p] || pages[0],
    question = current?.content?.quiz;
  const next = pages[p + 1]?.video_id;
  const cue = current?.captions?.find((c: Data) => pos >= c.start && pos < c.end);
  useEffect(() => {
    if (publication)
      api('learning/' + publication)
        .then((v) => {
          setLearning(v);
          restore.current = { id: pages[v.cursor - 1]?.video_id, time: v.seconds };
          select(v.cursor - 1);
          if (v.cursor === p + 1 && player.current?.readyState) {
            player.current.currentTime = v.seconds;
            restore.current = null;
          }
        })
        .catch((e) => setError(e.message));
  }, [publication]);
  useEffect(() => {
    if (player.current) player.current.playbackRate = rate;
  }, [p, rate]);
  async function save(advance = false) {
    if (!progress || saving.current) return;
    saving.current = true;
    try {
      const data = await api('learning/' + publication + '/progress', {
        revision: progress.revision,
        seconds: player.current?.currentTime ?? pos,
        page: p + 1,
        advance,
        response: answer,
      });
      setLearning({ ...progress, ...data });
      if (advance) response('');
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      saving.current = false;
    }
  }
  function go(i: number) {
    if (!pages[i]) return;
    if (player.current && !player.current.paused) {
      player.current.pause();
      void save();
    }
    restore.current = null;
    select(i);
    showQuiz(false);
    setFeedback('');
    setPos(0);
    setError('');
  }
  async function grade(choice: number) {
    try {
      const result = publication
        ? await api('learning/' + publication + '/quiz', { page: p + 1, choice })
        : { correct: choice === question.answer, explanation: question.explanation };
      setFeedback((result.correct ? '回答正确。' : '再想一想。') + result.explanation);
      await save();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <section className="viewer">
      <div className="row">
        <button
          onClick={() => {
            void save();
            close();
          }}
        >
          ← 返回课程
        </button>
        <h2>{current?.content?.title}</h2>
        <small>
          {p + 1} / {pages.length}
        </small>
      </div>
      <div
        className="screen"
        ref={shell}
        onPointerMove={showControls}
        onPointerDown={showControls}
        onKeyDown={showControls}
      >
        {current?.video_id ? (
          <video
            key={current.video_id}
            ref={player}
            src={media(current.video_id)}
            controls
            controlsList="nofullscreen"
            playsInline
            preload="auto"
            onLoadedMetadata={(e) => {
              e.currentTarget.playbackRate = rate;
              if (restore.current?.id === current.video_id && restore.current) {
                e.currentTarget.currentTime = restore.current.time;
                restore.current = null;
              }
            }}
            onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)}
            onError={() => setError('视频读取失败，请检查连接后重试')}
            onPlay={showControls}
            onPause={() => {
              showControls();
              void save();
            }}
            onEnded={() => {
              void save();
              if (question) showQuiz(true);
            }}
          />
        ) : (
          <div className="empty">此页正在准备中</div>
        )}
        {next && <video hidden muted preload="auto" src={media(next)} />}
        {cc && cue && !quiz && <div className="caption">{cue.text}</div>}
        {quiz && question && (
          <section className="questions">
            <small>随堂练习</small>
            <h2>{question.question}</h2>
            {question.options.map((o: string, i: number) => (
              <button key={i} disabled={!!feedback} onClick={() => grade(i)}>
                {String.fromCharCode(i + 65)}　{o}
              </button>
            ))}
            <p>{feedback}</p>
            <button onClick={() => showQuiz(false)}>返回视频</button>
          </section>
        )}
        <div className="bar row">
          <select
            aria-label="课程目录"
            className="catalog"
            value={p}
            onChange={(e) => go(Number(e.target.value))}
          >
            {pages.map((x, i) => (
              <option key={x.id} value={i}>
                {i + 1}. {x.content?.title || x.spec?.title} · {x.video_id ? '可播放' : '准备中'}
              </option>
            ))}
          </select>
          <button disabled={!p} onClick={() => go(p - 1)}>
            ‹ 上一页
          </button>
          <button disabled={p + 1 === pages.length} onClick={() => go(p + 1)}>
            下一页 ›
          </button>
          {question && (
            <button
              onClick={() => {
                player.current?.pause();
                showQuiz(true);
              }}
            >
              随堂题
            </button>
          )}
          <span className="spacer" />
          <button aria-pressed={cc} onClick={() => captions(!cc)}>
            字幕{cc ? '开' : '关'}
          </button>
          <select aria-label="倍速" value={rate} onChange={(e) => speed(+e.target.value)}>
            {[0.75, 1, 1.25, 1.5, 2].map((r) => (
              <option key={r} value={r}>
                {r}×
              </option>
            ))}
          </select>
          <button
            onClick={() =>
              document.fullscreenElement ? document.exitFullscreen() : shell.current?.requestFullscreen()
            }
          >
            全屏
          </button>
        </div>
      </div>
      {error && <p role="alert">{error}</p>}
      {progress && (
        <div className="lesson">
          <b>{stages[progress.stage]}</b>　已看 {progress.completed.length} / {pages.length} 页
          {progress.stage > 0 && progress.stage < 6 && (
            <textarea
              value={answer}
              placeholder={'填写你的' + stages[progress.stage] + '内容'}
              onChange={(e) => response(e.target.value)}
            />
          )}
          {progress.stage < 6 && (
            <button className="primary" onClick={() => save(true)}>
              进入{stages[progress.stage + 1]} →
            </button>
          )}
        </div>
      )}
    </section>
  );
}
