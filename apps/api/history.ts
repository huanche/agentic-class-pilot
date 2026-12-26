import { Controller, Get, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { member } from '../../packages/auth/index';
import { readPlatform, platform } from '../../packages/auth/platform';
import { one, all, db, hash, json, sql, type Tx } from '../../packages/database/index';
import { requireThat, stages } from '../../packages/contracts/index';
import { role, param, type R } from './http';

const ref = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
async function source(r: R, course: string, classroom: string) {
  requireThat(platform, 'HISTORY_UNAVAILABLE', 404);
  const data = await readPlatform(r.headers.cookie, 'courses/' + course + '/published-content');
  const lesson = data.lessons?.find((l: any) => l.classroomId === classroom);
  requireThat(lesson && Array.isArray(lesson.pages) && lesson.pages.length, 'PUBLICATION_CHANGED', 409);
  const snapshot = {
    id: lesson.id,
    classroomId: classroom,
    title: lesson.title,
    pages: lesson.pages,
    publishedAt: lesson.publishedAt,
  };
  return {
    lesson,
    snapshot,
    version: hash([
      data.knowledgePackage?.publicationId || data.knowledgePackage?.id,
      data.knowledgePackage?.version,
      snapshot,
    ]),
  };
}
export async function checkHistory(r: R, tx: Tx, course: string, id: string) {
  const row = await one(
    tx,
    sql`select * from history_learning where id=${id} and course_id=${course} and user_id=${r.user.id}`,
  );
  requireThat(row);
  const current = await source(r, course, row.classroom);
  requireThat(current.version === row.version, 'PUBLICATION_CHANGED', 409);
  return row;
}
@Controller('courses/:id')
export class HistoryController {
  @Post('history/:classroom/open') async open(@Req() r: R) {
    const u = role(r, 'student'),
      course = param(r),
      classroom = ref.parse(r.params.classroom);
    await member(db, u, course);
    const { lesson, snapshot, version } = await source(r, course, classroom);
    const completed = lesson.pages.filter((v: any) => lesson.seen?.includes(v.id)).map((v: any) => v.id);
    const phase =
      (
        {
          video: 0,
          retell: 1,
          consolidation: 2,
          discussion: 3,
          summary: 4,
          postclass: 5,
          done: 6,
        } as Record<string, number>
      )[lesson.phase] || 0;
    return one(
      db,
      sql`insert into history_learning(course_id,user_id,classroom,version,lesson,stage,completed)values(${course},${u.id},${classroom},${version},${json(snapshot)},${phase},${sql.param(completed)}::text[])
 on conflict(course_id,user_id,classroom,version) do update set updated_at=now() returning id,stage,revision,completed,responses`,
    );
  }
  @Post('history/:record/progress') async progress(@Req() r: R) {
    const u = role(r, 'student'),
      course = param(r),
      id = param(r, 'record');
    const input = z
      .discriminatedUnion('event', [
        z.object({ event: z.literal('complete'), scene: ref }),
        z.object({
          event: z.literal('advance'),
          revision: z.number().int(),
          response: z.string().trim().max(2000).optional(),
          skip: z.boolean().optional(),
        }),
      ])
      .parse(r.body);
    await member(db, u, course);
    const row = await checkHistory(r, db, course, id);
    const pages = row.lesson.pages as any[];
    if (input.event === 'complete') {
      requireThat(
        pages.some((p) => p.id === input.scene),
        'INVALID_PAGE',
        400,
      );
      return one(
        db,
        sql`update history_learning set completed=case when ${input.scene}=any(completed) then completed else array_append(completed,${input.scene}::text) end,updated_at=now() where id=${id} and user_id=${u.id} returning id,stage,revision,completed,responses`,
      );
    }
    return db.transaction(async (tx) => {
      const latest = await one(
        tx,
        sql`select * from history_learning where id=${id} and user_id=${u.id} for update`,
      );
      requireThat(latest.revision === input.revision, 'STALE_VERSION', 409);
      requireThat(latest.stage < stages.length - 1, 'ALREADY_FINISHED', 409);
      if (!latest.stage)
        requireThat(
          input.skip ||
            pages.filter((p) => p.type === 'slide').every((p) => latest.completed.includes(p.id)),
          'LEARNING_INCOMPLETE',
          409,
        );
      else requireThat(input.response && input.response.length >= 2, 'RESPONSE_REQUIRED', 409);
      const responses = {
        ...latest.responses,
        [latest.stage]: latest.stage ? input.response : { skip: !!input.skip },
      };
      return one(
        tx,
        sql`update history_learning set responses=${json(responses)},stage=stage+1,revision=revision+1,updated_at=now() where id=${id} returning id,stage,revision,completed,responses`,
      );
    });
  }
  @Get('report') async report(@Req() r: R) {
    const course = param(r);
    await member(db, role(r, 'teacher'), course, true);
    return all(
      db,
      sql`select m.user_id,case when not m.from_platform then a.email end as email, m.from_platform,
 coalesce(l.stage,0) as stage,coalesce(cardinality(l.completed),0) as completed,l.updated_at,
 (select count(*)::int from score s where s.publication_id=c.publication_id and s.user_id=m.user_id and correct) as correct,
 (select json_agg(json_build_object('title',h.lesson->>'title','stage',h.stage,'pages',cardinality(h.completed),'updated',h.updated_at,'responses',h.responses) order by h.updated_at desc) from history_learning h where h.course_id=c.id and h.user_id=m.user_id) as history
 from course c join member m on m.course_id=c.id join account a on a.id=m.user_id left join learning l on l.user_id=m.user_id and l.publication_id=c.publication_id where c.id=${course} order by l.updated_at desc nulls last`,
    );
  }
}
