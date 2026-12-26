'use client';
import { useEffect, useRef, useState } from 'react';
import { api, watch, type Data } from './client';
export function Chat({
  courseId,
  publication,
  historyId,
  draft,
  changed,
}: {
  courseId: string;
  publication?: string;
  historyId?: string;
  draft?: Data;
  changed?: (id: string) => void;
}) {
  const [items, messages] = useState<Data[]>([]),
    [text, setText] = useState(''),
    [pending, stream] = useState(''),
    [busy, lock] = useState(false),
    [session, useSessionValue] = useState<Data>();
  const [render, allow] = useState(false);
  useEffect(() => allow(false), [draft?.id, draft?.revision]);
  const stop = useRef<() => void>(() => {});
  useEffect(() => {
    let mounted = true;
    api('agent/sessions')
      .then(async (xs) => {
        const found = xs
          .filter(
            (x: Data) =>
              x.course_id === courseId &&
              (x.history_id || null) === (historyId || null) &&
              (!publication || x.publication_id === publication),
          )
          .at(-1);
        if (found && mounted) {
          useSessionValue(found);
          const a = await api('agent/sessions/' + found.id + '/messages');
          if (mounted) messages(a);
        }
      })
      .catch((e) => stream(e.message));
    return () => {
      mounted = false;
      stop.current();
    };
  }, [courseId, publication, historyId]);
  async function send() {
    lock(true);
    stream('');
    try {
      const s = session || (await api('agent/sessions', { courseId, historyId }));
      const url = 'agent/sessions/' + s.id + '/messages';
      const operation =
        render && draft ? { kind: 'render', draftId: draft.id, revision: draft.revision } : undefined;
      const task = await api(
        url,
        { revision: s.revision, text, operation },
        'POST',
        crypto.randomUUID(),
      );
      allow(false);
      useSessionValue({ ...s, revision: s.revision + 1 });
      messages([...items, { role: 'user', body: text }]);
      setText('');
      stop.current = watch('tasks/' + task.id, (kind, d) => {
        if (kind === 'message' && d.operation?.draftId) changed?.(d.operation.draftId);
        if (kind === 'delta') stream((v) => v + d.text);
        if (kind === 'status' && ['failed', 'succeeded', 'cancelled'].includes(d.status)) {
          stop.current();
          lock(false);
          stream(d.errorCode || '');
          api(url)
            .then(messages)
            .catch((e) => stream(e.message));
        }
      });
    } catch (e) {
      stream((e as Error).message);
      lock(false);
    }
  }
  return (
    <details className="chat">
      <summary>课堂助手</summary>
      {items.slice(-8).map((m, i) => (
        <p key={i}>
          <b>{m.role === 'user' ? '我' : '助手'}　</b>
          {m.body}
        </p>
      ))}
      <p>{pending}</p>
      {draft && (
        <label className="row">
          <input
            style={{ width: 16 }}
            type="checkbox"
            disabled={busy}
            checked={render}
            onChange={(e) => allow(e.target.checked)}
          />
          本轮允许助手录制当前草稿（版本 {draft.revision}）
        </label>
      )}
      <div className="row">
        <input placeholder="就这门课提问" value={text} onChange={(e) => setText(e.target.value)} />
        <button className="primary" disabled={busy || !text.trim()} onClick={send}>
          {busy ? '回答中' : '发送'}
        </button>
      </div>
    </details>
  );
}
