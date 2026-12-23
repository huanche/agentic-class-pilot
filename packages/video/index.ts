import { chromium, type Page as BrowserPage } from 'playwright-core';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { sql } from '../database/index';
import { owner } from '../queue/index';
import { type Page, Failure } from '../contracts/index';
import { pageContext, queueVideos, type Report, type Commit } from '../courseware/index';
import type { Task } from '../database/schema';
import { temporary, probe, type Cue } from '../tts/index';
import { index, read, store } from '../storage/index';
const run = promisify(execFile);
export function signedNative(id: string, expires: string) {
  const key = process.env.NATIVE_SECRET;
  if (!key || key.length < 32) throw new Failure('NATIVE_NOT_CONFIGURED');
  return createHmac('sha256', key)
    .update(id + '-' + expires)
    .digest('hex');
}
export async function nativeFrame(page: BrowserPage, draft: string, id: string) {
  const root = process.env.ONLYOFFICE_ORIGIN;
  if (!root) throw new Failure('ONLYOFFICE_NOT_CONFIGURED');
  const origin = new URL(root).origin;
  const expires = String(Date.now() + 300000);
  await page.context().addCookies([
    {
      name: 'agentedu_session',
      value: 'render.' + draft + '.' + expires + '.' + signedNative(draft, expires),
      url: origin,
      httpOnly: true,
    },
  ]);
  const url = origin + '/onlyoffice/frame?classroom=' + draft + '&scene=' + id;
  // A synthetic navigation has no network address space. Chromium then blocks
  // the real private iframe. Establish the gateway origin via the player first.
  const status = await page.goto(origin + '/onlyoffice/status', { timeout: 15000 });
  if (!status?.ok() || new URL(page.url()).origin !== origin || !(await status.json()).enabled)
    throw new Failure('NATIVE_NOT_READY', true);
  await page.setContent(
    '<style>*{margin:0;border:0}iframe{width:100vw;height:100vh}</style><iframe></iframe>',
  );
  await page.evaluate(
    ({ url, id }) =>
      new Promise<void>((ok, fail) => {
        const timer = window.setTimeout(() => fail(Error('NATIVE_FRAME_TIMEOUT')), 90000);
        const f = document.querySelector('iframe')!;
        const w = window as any;
        window.addEventListener('message', (e) => {
          if (e.source !== f.contentWindow || e.origin !== location.origin || e.data?.sceneId !== id)
            return;
          if (e.data.event === 'ready') {
            clearTimeout(timer);
            ok();
          }
          if (e.data.event === 'error') {
            fail(Error('NATIVE_FRAME_ERROR'));
            w.failed = true;
          }
          if (e.data.event === 'ack') w.step = e.data.id;
        });
        f.src = url;
      }),
    { url, id },
  );
}
export async function video(t: Task, signal: AbortSignal, report: Report): Promise<Commit> {
  const p = await pageContext(t),
    content: Page = p.content,
    cues: Cue[] = p.captions;
  return temporary(async (dir) => {
    const audio = await read(p.audio_id, t.course_id);
    await writeFile(join(dir, 'audio.m4a'), audio.data);
    const audioDuration = await probe(join(dir, 'audio.m4a'), signal);
    const browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH || undefined,
      headless: true,
      args: ['--mute-audio', '--disable-dev-shm-usage'],
    });
    const abort = () => {
      void browser.close().catch(() => {});
    };
    signal.addEventListener('abort', abort);
    const frames: string[] = [];
    let count = 0;
    try {
      signal.throwIfAborted();
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      if (content.native) await nativeFrame(page, p.draft_id, p.id);
      else {
        await page.setContent(
          '<style>body{font:30px "Microsoft YaHei","Noto Sans CJK SC",sans-serif;margin:0;padding:52px 78px;color:#172945;background:#f8faff}h1{font-size:42px;border-bottom:4px solid #3267bf;padding-bottom:18px;margin:0 0 24px}article{display:grid;gap:16px}section{padding:12px 24px;background:white;border-left:6px solid #c4d4ef;border-radius:8px;opacity:0;white-space:pre-wrap;overflow-wrap:anywhere}section.current{background:#e5efff;border-color:#2461bb}</style><h1></h1><article></article>',
        );
        await page.evaluate(async (c) => {
          document.querySelector('h1')!.textContent = c.title;
          for (const seg of c.segments) {
            const el = document.createElement('section');
            el.id = seg.id;
            el.textContent = seg.label;
            document.querySelector('article')!.append(el);
          }
          await document.fonts.ready;
          let size = 30;
          while (document.body.scrollHeight > 720 && size > 16) {
            size--;
            document.body.style.fontSize = size + 'px';
          }
          if (document.body.scrollHeight > 720) throw Error('CANVAS_OVERFLOW');
        }, content);
      }
      await report('progress', { progress: 25, step: '画面和音频已就绪' });
      async function capture(duration: number) {
        signal.throwIfAborted();
        const filename = 'f' + count++ + '.jpg';
        await page.screenshot({ path: join(dir, filename), type: 'jpeg', quality: 94 });
        frames.push('file ' + filename + '\nduration ' + Math.max(0.04, duration).toFixed(4));
      }
      for (const [i, cue] of cues.entries()) {
        const delay = cue.start - (cues[i - 1]?.end || 0);
        if (content.native && cue.id.startsWith('onlyoffice-click-')) {
          await page.evaluate(
            ({ i, id }) => {
              document.querySelector('iframe')!.contentWindow!.postMessage(
                {
                  channel: 'agentic-native-pptx-v1',
                  sceneId: id,
                  command: 'seek',
                  step: i + 1,
                  id: i + 1,
                },
                location.origin,
              );
            },
            { i, id: p.id },
          );
          const start = Date.now();
          const initial = frames.length;
          while (
            !(await page.evaluate((n) => {
              if ((window as any).failed) throw Error('NATIVE_ERROR');
              return (window as any).step === n;
            }, i + 1))
          ) {
            if (Date.now() - start > Math.max(20000, delay * 1500))
              throw new Failure('NATIVE_TIMEOUT', true);
            await capture(0.05);
          }
          // Pin the settled frame to the spoken cue even when the renderer runs slower.
          const n = frames.length - initial;
          const kept = frames
            .splice(initial)
            .filter((_, k) => k % Math.max(1, Math.ceil(n / (delay * 20))) === 0);
          for (const frame of kept)
            frames.push(frame.split('\n')[0] + '\nduration ' + (delay / kept.length).toFixed(5));
        } else if (!content.native) {
          for (let k = 1; k <= 5; k++) {
            await page.evaluate(
              ({ id, k }) => {
                const el = document.getElementById(id)!;
                document.querySelector('.current')?.classList.remove('current');
                el.classList.add('current');
                el.style.opacity = String(k / 5);
                el.style.transform = 'translateY(' + (5 - k) * 3 + 'px)';
              },
              { id: cue.id, k },
            );
            await capture(delay / 5);
          }
        }
        await capture(cue.end - cue.start);
      }
    } finally {
      signal.removeEventListener('abort', abort);
      await browser.close();
    }
    await report('progress', { progress: 68, step: '合成与解码验证' });
    await writeFile(join(dir, 'frames.txt'), frames.join('\n') + '\nfile f' + (count - 1) + '.jpg\n');
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'concat',
        '-i',
        'frames.txt',
        '-i',
        'audio.m4a',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-threads',
        '2',
        '-vf',
        'fps=25,format=yuv420p',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        '-t',
        audioDuration.toFixed(5),
        'out.mp4',
      ],
      { cwd: dir, signal, windowsHide: true },
    );
    const duration = await probe(join(dir, 'out.mp4'), signal, true);
    if (Math.abs(duration - audioDuration) > 0.35 || Math.abs(cues.at(-1)!.end - duration) > 0.35)
      throw new Failure('MEDIA_DRIFT', true);
    const asset = await store(t.course_id, 'video', 'video/mp4', await readFile(join(dir, 'out.mp4')));
    return async (tx) => {
      const video = await index(tx, asset);
      await tx.execute(sql`update page set video_id=${video} where id=${p.id}`);
      if (p.n === 1) await queueVideos(tx, p.draft_id, owner(t));
      return { video, duration };
    };
  });
}
