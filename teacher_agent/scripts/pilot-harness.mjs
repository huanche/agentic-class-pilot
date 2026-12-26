// Stdin/stdout adapter for the installed Next editor. The agent actually
// executes in the teacher BullMQ Worker, with a scoped course and no write grant.
import { basename } from 'node:path';
import { text } from 'node:stream/consumers';

try {
  const prompt = await text(process.stdin);
  const url = new URL('/api/v1/internal/teacher/pi-turn', process.env.PLATFORM_AUTH_URL);
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(150000),
    headers: {
      'Content-Type': 'application/json',
      'x-teacher-service-key': process.env.PLATFORM_SERVICE_KEY,
    },
    body: JSON.stringify({
      course: basename(process.cwd()),
      session: process.env.DSH_SESSION_ID,
      text: prompt.slice(-16000),
    }),
  });
  if (!response.ok) throw new Error('Teacher worker unavailable');
  const data = await response.json();
  if (!data.text) throw new Error('Missing teacher response');
  process.stdout.write(data.text);
} catch {
  // A lost acknowledgement must not trigger a second, directly billed LLM call.
  process.stdout.write('本次助手请求未能确认完成，请在任务列表检查后再试。');
}
