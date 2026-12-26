'use client';

import { useState } from 'react';
import { api, type Data } from './client';

// The existing platform issues its HttpOnly cookie. No bearer token is retained.
export async function request(path: string, options?: RequestInit) {
  const r = await fetch('/api/v1/' + path, {
    ...options,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  const data = await r.json().catch(() => null);
  if (!r.ok)
    throw Error(typeof data?.detail === 'string' ? data.detail : '课程中心暂时不可用，请稍后重试');
  return data;
}
export async function csrf() {
  const data = await request('login/session');
  if (!data?.csrfToken) throw Error('请重新登录');
  return { 'X-CSRF-Token': data.csrfToken };
}
export async function signIn(data: Record<string, FormDataEntryValue>) {
  await request('login/access-token', {
    method: 'POST',
    body: new URLSearchParams({
      username: String(data.email).trim(),
      password: String(data.password),
    }),
  });
  localStorage.setItem('platform_session_known', '1');
  return api('me');
}
export async function signOut() {
  await request('logout', { method: 'POST', headers: await csrf() });
  localStorage.removeItem('platform_session_known');
  localStorage.removeItem('access_token');
}
export async function joinCourse(data: Record<string, FormDataEntryValue>) {
  try {
    return await api('courses/join', data);
  } catch (e) {
    if ((e as Error).message !== '选课码无效') throw e;
    return request('enrollments/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  }
}
export function History({ course, teacher }: { course: Data; teacher: boolean }) {
  const [busy, set] = useState(false),
    [error, fail] = useState('');
  async function open() {
    set(true);
    fail('');
    try {
      const dest = await request(
        'courses/' + course.id + (teacher ? '/teacher-workspace' : '/student-workspace'),
        {
          method: 'POST',
          headers: teacher ? {} : await csrf(),
        },
      );
      const url = new URL(dest.url, window.location.origin);
      if (url.origin !== window.location.origin) throw Error('课堂地址不匹配，请从课程中心进入');
      window.location.assign(url.href);
    } catch (e) {
      fail((e as Error).message);
      set(false);
    }
  }
  return (
    <section className="row history">
      <button
        className={teacher || course.publication_id ? '' : 'primary'}
        onClick={open}
        disabled={busy}
      >
        {busy ? '正在打开…' : teacher ? '原课程资料与历史课件 ↗' : '继续原课堂学习 ↗'}
      </button>
      {error ? (
        <span role="alert">{error}</span>
      ) : (
        <small>
          {teacher ? '原稿、课件和发布记录保留在原工作区。' : '原课堂保留学习进度与讨论记录。'}
        </small>
      )}
    </section>
  );
}
