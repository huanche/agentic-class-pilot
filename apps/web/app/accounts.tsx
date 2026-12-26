'use client';
import { useState, type FormEvent } from 'react';
import { base, linked, type Data } from './client';
import { PersonalModel } from './personal-model';
import { request, csrf } from './platform';
async function write(path: string, data: Data, patch = false) {
  return request(path, {
    method: patch ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(patch ? await csrf() : {}) },
    body: JSON.stringify(data),
  });
}
export function AccountForm({ reset = false }: { reset?: boolean }) {
  const [email, change] = useState(''),
    [status, notify] = useState(''),
    [busy, set] = useState(false),
    [done, finish] = useState(false);
  if (!linked) return <a href={base || '/'}>返回课堂工作台</a>;
  async function send() {
    set(true);
    notify('');
    try {
      const r = await write(
        reset ? 'password-recovery/' + encodeURIComponent(email) : 'users/send-verification-code',
        { email },
      );
      notify(r.message);
    } catch (e) {
      notify((e as Error).message);
    } finally {
      set(false);
    }
  }
  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    set(true);
    notify('');
    try {
      await write(
        reset ? 'reset-password' : 'users/signup',
        Object.fromEntries(new FormData(e.currentTarget)),
      );
      finish(true);
    } catch (e) {
      notify((e as Error).message);
    } finally {
      set(false);
    }
  }
  return (
    <main
      className="signin"
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0,420px)', justifyContent: 'center' }}
    >
      <form onSubmit={save}>
        <small>AGENTIC CLASS PILOT</small>
        <h1>{reset ? '重置密码' : '注册账号'}</h1>
        {done ? (
          <p>{reset ? '密码已更新' : '已注册'}，请返回登录。</p>
        ) : (
          <>
            <label>
              邮箱
              <input
                value={email}
                onChange={(e) => change(e.target.value)}
                type="email"
                name="email"
                required
                autoComplete="email"
              />
            </label>
            <button type="button" onClick={send} disabled={!email.trim() || busy}>
              发送验证码
            </button>
            <label>
              邮箱验证码
              <input
                name="code"
                pattern="[0-9]{6}"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
              />
            </label>
            {!reset && (
              <>
                <label>
                  姓名
                  <input required name="full_name" maxLength={128} />
                </label>
                <label>
                  身份
                  <select name="role">
                    <option value="student">学生</option>
                    <option value="teacher">教师</option>
                  </select>
                </label>
              </>
            )}
            <label>
              新密码
              <input
                type="password"
                name={reset ? 'new_password' : 'password'}
                minLength={8}
                maxLength={128}
                autoComplete="new-password"
                required
              />
            </label>
            <p role="status">{status}</p>
            <button className="primary" disabled={busy}>
              {reset ? '保存密码' : '创建账号'}
            </button>
          </>
        )}
        <a href={base || '/'}>返回登录</a>
      </form>
    </main>
  );
}
export function Users() {
  const [users, list] = useState<Data[]>([]),
    [count, total] = useState(0),
    [offset, at] = useState(0),
    [error, fail] = useState('');
  async function load(skip: number) {
    fail('');
    try {
      const r = await request('users/?skip=' + skip + '&limit=30');
      list(r.data);
      total(r.count);
      at(skip);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  async function toggle(u: Data) {
    if (!confirm((u.is_active ? '停用' : '启用') + '该账号？')) return;
    try {
      await write('users/' + u.id, { is_active: !u.is_active }, true);
      await load(offset);
    } catch (e) {
      fail((e as Error).message);
    }
  }
  return (
    <details
      className="sheet"
      onToggle={(e) => {
        if (e.currentTarget.open) void load(0);
      }}
    >
      <summary>用户管理</summary>
      {error && <p role="alert">{error}</p>}
      {users.map((u) => (
        <div className="row outline" key={u.id}>
          <b className="spacer">{u.full_name || u.email}</b>
          {u.is_superuser ? '管理员' : u.role === 'teacher' ? '教师' : '学生'}
          {!u.is_superuser && <button onClick={() => toggle(u)}>{u.is_active ? '停用' : '启用'}</button>}
        </div>
      ))}
      <div className="row">
        <button disabled={!offset} onClick={() => load(offset - 30)}>
          上一页
        </button>
        <button disabled={offset + 30 >= count} onClick={() => load(offset + 30)}>
          下一页
        </button>
        共 {count} 人
      </div>
    </details>
  );
}
export function Settings() {
  const [message, say] = useState('');
  async function change(e: FormEvent<HTMLFormElement>, password = false) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await write(
        password ? 'users/me/password' : 'users/me',
        Object.fromEntries(new FormData(form)),
        true,
      );
      form.reset();
      say('已保存');
    } catch (e) {
      say((e as Error).message);
    }
  }
  return (
    <>
      <PersonalModel />
      <details>
        <summary>账号设置</summary>
        <form onSubmit={(e) => change(e)}>
          <label>
            姓名
            <input name="full_name" required maxLength={128} />
          </label>
          <button>修改姓名</button>
        </form>
        <form onSubmit={(e) => change(e, true)}>
          <label>
            原密码
            <input name="current_password" type="password" autoComplete="current-password" required />
          </label>
          <label>
            新密码
            <input
              name="new_password"
              type="password"
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              required
            />
          </label>
          <button>修改密码</button>
        </form>
        <p role="status">{message}</p>
      </details>
    </>
  );
}
