'use client';
import { useState } from 'react';
import { request, csrf } from './platform';
import { type Data } from './client';
export function PersonalModel() {
  const url = 'users/me/model-config';
  const [data, put] = useState<Data>(),
    [message, say] = useState(''),
    [busy, lock] = useState(false);
  async function load() {
    try {
      put(await request(url));
    } catch (e) {
      say((e as Error).message);
    }
  }
  async function save(form?: HTMLFormElement) {
    if (!form && !confirm('将清除账号下的所有个人模型配置，确认继续吗？')) return;
    lock(true);
    try {
      const v = form ? new FormData(form) : undefined;
      await request(url, {
        method: v ? 'PUT' : 'DELETE',
        headers: { 'Content-Type': 'application/json', ...(await csrf()) },
        body: v
          ? JSON.stringify({ llm: { ...Object.fromEntries(v), useInPilot: v.has('useInPilot') } })
          : undefined,
      });
      put(undefined);
      say('设置已更新');
      await load();
    } catch (e) {
      say((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>个人模型配置</summary>
      <p role="status">{message}</p>
      {data && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(e.currentTarget);
          }}
        >
          <label>
            服务地址
            <input
              required
              type="url"
              name="baseUrl"
              defaultValue={data.llm?.baseUrl || 'https://api.deepseek.com'}
            />
          </label>
          <label>
            模型名
            <input required name="model" defaultValue={data.llm?.model || ''} />
          </label>
          <label>
            API 密钥
            <input
              type="password"
              autoComplete="off"
              name="apiKey"
              required={!data.llm?.apiKeySet}
              placeholder={data.llm?.apiKeySet ? '已设置，留空沿用' : ''}
            />
          </label>
          <label>
            <input
              style={{ width: 16 }}
              name="useInPilot"
              type="checkbox"
              defaultChecked={data.llm?.useInPilot}
            />
            在新版助手及默认课件模型上使用，费用由个人账号承担
          </label>
          <small>原工作区按已保存的个人设置调用。新版未勾选时使用平台模型。</small>
          <button disabled={busy}>保存模型</button>
          {!!Object.keys(data).length && (
            <button type="button" disabled={busy} onClick={() => save()}>
              清除全部配置
            </button>
          )}
        </form>
      )}
    </details>
  );
}
