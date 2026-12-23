import { Controller, Post, Get, Patch, Req, Res, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { join } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { db, all, one, sql, json, hash, type Row } from '../../packages/database/index';
import { syncCourses, platform } from '../../packages/auth/platform';
import { draftAccess, member } from '../../packages/auth/index';
import { submit, view, emit } from '../../packages/queue/index';
import type { Task } from '../../packages/database/schema';
import { title, line, id, requireThat, field, type Page } from '../../packages/contracts/index';
import { param, role, type R, type Response } from './http';
import { store, index, read } from '../../packages/storage/index';
import { queueVideos } from '../../packages/courseware/index';
import { signedNative } from '../../packages/video/index';
import { config } from '../../packages/config/index';
@Controller('courses')
export class CourseController {
  @Post() create(@Req() r: R) {
    const u = role(r, 'teacher'),
      name = title.parse(r.body.title),
      code = randomBytes(4).toString('hex').toUpperCase();
    return one(
      db,
      sql`insert into course(owner_id,tenant,title,code)values(${u.id},${u.tenant},${name},${code}) returning id,title,code`,
    );
  }
  @Get() async list(@Req() r: R) {
    const u = r.user;
    const ids = await syncCourses(u, r.headers.cookie);
    return all(
      db,
      sql`select c.id,c.title,c.publication_id,c.from_platform and c.id=any(${sql.param(ids)}::uuid[]) as history,case when owner_id=${u.id} then c.code end as code from course c left join member m on m.course_id=c.id and m.user_id=${u.id} where c.tenant=${u.tenant} and (owner_id=${u.id} or m.user_id is not null) and (${!platform} or not c.from_platform or c.id=any(${sql.param(ids)}::uuid[]) or not m.from_platform) order by c.created_at desc`,
    );
  }
  @Post('join') async join(@Req() r: R) {
    const u = role(r, 'student'),
      code = z.string().trim().min(4).max(8).parse(r.body.code);
    const c = await one(
      db,
      sql`select id,title from course where tenant=${u.tenant} and upper(code)=${code.toUpperCase()}`,
    );
    requireThat(c, 'INVALID_CODE', 404);
    await db.execute(
      sql`insert into member(course_id,user_id) values(${c.id},${u.id}) on conflict do nothing`,
    );
    return c;
  }
}
@Controller('courses/:id')
export class WorkspaceController {
  @Get('workspace') async workspace(@Req() r: R) {
    const c = await member(db, r.user, param(r), true);
    const materials = await all(
      db,
      sql`select id,name from material where course_id=${c.id} order by created_at desc`,
    );
    const drafts = await all(
      db,
      sql`select id,title,mode,approved,revision from draft where course_id=${c.id} order by created_at desc`,
    );
    return { materials, drafts };
  }
}
@Controller('courses/:id/materials')
export class MaterialController {
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 64 * 1024 * 1024, files: 1 } }))
  async add(@Req() r: R, @UploadedFile() file: { buffer: Buffer; originalname: string }) {
    const c = await member(db, r.user, param(r), true);
    requireThat(
      file?.buffer?.length && /\.(pptx|pdf|txt|md|docx)$/i.test(file.originalname),
      'INVALID_FILE',
      400,
    );
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8').slice(-250);
    const asset = await store(c.id, 'material', 'application/octet-stream', file.buffer);
    return db.transaction(async (tx) => {
      const fileId = await index(tx, asset);
      return one(
        tx,
        sql`insert into material(course_id,name,asset_id)values(${c.id},${name},${fileId}) returning id,name`,
      );
    });
  }
}
@Controller('drafts')
export class CoursewareController {
  @Get(':id') async get(@Req() r: R) {
    const draft = await draftAccess(db, r.user, param(r));
    const pages = await all(db, sql`select * from page where draft_id=${draft.id} order by n`);
    const previews = await all(
      db,
      sql`select n,asset_id from source_preview where draft_id=${draft.id} order by n`,
    );
    const tasks = await all<Task>(
      db,
      sql`select t.* from task t left join page p on p.id=t.resource_id where t.resource_id in(select id from source_preview where draft_id=${draft.id}) or t.resource_id=${draft.id} or (p.draft_id=${draft.id} and t.resource_version=p.revision) order by t.created_at`,
    );
    return { ...draft, pages, previews, tasks: tasks.map(view) };
  }
  @Post(':id/approve') async approve(@Req() r: R) {
    const input = z
      .object({ revision: z.number().int(), lines: z.array(line).min(1).max(300) })
      .parse(r.body);
    return db.transaction(async (tx) => {
      const d = await draftAccess(tx, r.user, param(r), true);
      requireThat(
        !d.approved &&
          d.revision === input.revision &&
          Array.isArray(d.outline) &&
          d.outline.length === input.lines.length &&
          input.lines.every((l, i) => l.page === d.outline[i].page),
        'CHECK_OUTLINE',
        409,
      );
      await tx.execute(
        sql`update draft set approved=true,outline=${json(input.lines)} where id=${d.id}`,
      );
      const approved = await one<Task>(
        tx,
        sql`update task set status='succeeded',finished_at=now() where resource_id=${d.id} and status='waiting_approval' returning *`,
      );
      requireThat(approved, 'NOT_WAITING', 409);
      await emit(tx, approved);
      const tasks = [];
      for (const [i, spec] of input.lines.entries()) {
        const page = await one(
          tx,
          sql`insert into page(draft_id,n,spec)values(${d.id},${i + 1},${json(spec)}) returning id`,
        );
        tasks.push(
          view(
            await submit(tx, r.user, d.course_id, 'page', page.id, 1, spec, undefined, i === 0 ? 1 : 5),
          ),
        );
      }
      return tasks;
    });
  }
  @Patch(':id/pages/:page') edit(@Req() r: R) {
    const input = z
      .object({
        revision: z.number().int(),
        texts: z.array(field).optional(),
        regenerate: z.boolean().optional(),
      })
      .parse(r.body);
    return db.transaction(async (tx) => {
      const d = await draftAccess(tx, r.user, param(r), true);
      const p = await one(
        tx,
        sql`select * from page where id=${param(r, 'page')} and draft_id=${d.id} for update`,
      );
      requireThat(p && p.revision === input.revision, 'STALE_VERSION', 409);
      let content: Page | null = null;
      if (!input.regenerate) {
        requireThat(
          input.texts && p.content && input.texts.length === p.content.segments.length,
          'CHECK_SCRIPT',
          400,
        );
        content = {
          ...p.content,
          segments: p.content.segments.map((s: any, i: number) => ({ ...s, text: input.texts![i] })),
        };
        if (hash(content) === hash(p.content)) return { unchanged: true };
      }
      await tx.execute(sql`insert into page_history values(${p.id},${p.revision},${json(p)},now())`);
      await tx.execute(sql`update draft set revision=revision+1 where id=${d.id}`);
      await tx.execute(
        sql`update page set revision=revision+1,content=${content ? json(content) : sql`null`},captions=null,audio_id=null,video_id=null where id=${p.id}`,
      );
      return view(
        await submit(
          tx,
          r.user,
          d.course_id,
          content ? 'tts' : 'page',
          p.id,
          p.revision + 1,
          content || p.spec,
          undefined,
          1,
        ),
      );
    });
  }
}
@Controller('drafts/:id')
export class VideoController {
  @Post('render') async render(@Req() r: R) {
    return db.transaction(async (tx) => {
      const d = await draftAccess(tx, r.user, param(r), true);
      requireThat(d.approved, 'APPROVAL_REQUIRED', 409);
      await tx.execute(sql`update draft set render=true where id=${d.id}`);
      await queueVideos(tx, d.id, r.user);
      return { draftId: d.id, render: true };
    });
  }
}
@Controller('drafts/:id')
export class TTSController {
  @Get('audio') async audio(@Req() r: R) {
    await draftAccess(db, r.user, param(r));
    return all(
      db,
      sql`select id,n,revision,audio_id,captions from page where draft_id=${param(r)} order by n`,
    );
  }
}
export function sanitized(snapshot: Row) {
  return {
    ...snapshot,
    pages: snapshot.pages.map((page: Row) => {
      const { quiz, ...content } = page.content;
      return {
        ...page,
        content: {
          ...content,
          ...(quiz ? { quiz: { question: quiz.question, options: quiz.options } } : {}),
        },
      };
    }),
  };
}
@Controller()
export class PublicationController {
  @Post('drafts/:id/publish') async publish(@Req() r: R) {
    const revision = z.number().int().positive().parse(r.body.revision);
    return db.transaction(async (tx) => {
      const d = await draftAccess(tx, r.user, param(r), true);
      requireThat(d.revision === revision && d.approved, 'STALE_VERSION', 409);
      const pages = await all(
        tx,
        sql`select id,n,revision,content,captions,audio_id,video_id from page where draft_id=${d.id} order by n`,
      );
      if (
        pages.length !== d.outline.length ||
        !pages.every((p) => p.content && p.audio_id && p.video_id)
      ) {
        await tx.execute(sql`update draft set render=true where id=${d.id}`);
        await queueVideos(tx, d.id, r.user);
        return { status: 'preparing' };
      }
      const snapshot = { title: d.title, mode: d.mode, pages };
      const pub = await one(
        tx,
        sql`insert into publication(course_id,draft_id,revision,snapshot)values(${d.course_id},${d.id},${revision},${json(snapshot)}) on conflict(draft_id,revision) do update set revision=excluded.revision returning id`,
      );
      await tx.execute(sql`update course set publication_id=${pub.id} where id=${d.course_id}`);
      await tx.execute(
        sql`insert into audit(actor,action,resource)values(${r.user.id},'publish',${pub.id})`,
      );
      return { status: 'published', courseId: d.course_id, draftId: d.id, publicationId: pub.id };
    });
  }
  @Get('courses/:id/published-content') async get(@Req() r: R) {
    const c = await member(db, r.user, param(r));
    if (!c.publication_id) return { status: 'unpublished', courseId: c.id };
    const row = await one(
      db,
      sql`select * from publication where id=${c.publication_id} and course_id=${c.id}`,
    );
    requireThat(row, 'PUBLICATION_UNAVAILABLE', 503);
    return {
      status: 'published',
      courseId: c.id,
      draftId: row.draft_id,
      publicationId: row.id,
      revision: row.revision,
      ...sanitized(row.snapshot),
    };
  }
}
@Controller()
export class StorageController {
  @Get('files/:id') async get(@Req() r: R, @Res() res: Response) {
    const a = await one(db, sql`select course_id from asset where id=${param(r)}`);
    requireThat(a);
    const c = await member(db, r.user, a.course_id);
    if (r.user.role === 'student')
      requireThat(
        await one(
          db,
          sql`select 1 from publication p, jsonb_array_elements(p.snapshot->'pages') item where p.course_id=${c.id} and p.id=${c.publication_id} and (item->>'audio_id'=${param(r)} or item->>'video_id'=${param(r)})`,
        ),
      );
    const { data, mime } = await read(param(r), c.id);
    res.set({
      'Accept-Ranges': 'bytes',
      'Content-Type': mime,
      'Cache-Control': 'private, max-age=120',
      'X-Content-Type-Options': 'nosniff',
    });
    const m = /^bytes=(\d+)-(\d*)$/.exec(r.headers.range || '');
    if (!m) return res.send(data);
    const start = Number(m[1]),
      end = Math.min(m[2] ? Number(m[2]) : data.length - 1, data.length - 1);
    if (start > end)
      return res
        .status(416)
        .set('Content-Range', 'bytes */' + data.length)
        .end();
    return res
      .status(206)
      .set('Content-Range', 'bytes ' + start + '-' + end + '/' + data.length)
      .send(data.subarray(start, end + 1));
  }
  // The existing native viewer asks its trusted backend for a single, signed source.
  @Get('classroom') async native(@Req() r: R) {
    const draftId = id.parse(r.query.id),
      parts = (r.headers.cookie?.match(/agentedu_session=([^;]+)/)?.[1] || '').split('.');
    requireThat(
      parts.length === 4 &&
        parts[0] === 'render' &&
        parts[1] === draftId &&
        Number(parts[2]) > Date.now() &&
        /^[0-9a-f]{64}$/.test(parts[3]) &&
        timingSafeEqual(Buffer.from(signedNative(draftId, parts[2])), Buffer.from(parts[3])),
    );
    const d = await one(
      db,
      sql`select d.*,m.parsed from draft d join material m on m.id=d.material_id where d.id=${draftId}`,
    );
    requireThat(d?.parsed.nativeId);
    const rows = await all(
      db,
      sql`select id,spec from page where draft_id=${draftId} union all select id,jsonb_build_object('page',n) spec from source_preview where draft_id=${draftId}`,
    );
    const { data } = await read(d.parsed.nativeId, d.course_id);
    const sha256 = hash(data);
    const dir = join(config.root, 'classrooms', draftId, 'native');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, sha256 + '.pptx'), data);
    const pages: Row = {},
      clicks: Row = {};
    const scenes = rows.map((p) => {
      pages[p.id] = p.spec.page;
      clicks[p.id] = d.parsed.pages[p.spec.page - 1].clicks;
      return {
        id: p.id,
        outlineId: p.id,
        type: 'slide',
        actions: clicks[p.id].map((c: Row) => ({
          type: 'reveal',
          duration: c.durationMs,
          pptxStep: { id: c.id, effects: [{ scope: 'shape' }] },
        })),
      };
    });
    return { classroom: { scenes, stage: { nativePptx: { version: 1, sha256, pages, clicks } } } };
  }
}
