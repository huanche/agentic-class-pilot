export const base = process.env.NEXT_PUBLIC_PILOT_BASE || '';
export const linked = process.env.NEXT_PUBLIC_PLATFORM_SESSION === '1';
export type Data = Record<string, any>;
export const names: Record<string, string> = {
  PUBLICATION_CHANGED: '课件已更新，请重新进入课堂',
  INVALID_PAGE: '当前页面与发布内容不匹配',
  LOGIN_REQUIRED: '请先登录',
  INVALID_CREDENTIALS: '邮箱或密码不正确',
  ACCOUNT_EXISTS: '账号已存在',
  INVALID_CODE: '选课码无效',
  INVALID_INPUT: '请检查必填内容',
  STALE_VERSION: '内容已更新，请刷新后再试',
  QUIZ_REQUIRED: '请先完成随堂题',
  LEARNING_INCOMPLETE: '请先看完全部页面',
  SESSION_BUSY: '上一轮仍在回答',
  FORBIDDEN: '当前账号无权查看',
  PPTX_REQUIRED: '高保真模式需要 PPTX 原稿',
  TEXT_OR_OCR_REQUIRED: '没有提取到文字，请检查原稿文字层或备注',
  ONLYOFFICE_NOT_CONFIGURED: '原稿播放服务尚未配置',
  VERIFY_PROVIDER_RESULT: '需核对上次模型调用结果，已暂停重复调用',
  RESPONSE_REQUIRED: '请先填写本阶段的学习记录',
  PLATFORM_UNAVAILABLE: '课程中心暂时不可用，请稍后再试',
  SERVICE_ERROR: '服务暂不可用，请稍后重试',
};
export async function api(path: string, body?: any, method?: string, key?: string) {
  const multi = body instanceof FormData;
  const r = await fetch(base + '/api/' + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: {
      ...(body && !multi ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: multi ? body : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await r.json().catch(() => ({ error: '请求中断，请重试' }));
  if (!r.ok) throw Error(names[data.error] || data.error || '请求失败');
  return data;
}
export function watch(path: string, callback: (kind: string, data: Data) => void) {
  const source = new EventSource(base + '/api/' + path + '/events');
  for (const kind of ['status', 'progress', 'message', 'tool', 'delta'])
    source.addEventListener(kind, (e: MessageEvent) => callback(kind, JSON.parse(e.data)));
  return () => source.close();
}
export const media = (id: string) => base + '/api/files/' + id;
