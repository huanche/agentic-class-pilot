import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
const root = process.env.TEST_BASE || 'http://127.0.0.1:3411/api';
if (!/^http:\/\/(localhost|127\.0\.0\.1|api):\d+\/api$/.test(root)) throw Error('Local tests only');
export class Client {
  cookie = '';
  async raw(path: string, body?: any, key?: string, method?: string) {
    const multi = body instanceof FormData;
    const res = await fetch(root + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: {
        cookie: this.cookie,
        ...(key ? { 'idempotency-key': key } : {}),
        ...(!multi && body ? { 'content-type': 'application/json' } : {}),
      },
      body: multi ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (res.headers.has('set-cookie')) this.cookie = res.headers.get('set-cookie')!.split(';')[0];
    return res;
  }
  async call(path: string, body?: any, key?: string, method?: string) {
    const res = await this.raw(path, body, key, method);
    const data = await res.json();
    assert.ok(res.ok, path + ' ' + res.status + ' ' + JSON.stringify(data).slice(0, 120));
    return data;
  }
  async login(role = 'teacher') {
    const status = await this.call('/health');
    assert.equal(status.model, 'mock', 'Run test fixtures with MODEL_PROVIDER=mock');
    assert.equal(status.synthetic, true, 'External model or speech configured');
    const account = { email: randomUUID() + '@example.invalid', password: randomUUID() };
    await this.call('/auth/register', { ...account, role });
    return this.call('/auth/login', account);
  }
  async draft(mode = 'AI 课件（测试）', text = '数组的定义\n---\n数组下标\n---\n数组求和') {
    const c = await this.call('/courses', { title: '数组与下标 · 本地验收' });
    const form = new FormData();
    form.set('file', new Blob([text]), 'array.md');
    const m = await this.call('/courses/' + c.id + '/materials', form);
    const input = {
      courseId: c.id,
      materialId: m.id,
      title: '一维数组',
      mode,
      overview: '掌握数组的定义',
    };
    return { c, input };
  }
  async poll(id: string, until: (d: any) => boolean, seconds = 130) {
    let d;
    const start = Date.now();
    while (Date.now() - start < seconds * 1000) {
      d = await this.call('/drafts/' + id);
      if (until(d)) return d;
      if (d.tasks.some((t: any) => t.status === 'failed'))
        throw Error('Failed ' + JSON.stringify(d.tasks.filter((t: any) => t.status === 'failed')));
      await wait(350);
    }
    throw Error('Timeout ' + JSON.stringify(d.tasks.map((t: any) => [t.type, t.status, t.errorCode])));
  }
  async follow(id: string) {
    const res = await this.raw('/tasks/' + id + '/events');
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let data = '';
    try {
      while (!data.match(/"status":"(succeeded|failed|waiting_approval|cancelled)"/)) {
        const v = await reader.read();
        if (v.done) break;
        data += v.value;
      }
      return data;
    } finally {
      await reader.cancel();
    }
  }
}
export { root };
