import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Failure, type Page } from '../contracts/index';
import { receipt } from '../model-provider/index';
import type { Task } from '../database/schema';
import { pageContext, queueVideos, type Report, type Commit } from '../courseware/index';
import { store, index, read } from '../storage/index';
import { sql, json } from '../database/index';
import { owner } from '../queue/index';
const run = promisify(execFile);
export async function temporary<T>(fn: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'pilot-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function probe(path: string, signal: AbortSignal, video = false) {
  const out = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration:stream=codec_type,codec_name',
      '-of',
      'json',
      path,
    ],
    { signal, windowsHide: true },
  );
  const data = JSON.parse(out.stdout);
  const duration = Number(data.format.duration);
  if (
    !(duration > 0) ||
    !data.streams.some((s: any) => s.codec_type === 'audio') ||
    (video && !data.streams.some((s: any) => s.codec_name === 'h264'))
  )
    throw new Failure('INVALID_MEDIA', true);
  await run('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', path, '-f', 'null', '-'], {
    signal,
    windowsHide: true,
  });
  return duration;
}
export const speakable = (text: string) =>
  text
    .replace(/\bprintf\b/gi, 'print f')
    .replace(/\bscanf\b/gi, 'scan f')
    .replace(/\bint\b/g, '整数型')
    .replace(/\bvoid\b/g, '空类型')
    .replace(/\bsizeof\b/gi, 'size of')
    .replace(/\bNULL\b/g, '空指针')
    .replace(/!=/g, ' 不等于 ')
    .replace(/(\w+)\[(\d+)\]/g, '$1 下标 $2')
    .replace(/\+\+/g, ' 自增 ')
    .replace(/==/g, ' 等于 ')
    .replace(/<=/g, '小于等于')
    .replace(/>=/g, '大于等于')
    .replace(/\s+/g, ' ')
    .trim();
export type Cue = { start: number; end: number; text: string; id: string };
async function synth(t: Task, text: string, dir: string, i: number, signal: AbortSignal) {
  const file = join(dir, i + '.wav'),
    url = process.env.TTS_URL;
  if (url) {
    const ref = await receipt(t, 'speech-' + i, 'tts', process.env.TTS_VOICE || 'default', async (k) => {
      const r = await fetch(url, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          'idempotency-key': k,
          ...(process.env.TTS_KEY ? { Authorization: 'Bearer ' + process.env.TTS_KEY } : {}),
        },
        body: JSON.stringify({
          input: text,
          voice: process.env.TTS_VOICE || 'default',
          model: process.env.TTS_MODEL || 'tts-1',
          response_format: 'wav',
        }),
      });
      if (r.status === 429) throw new Failure('RATE_LIMIT', true);
      if (!r.ok) throw Error('Provider error');
      const bytes = Buffer.from(await r.arrayBuffer());
      await writeFile(file, bytes);
      await probe(file, signal);
      const { db } = await import('../database/index');
      return {
        value: await index(db, await store(t.course_id, 'fragment', 'audio/wav', bytes)),
        tokens: 0,
      };
    });
    await writeFile(file, (await read(ref, t.course_id)).data);
  } else if (process.platform === 'win32') {
    // Speech goes to the WAV file only. No speaker or system-volume changes.
    await run(
      'powershell.exe',
      [
        '-NoLogo',
        '-NonInteractive',
        '-NoProfile',
        '-Command',
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; try {$s.SelectVoiceByHints([System.Speech.Synthesis.VoiceGender]::NotSet,[System.Speech.Synthesis.VoiceAge]::NotSet,0,[Globalization.CultureInfo]::GetCultureInfo('zh-CN'));$s.SetOutputToWaveFile($env:PILOT_WAVE);$s.Speak($env:PILOT_SPEECH)} finally {$s.Dispose()}",
      ],
      { env: { ...process.env, PILOT_WAVE: file, PILOT_SPEECH: text }, windowsHide: true, signal },
    );
  } else await run('espeak-ng', ['-v', 'cmn', '-w', file, '--', text], { signal, windowsHide: true });
}
export async function speech(t: Task, signal: AbortSignal, report: Report): Promise<Commit> {
  const p = await pageContext(t);
  const content: Page = p.content;
  return temporary(async (dir) => {
    let time = 0;
    const cues: Cue[] = [];
    for (const [i, seg] of content.segments.entries()) {
      signal.throwIfAborted();
      await synth(t, speakable(seg.text), dir, i, signal);
      const delay = seg.delay ? seg.delay + 160 : 0;
      await run(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-i',
          i + '.wav',
          '-ar',
          '24000',
          '-ac',
          '1',
          '-af',
          'adelay=' + delay + ':all=1',
          'part' + i + '.wav',
        ],
        { cwd: dir, windowsHide: true, signal },
      );
      const duration = await probe(join(dir, 'part' + i + '.wav'), signal);
      cues.push({ id: seg.id, text: seg.text, start: time + delay / 1000, end: time + duration });
      time += duration;
      await report('progress', {
        progress: Math.round((90 * (i + 1)) / content.segments.length),
        step: '配音',
      });
    }
    await writeFile(join(dir, 'concat.txt'), cues.map((_, i) => 'file part' + i + '.wav').join('\n'));
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'concat',
        '-i',
        'concat.txt',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        'out.m4a',
      ],
      { cwd: dir, signal, windowsHide: true },
    );
    await probe(join(dir, 'out.m4a'), signal);
    const asset = await store(t.course_id, 'audio', 'audio/mp4', await readFile(join(dir, 'out.m4a')));
    return async (tx) => {
      const audio = await index(tx, asset);
      await tx.execute(sql`update page set audio_id=${audio},captions=${json(cues)} where id=${p.id}`);
      await queueVideos(tx, p.draft_id, owner(t));
      return { audio, duration: time };
    };
  });
}
