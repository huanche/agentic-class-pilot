import { Controller, Post, Req } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { ensureAccount } from '../../packages/auth/platform';
import { defaultTenant } from '../../packages/auth/index';
import { db, sql, one, hash, mutex } from '../../packages/database/index';
import { submit, existing } from '../../packages/queue/index';
import { id, requireThat, field, Failure } from '../../packages/contracts/index';
import { type R } from './http';

// Only called by the authenticated platform gateway for the installed editor.
// It owns the course mapping. No browser-supplied user, model or tool grants.
@Controller('internal/editor')
export class TeacherBridge {
  @Post('turn') async turn(@Req() r: R) {
    requireThat(
      !r.user && process.env.PILOT_MODEL_SERVICE_KEY && r.path === '/api/internal/editor/turn',
    );
    const input = z
      .object({
        owner: id,
        course: id,
        session: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
        text: field,
        title: z.string().min(1).max(255),
      })
      .strict()
      .parse(r.body);
    const u = { id: input.owner, tenant: defaultTenant, role: 'teacher' as const };
    const job = await db.transaction(async (tx) => {
      await mutex(tx, 'editor:' + input.owner + ':' + input.course + ':' + input.session);
      const key = 'editor-' + hash([input.owner, input.course, input.session, input.text]);
      const prev = await existing(tx, u, key, input);
      if (prev) return prev;
      await ensureAccount(tx, u);
      requireThat(
        await one(
          tx,
          sql`insert into course(id,owner_id,title,code,tenant,from_platform)
 values(${input.course},${input.owner},${input.title},upper(left(replace(gen_random_uuid()::text,'-',''),8)),${defaultTenant},true)
 on conflict(id) do update set title=excluded.title where course.from_platform and course.owner_id=excluded.owner_id and course.tenant=excluded.tenant returning id`,
        ),
      );
      const s = await one(
        tx,
        sql`insert into conversation(user_id,course_id,editor_session,revision)values(${u.id},${input.course},${input.session},1)
 on conflict(user_id,course_id,editor_session) do update set revision=conversation.revision+1 returning id,revision`,
      );
      requireThat(
        !(await one(
          tx,
          sql`select 1 from task where resource_id=${s.id} and status not in ('cancelled','succeeded','failed')`,
        )),
        'SESSION_BUSY',
        409,
      );
      await tx.execute(
        sql`insert into message(session_id,role,seq,body)values(${s.id},'user',${s.revision},${input.text})`,
      );
      return submit(tx, u, input.course, 'teacher', s.id, s.revision, input, key, 5);
    });
    // The old Next route expects a single reply. The durable task continues if
    // that client disconnects. New clients consume the same events over SSE.
    const deadline = Date.now() + 135000;
    while (Date.now() < deadline) {
      const row = await one(
        db,
        sql`select t.status,m.body from task t left join message m on m.session_id=t.resource_id and m.seq=t.resource_version and m.role='assistant' where t.id=${job.id} and t.user_id=${u.id}`,
      );
      if (row?.status === 'succeeded' && row.body) return { id: job.id, text: row.body };
      if (row?.status === 'failed' || row?.status === 'cancelled')
        throw new Failure('EDITOR_TURN_FAILED', false, 409);
      await sleep(650);
    }
    return { id: job.id, text: '任务仍在后台处理，请稍后在课堂工作台查看。' };
  }
}
