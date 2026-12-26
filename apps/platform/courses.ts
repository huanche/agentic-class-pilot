import { Controller, Get, Post, Patch, Delete, Req, HttpCode } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  check,
  z,
  db,
  rows,
  one,
  sql,
  ref,
  uuid,
  current,
  courseFor,
  safe,
  browser,
  origin,
  isTeacher,
  digest,
  token,
  type Request,
} from './core';
import { historyFor, members, published } from './teacher';

const profile = sql`c.id,c.title,c.description,c.owner_id,c.created_at`;
const code = () => randomBytes(4).toString('hex').toUpperCase();
const title = z.string().trim().min(1).max(255);
const dataOf = (data: any[]) => ({ data, count: data.length });
@Controller('api/v1')
export class Courses {
  @Get('courses') async list(@Req() r: Request) {
    const u = await current(r);
    check(isTeacher(u));
    const skip = z.coerce.number().int().nonnegative().default(0).parse(r.query.skip);
    const limit = z.coerce.number().int().min(1).max(10000).default(100).parse(r.query.limit);
    const where = sql`where c.owner_id=${u.id} or ${u.is_superuser}`;
    return {
      data: await rows(
        sql`select ${profile},c.enroll_code from course c ${where} order by created_at desc,c.id offset ${skip} limit ${limit}`,
      ),
      count: Number((await one(sql`select count(*) as n from course c ${where}`)).n),
    };
  }
  @Get('courses/:id') async item(@Req() r: Request) {
    const u = await current(r),
      c = await courseFor(u, uuid.parse(r.params.id));
    return {
      id: c.id,
      title: c.title,
      description: c.description,
      created_at: c.created_at,
      owner_id: c.owner_id,
      ...(isTeacher(u) ? { enroll_code: c.enroll_code } : {}),
    };
  }
  @Patch('courses/:id') async edit(@Req() r: Request) {
    browser(r, true);
    const u = await current(r),
      c = await courseFor(u, uuid.parse(r.params.id), true);
    const b = z
      .object({ title: title.optional(), description: z.string().max(2000).optional() })
      .parse(r.body);
    return one(
      sql`update course set title=${b.title || c.title},description=${b.description ?? c.description} where id=${c.id} returning id,title,description,owner_id,created_at,enroll_code`,
    );
  }
  @Post('courses/:id/enroll-code/rotate') async rotate(@Req() r: Request) {
    browser(r, true);
    const c = await courseFor(await current(r), uuid.parse(r.params.id), true);
    return one(
      sql`update course set enroll_code=${code()} where id=${c.id} returning id,title,description,owner_id,created_at,enroll_code`,
    );
  }
  @Get('enrollments/my-courses') async mine(@Req() r: Request) {
    const u = await current(r, 'student');
    return dataOf(
      await rows(
        sql`select ${profile} from course c join enrollment e on c.id=e.course_id where e.student_id=${u.id} order by e.created_at desc`,
      ),
    );
  }
  @Post('enrollments/join') async join(@Req() r: Request) {
    browser(r);
    const u = await current(r, 'student');
    const input = z.string().trim().toUpperCase().min(4).max(24).parse(r.body.code);
    const c = await one(
      sql`select ${profile},coalesce(l.external_course_id,c.id::text) as external from course c left join teacher_course_link l on c.id=l.course_id where c.enroll_code=${input}`,
    );
    check(c, 404, '选课码无效');
    check(c.owner_id !== u.id);
    await published(c);
    await db.transaction(async (tx) => {
      check(
        await one(sql`select 1 from course where id=${c.id} and enroll_code=${input} for update`, tx),
        409,
        '选课码已更新',
      );
      await tx.execute(
        sql`insert into enrollment(id,course_id,student_id,created_at) select ${randomUUID()},${c.id},${u.id},now() where not exists(select 1 from enrollment where course_id=${c.id} and student_id=${u.id})`,
      );
    });
    return c;
  }
  @Get('courses/:id/members') async roster(@Req() r: Request) {
    const c = await courseFor(await current(r), uuid.parse(r.params.id), true);
    return dataOf(
      (await members(c.id)).map((m) => ({
        ...m,
        id: m.studentId,
        full_name: m.name,
        created_at: m.enrolledAt,
      })),
    );
  }
  @Delete('courses/:id/members/:student') async remove(@Req() r: Request) {
    browser(r, true);
    const c = await courseFor(await current(r), uuid.parse(r.params.id), true);
    return this.detach(c.id, uuid.parse(r.params.student));
  }
  @Delete('enrollments/:id') async leave(@Req() r: Request) {
    browser(r, true);
    const u = await current(r, 'student');
    return this.detach(uuid.parse(r.params.id), u.id);
  }
  private async detach(id: string, student: string) {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select id from course where id=${id} for update`);
      await tx.execute(
        sql`update course_student_profile set user_id=null where user_id=${student} and course_id=${id}`,
      );
      await tx.execute(sql`delete from enrollment where student_id=${student} and course_id=${id}`);
    });
    return { message: '已更新选课关系' };
  }
  @Post('courses/:id/teacher-workspace') @HttpCode(200) async open(@Req() r: Request) {
    browser(r);
    const c = await courseFor(await current(r), uuid.parse(r.params.id), true);
    return { url: origin + '/course-space?workspace=' + ref.parse(c.external) };
  }
  @Post('courses/:id/student-workspace') @HttpCode(200) async learn(@Req() r: Request) {
    browser(r, true);
    const c = await courseFor(await current(r, 'student'), uuid.parse(r.params.id));
    return { url: origin + '/pilot?course=' + c.id + '&view=history' };
  }
  @Get('courses/:id/published-content') async published(@Req() r: Request) {
    const u = await current(r);
    const c = await courseFor(u, uuid.parse(r.params.id));
    return historyFor(u, c);
  }
  @Get('courses/:id/history') async history(@Req() r: Request) {
    const u = await current(r, 'student');
    const c = await courseFor(u, uuid.parse(r.params.id));
    const lesson = ref.parse(r.query.classroom);
    const s = await one(
      sql`select session_key,publication_id from student.student_sessions where user_id=${u.id} and course_id=${c.id} and classroom_id=${lesson} and revoked_at is null order by last_active_at desc nulls last limit 1`,
    );
    if (!s) return { messages: [], reports: [], assessments: [] };
    await db.execute(
      sql`update browser_session set student_seen_at=now(),student_session_key=${s.session_key} where token_hash=${digest(token(r)!)} and user_id=${u.id}`,
    );
    const filter = sql`where user_id=${u.id} and course_id=${c.id} and publication_id=${s.publication_id} and session_key=${s.session_key}`;
    const messages = await rows(
      sql`select role,phase,content,created_at from student.student_messages ${filter} order by seq desc limit 200`,
    );
    return {
      messages: messages.reverse(),
      reports: await rows(
        sql`select teacher_summary,report_kind,created_at from student.after_class_reports ${filter} order by created_at desc limit 10`,
      ),
      assessments: await rows(
        sql`select knowledge_point_id,stars,status from student.knowledge_mastery ${filter} limit 200`,
      ),
    };
  }
  @Get('courses/:id/learning-data') async report(@Req() r: Request) {
    const c = await courseFor(await current(r), uuid.parse(r.params.id), true);
    const data =
      await rows(sql`select u.id,coalesce(nullif(u.full_name,''),u.email) as name,u.email,e.created_at,
 (select count(distinct (p.classroom_id,p.scene_id))::int from student.playback_progress p join student.student_sessions s using(session_key,user_id,course_id) where s.revoked_at is null and p.user_id=u.id::text and p.course_id=e.course_id::text) as pages,
 (select max(s.last_active_at) from student.student_sessions s where s.user_id=u.id::text and s.course_id=e.course_id::text and s.revoked_at is null) as last_active_at,
 (select count(*)::int from student.student_sessions s where s.user_id=u.id::text and s.course_id=e.course_id::text and s.snapshot->>'phase'='done' and s.revoked_at is null) as completed
 from enrollment e join "user" u on u.id=e.student_id where e.course_id=${c.id} order by e.created_at desc`);
    return { courseId: c.id, students: data };
  }
  @Get('users/me/learning-summary') async summary(@Req() r: Request) {
    const u = await current(r, 'student');
    return {
      user: safe(u),
      courses: await rows(
        sql`select s.course_id,count(*)::int as sessions,max(s.last_active_at) as last_active_at from student.student_sessions s join enrollment e on e.course_id::text=s.course_id and e.student_id::text=s.user_id where s.user_id=${u.id} and s.revoked_at is null group by 1`,
      ),
    };
  }
}
