import { checkHistory } from './history';
import { Controller, Post, Get, Req } from '@nestjs/common';
import { z } from 'zod';
import { db, all, one, sql, json, type Tx } from '../../packages/database/index';
import { member } from '../../packages/auth/index';
import { grant, checkGrant } from '../../packages/courseware/operations';
import { existing, submit, view } from '../../packages/queue/index';
import { requireThat, id, field, key, stages } from '../../packages/contracts/index';
import { param, role, type R } from './http';
async function progress(tx: Tx, r: R) {
  const u = role(r, 'student'),
    pub = param(r);
  const p = await one(
    tx,
    sql`select p.* from publication p join course c on c.id=p.course_id and c.publication_id=p.id where p.id=${pub}`,
  );
  requireThat(p, 'PUBLICATION_CHANGED', 409);
  await member(tx, u, p.course_id);
  await tx.execute(
    sql`insert into learning(user_id,publication_id)values(${u.id},${pub}) on conflict do nothing`,
  );
  const row = await one(
    tx,
    sql`select * from learning where user_id=${u.id} and publication_id=${pub} for update`,
  );
  return { u, pub, row, pages: p.snapshot.pages as any[] };
}
@Controller('learning')
export class LearningController {
  @Get(':id') async current(@Req() r: R) {
    return db.transaction(async (tx) => {
      const { row, pub, u } = await progress(tx, r);
      return {
        ...row,
        scores: await all(
          tx,
          sql`select n,choice,correct from score where user_id=${u.id} and publication_id=${pub}`,
        ),
      };
    });
  }
  @Post(':id/progress') save(@Req() r: R) {
    const b = z
      .object({
        revision: z.number().int(),
        page: z.number().int().positive(),
        seconds: z.number().finite().min(0),
        advance: z.boolean().optional(),
        response: z.string().trim().max(2000).optional(),
      })
      .strict()
      .parse(r.body);
    return db.transaction(async (tx) => {
      const { u, pub, row, pages } = await progress(tx, r);
      requireThat(row.revision === b.revision, 'STALE_VERSION', 409);
      const page = pages[b.page - 1];
      requireThat(page, 'INVALID_PAGE', 400);
      const duration = page.captions.at(-1).end as number;
      requireThat(b.seconds <= duration + 1, 'INVALID_TIME', 400);
      const completed = new Set<number>(row.completed);
      if (b.seconds >= Math.max(0.2, duration - 0.4)) completed.add(b.page);
      const responses = row.responses;
      if (b.advance) {
        requireThat(row.stage < stages.length - 1, 'ALREADY_FINISHED', 409);
        if (row.stage === 0) {
          requireThat(completed.size === pages.length, 'LEARNING_INCOMPLETE', 409);
          const answered = await all(
            tx,
            sql`select n from score where user_id=${u.id} and publication_id=${pub}`,
          );
          requireThat(
            pages.every((page) => !page.content.quiz || answered.some((a) => a.n === page.n)),
            'QUIZ_REQUIRED',
            409,
          );
        } else {
          requireThat(b.response && b.response.length >= 2, 'RESPONSE_REQUIRED', 409);
          responses[row.stage] = b.response;
        }
      }
      return one(
        tx,
        sql`update learning set revision=revision+1,cursor=${b.page},seconds=${Math.min(duration, b.seconds)},stage=stage+${b.advance ? 1 : 0},completed=array(select jsonb_array_elements_text(${json([...completed])})::integer),responses=${json(responses)},updated_at=now() where user_id=${u.id} and publication_id=${pub} returning *`,
      );
    });
  }
}
@Controller('learning')
export class AssessmentController {
  @Post(':id/quiz') grade(@Req() r: R) {
    const b = z
      .object({ page: z.number().int().positive(), choice: z.number().int().nonnegative() })
      .parse(r.body);
    return db.transaction(async (tx) => {
      const { u, pub, pages } = await progress(tx, r),
        quiz = pages[b.page - 1]?.content.quiz;
      requireThat(quiz && b.choice < quiz.options.length, 'INVALID_CHOICE', 400);
      const score = await one(
        tx,
        sql`insert into score values(${u.id},${pub},${b.page},${b.choice},${b.choice === quiz.answer}) on conflict(user_id,publication_id,n) do update set n=excluded.n returning n,choice,correct`,
      );
      return { ...score, explanation: quiz.explanation };
    });
  }
}
@Controller('agent/sessions')
export class ChatController {
  @Post() create(@Req() r: R) {
    return db.transaction(async (tx) => {
      const c = await member(tx, r.user, id.parse(r.body.courseId));
      const history = r.user.role === 'student' && r.body.historyId ? id.parse(r.body.historyId) : null;
      if (history) await checkHistory(r, tx, c.id, history);
      else if (r.user.role === 'student') requireThat(c.publication_id, 'NO_PUBLICATION', 409);
      return one(
        tx,
        sql`insert into conversation(user_id,course_id,publication_id,history_id)values(${r.user.id},${c.id},${r.user.role === 'student' && !history ? c.publication_id : null},${history}) returning id,revision`,
      );
    });
  }
  @Get() list(@Req() r: R) {
    return all(
      db,
      sql`select id,course_id,revision,publication_id,history_id from conversation where user_id=${r.user.id} and editor_session is null`,
    );
  }
  @Get(':id/messages') messages(@Req() r: R) {
    return all(
      db,
      sql`select m.seq,m.role,m.body from conversation c join message m on c.id=m.session_id where c.id=${param(r)} and c.user_id=${r.user.id} order by m.seq, m.role desc`,
    );
  }
  @Post(':id/messages') async send(@Req() r: R) {
    const k = key.parse(r.headers['idempotency-key']),
      b = z
        .object({ text: field, revision: z.number().int().nonnegative(), operation: grant.optional() })
        .strict()
        .parse(r.body);
    const s = param(r),
      u = r.user;
    return db.transaction(async (tx) => {
      const session = await one(
        tx,
        sql`select * from conversation where id=${s} and user_id=${u.id} and editor_session is null for update`,
      );
      requireThat(session);
      const c = await member(tx, u, session.course_id);
      if (u.role === 'student' && session.history_id)
        await checkHistory(r, tx, c.id, session.history_id);
      else if (u.role === 'student')
        requireThat(c.publication_id === session.publication_id, 'PUBLICATION_CHANGED', 409);
      const input = { ...b, session: s };
      const previous = await existing(tx, u, k, input);
      if (previous) return view(previous);
      if (b.operation) await checkGrant(tx, u, c.id, b.operation);
      requireThat(session.revision === b.revision, 'SESSION_CHANGED', 409);
      requireThat(
        !(await one(
          tx,
          sql`select 1 from task where resource_id=${s} and status not in ('cancelled','succeeded','failed')`,
        )),
        'SESSION_BUSY',
        409,
      );
      const n = b.revision + 1;
      await tx.execute(sql`update conversation set revision=${n} where id=${s}`);
      await tx.execute(
        sql`insert into message(session_id,role,seq,body) values(${s},'user',${n},${b.text})`,
      );
      const task = await submit(
        tx,
        u,
        c.id,
        u.role === 'student' ? 'student' : 'teacher',
        s,
        n,
        input,
        k,
        5,
      );
      if (b.operation)
        await tx.execute(
          sql`insert into teacher_grant(task_id,operation) values(${task.id},${json(b.operation)})`,
        );
      return view(task);
    });
  }
}
