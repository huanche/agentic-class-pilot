import JSZip from 'jszip';
import { DOMParser } from '@xmldom/xmldom';
import { posix } from 'node:path';
import { z } from 'zod';
import {
  compatiblePptx,
  nativeClickManifest,
} from '../../teacher_agent/services/onlyoffice/pptx-compat.mjs';
import { produce } from '../model-provider/index';
import {
  Failure,
  field,
  line,
  examination,
  requireThat,
  type Page,
  type Source,
  type Outline,
} from '../contracts/index';
import { sql, db, all, one, json, type Tx } from '../database/index';
import type { Task } from '../database/schema';
import { owner, submit } from '../queue/index';
import { read, store, index } from '../storage/index';

export async function parse(name: string, data: Buffer) {
  const ext = posix.extname(name).toLowerCase();
  let pages: Source[] = [];
  let native: Buffer | undefined;
  if (ext === '.pptx') {
    const zip = await JSZip.loadAsync(data);
    const sizes = Object.values(zip.files).map((file) =>
      Number((file as any)._data?.uncompressedSize || 0),
    );
    requireThat(
      sizes.length < 16000 &&
        Math.max(...sizes) < 64000000 &&
        sizes.reduce((a, b) => a + b, 0) < 300000000,
      'ARCHIVE_TOO_LARGE',
      413,
    );
    const compatible = await compatiblePptx(data);
    // A final next-click hide without a following group is handled by slide navigation.
    native = compatible.bytes;
    const seq = await nativeClickManifest(compatible.bytes);
    const xml = async (path: string) =>
      new DOMParser().parseFromString(await zip.file(path)!.async('string'), 'application/xml');
    const rel = async (path: string) =>
      Array.from((await xml(path)).getElementsByTagName('Relationship'));
    const resolve = (path: string, file: string) =>
      posix.normalize(file.startsWith('/') ? file.slice(1) : posix.dirname(path) + '/' + file);
    const runs = async (path: string) =>
      Array.from((await xml(path)).getElementsByTagNameNS('*', 't'))
        .map((n) => n.textContent?.trim() || '')
        .filter(Boolean);
    const source = 'ppt/presentation.xml',
      rels = await rel('ppt/_rels/presentation.xml.rels');
    const ids = Array.from((await xml(source)).getElementsByTagNameNS('*', 'sldId'));
    for (const [i, id] of ids.entries()) {
      const file = resolve(
        source,
        rels.find((r) => r.getAttribute('Id') === id.getAttribute('r:id'))!.getAttribute('Target')!,
      );
      const slide = await runs(file),
        link = 'ppt/slides/_rels/' + posix.basename(file) + '.rels';
      const notes = zip.file(link)
        ? (await rel(link))
            .find((r) => r.getAttribute('Type')?.endsWith('/notesSlide'))
            ?.getAttribute('Target')
        : null;
      const note = notes
        ? (await runs(resolve(file, notes))).filter((s) => !/^\d+$/.test(s)).join('\n')
        : '';
      pages.push({
        page: i + 1,
        title: (slide[0] || note.slice(0, 55) || '第 ' + (i + 1) + ' 页').slice(0, 200),
        text: slide.join('\n').slice(0, 16000),
        notes: note.slice(0, 8000),
        clicks: seq[i].clicks,
      });
    }
  } else {
    let texts: string[] = [];
    if (ext === '.pdf') {
      const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
      const doc = await getDocument({ data: new Uint8Array(data), useSystemFonts: false }).promise;
      try {
        for (let i = 1; i <= doc.numPages; i++) {
          const page = await doc.getPage(i);
          texts.push(
            (await page.getTextContent()).items.map((x) => ('str' in x ? x.str : '')).join(' '),
          );
        }
      } finally {
        await doc.destroy();
      }
    } else if (ext === '.docx') {
      const zip = await JSZip.loadAsync(data);
      const source = zip.file('word/document.xml');
      if (!source || Number((source as any)._data?.uncompressedSize) > 16000000)
        throw new Failure('BAD_DOCUMENT');
      const file = await source.async('string');
      if (!file || file.length > 16000000) throw new Failure('BAD_DOCUMENT');
      texts =
        Array.from(new DOMParser().parseFromString(file, 'application/xml').getElementsByTagName('w:t'))
          .map((n) => n.textContent)
          .join(' ')
          .match(/[\s\S]{1,3000}/g) || [];
    } else if (['.txt', '.md'].includes(ext)) texts = data.toString().split(/\r?\n---+\r?\n|\f/);
    else throw new Failure('UNSUPPORTED_MATERIAL');
    pages = texts
      .filter((s) => s.trim())
      .map((text, i) => ({
        page: i + 1,
        title: text.trim().split('\n')[0].slice(0, 100),
        text: text.trim().slice(0, 16000),
        notes: '',
        clicks: [],
      }));
  }
  if (!pages.length || pages.length > 300 || pages.some((p) => !p.text && !p.notes))
    throw new Failure('TEXT_OR_OCR_REQUIRED');
  return { pages, native };
}
export type Report = (kind: string, data: unknown) => Promise<void>;
export type Commit = (tx: Tx) => Promise<unknown>;
export async function outline(t: Task, signal: AbortSignal, report: Report): Promise<Commit> {
  const d = await one(
    db,
    sql`select d.*,m.asset_id,m.name,m.parsed from draft d join material m on m.id=d.material_id where d.id=${t.resource_id}`,
  );
  let pages: Source[] = d.parsed?.pages;
  let asset: Awaited<ReturnType<typeof store>> | undefined;
  if (!pages) {
    const parsed = await parse(d.name, (await read(d.asset_id, t.course_id)).data);
    pages = parsed.pages;
    if (parsed.native)
      asset = await store(
        t.course_id,
        'native',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        parsed.native,
      );
  }
  if (d.mode.startsWith('高保真') && !asset && !d.parsed?.nativeId) throw new Failure('PPTX_REQUIRED');
  await report('progress', { progress: 40, step: '资料解析完成', count: pages.length });
  const example = pages.map(({ page, title }) => ({
    page,
    title,
    level: ['掌握', '了解'].find((level) => d.overview.includes(level + title)) || '熟悉',
    quiz: d.overview.includes(title + '后加'),
    goal: title,
  }));
  const prompt =
    '生成逐页教学大纲。学习要求仅用掌握、熟悉、了解。没有明确要求用熟悉。只在明确指定的小节后附加一道随堂题。保留所有原页和顺序。输出 JSON {"lines":[{"page":1,"title":"标题","level":"熟悉","quiz":false,"goal":"学习目标"}]}。本课要求 ' +
    d.overview +
    '。资料 ' +
    JSON.stringify(
      pages.map((p) => [p.page, p.title, p.text.slice(0, Math.floor(18000 / pages.length))]),
    );
  const result = z
    .object({ lines: z.array(line) })
    .parse(await produce(t, d.model, prompt, { lines: example }, signal));
  if (pages.length !== result.lines.length || result.lines.some((l, i) => l.page !== pages[i].page))
    throw new Failure('PAGE_ALIGNMENT');
  return async (tx) => {
    const nativeId = asset ? await index(tx, asset) : d.parsed?.nativeId;
    await tx.execute(
      sql`update material set parsed=${json({ pages, nativeId })} where id=${d.material_id}`,
    );
    await tx.execute(sql`update draft set outline=${json(result.lines)} where id=${d.id}`);
    if (d.mode.startsWith('高保真') && process.env.NATIVE_PREVIEWS === '1') {
      for (const page of pages) {
        const preview = await one(
          tx,
          sql`insert into source_preview(draft_id,n) values(${d.id},${page.page}) returning id`,
        );
        await submit(
          tx,
          owner(t),
          t.course_id,
          'thumbnail',
          preview.id,
          1,
          [nativeId, page.page],
          undefined,
          200 + page.page,
        );
      }
    }
    return { count: pages.length };
  };
}
export async function pageContext(t: Task) {
  return one(
    db,
    sql`select p.*,d.mode,d.model,d.overview,d.outline,m.parsed->'pages'->((p.spec->>'page')::int-1) as source,m.parsed->>'nativeId' native_id from page p join draft d on p.draft_id=d.id join material m on d.material_id=m.id where p.id=${t.resource_id}`,
  );
}
export async function generate(t: Task, signal: AbortSignal): Promise<Commit> {
  const p = await pageContext(t),
    s: Source = p.source,
    l: Outline = p.spec;
  const native = p.mode.startsWith('高保真');
  const rules = {
    掌握: '讲清原理，带学生走一个完整例子，最后指出常见错误。',
    熟悉: '讲清用途、步骤并给简短例子。',
    了解: '解释概念和适用场景，能辨认即可。',
  };
  const sections =
    native && s.clicks.length
      ? s.clicks.map((c) => c.description)
      : s.text
          .split(/[。\n]/)
          .filter(Boolean)
          .slice(0, 5);
  if (!sections.length) sections.push(s.notes || s.title);
  const prompt = [
    '你是整堂课的同一位教师。直接写口播，只有第一页可以问候。口语化解释代码、公式，不念符号。',
    demand(l),
    rules[l.level],
    p.overview,
    '前后文 ' + JSON.stringify(p.outline.slice(Math.max(0, p.n - 2), p.n + 1)),
    '原稿 ' + JSON.stringify(s).slice(0, 30000),
    native
      ? s.clicks.length
        ? '严格按每次原稿点击各写一段，数量为 ' + sections.length + '。卡片退出再讲正文。'
        : '这是静态原稿，整页只需一段口播。'
      : '给出1到6个有信息量的画面元素，每个元素配一段口播，先显示再讲。',
    l.quiz ? '附一题单选或判断，answer是从0开始的选项下标。口播不透露答案。' : '省略 quiz。',
    l.quiz
      ? '仅输出 JSON {"segments":[{"label":"画面短句","text":"口播"}],"quiz":{"question":"题干","options":["对","错"],"answer":0,"explanation":"解析"}}'
      : '仅输出 JSON {"segments":[{"label":"画面短句","text":"口播"}]}。',
  ].join('\n');
  const example = {
    segments: sections.map((v) => ({
      label: v.slice(0, 100) || l.title,
      text: (v || s.title).slice(0, 400),
    })),
    ...(l.quiz
      ? {
          quiz: {
            question: '本页的主题是哪一项？',
            options: [l.title, '其他主题'],
            answer: 0,
            explanation: '本节讲解的是' + l.title,
          },
        }
      : {}),
  };
  const out = z
    .object({
      segments: z
        .array(z.object({ label: field, text: field }))
        .min(1)
        .max(native ? 200 : 6),
      quiz: l.quiz
        ? examination
        : z
            .unknown()
            .optional()
            .transform(() => undefined),
    })
    .parse(await produce(t, p.model, prompt, example, signal));
  if (
    (native && s.clicks.length > 0 && out.segments.length !== s.clicks.length) ||
    l.quiz !== !!out.quiz
  )
    throw new Failure('SCRIPT_ALIGNMENT');
  const content: Page = {
    native,
    title: l.title,
    page: l.page,
    quiz: out.quiz,
    segments: out.segments.map((seg, i) => ({
      ...seg,
      id: native && s.clicks[i] ? s.clicks[i].id : 'element-' + i,
      delay: native ? s.clicks[i]?.durationMs || 0 : 300,
    })),
  };
  return async (tx) => {
    await tx.execute(sql`update page set content=${json(content)} where id=${p.id}`);
    await submit(
      tx,
      owner(t),
      t.course_id,
      'tts',
      p.id,
      p.revision,
      content,
      undefined,
      p.n === 1 ? 1 : 10,
    );
    return { n: p.n };
  };
}
function demand(l: Outline) {
  return '当前小节 ' + l.title + '，目标 ' + (l.goal || '') + '，学习要求 ' + l.level;
}
export async function queueVideos(tx: Tx, draft: string, actor: ReturnType<typeof owner>) {
  const d = await one(tx, sql`select * from draft where id=${draft} for update`);
  if (!d.render) return;
  const first = await one(tx, sql`select video_id from page where draft_id=${draft} and n=1`);
  const rows = await all(
    tx,
    sql`select * from page where draft_id=${draft} and video_id is null and audio_id is not null and (n=1 or ${!!first?.video_id}) order by n`,
  );
  for (const p of rows)
    await submit(
      tx,
      actor,
      d.course_id,
      'video',
      p.id,
      p.revision,
      [p.content, p.audio_id],
      undefined,
      Math.min(100, p.n),
    );
}
