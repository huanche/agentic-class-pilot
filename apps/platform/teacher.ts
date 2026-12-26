import { Controller, Get, Post, Put, Req, HttpCode } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import {
  env,
  service,
  sql,
  z,
  check,
  db,
  origin,
  ref,
  internalUser,
  one,
  uuid,
  rows,
  facts,
  courseFor,
  identity,
  isTeacher,
  type Request,
  type User,
  type Tx,
} from './core';

const allowedPrefixes = new Set([
  'course-space',
  'classes',
  'classroom',
  'classroom-media',
  'health',
  'server-providers',
  'access-code',
]);
const generation = new Set([
  'scene-outlines-stream',
  'scene-content',
  'scene-actions',
  'agent-profiles',
]);
const authBody = z.object({
  cookie: z.string().max(128).nullish(),
  service_user_id: uuid.nullish(),
  method: z.enum(['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH']),
  origin: z.string().nullish(),
  path: z.string().min(1).max(2048),
});
export async function authorize(input: unknown) {
  const b = authBody.parse(input);
  const u = await identity(b.cookie || undefined, b.service_user_id || undefined);
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(b.method);
  if (!read && !b.service_user_id) check(b.origin === origin);
  const url = new URL(b.path, origin);
  check(url.origin === origin && b.path.startsWith('/') && !b.path.includes('\\'));
  const parts = url.pathname
    .split('/')
    .slice(1)
    .map((s) => decodeURIComponent(s));
  check(parts.every((s) => !s.includes('/') && !s.includes('\\') && !s.includes('\0')));
  const [base, prefix, id, area, item] = parts;
  const who = { userId: u.id, isAdmin: u.is_superuser, role: u.role };
  const student = !isTeacher(u) && u.role === 'student';
  if (student) check(read);
  if (
    student &&
    base === 'api' &&
    prefix === 'course-space' &&
    area === 'materials' &&
    parts.length === 5
  ) {
    const c = await courseFor(u, ref.parse(id));
    const material = await facts(
      u.id,
      'courses/' + ref.parse(c.external) + '/materials/' + ref.parse(item) + '/visibility',
    );
    check(material.visible === true);
    return who;
  }
  const doc = ['classroom', 'classroom-player'].includes(base)
    ? prefix
    : base === 'api' && prefix === 'classroom-media'
      ? id
      : base === 'api' && prefix === 'classroom' && parts.length === 2
        ? url.searchParams.get('id')
        : null;
  if (doc) {
    if (base === 'api' && prefix === 'classroom') check(url.searchParams.getAll('id').length === 1);
    const binding = await facts(u.id, 'classrooms/' + ref.parse(doc) + '/visibility');
    check(binding.courseId && (!student || binding.published === true));
    await courseFor(u, binding.courseId, !student);
    return who;
  }
  check(isTeacher(u));
  if (base === 'api') {
    check(
      allowedPrefixes.has(prefix) ||
        url.pathname === '/api/generate/tts' ||
        (prefix === 'generate' && b.method === 'POST' && parts.length === 3 && generation.has(id)) ||
        u.is_superuser ||
        b.service_user_id,
    );
    if (prefix === 'classroom-media') check(false);
    if ((prefix === 'course-space' || prefix === 'classes') && id) {
      let target = id;
      if (
        prefix === 'course-space' &&
        ((id === 'jobs' && area) || (id === 'knowledge-graph' && area === 'jobs' && item))
      ) {
        const job = await facts(
          u.id,
          'course-space/jobs/' +
            ref.parse(id === 'jobs' ? area : item) +
            '/course-ref?kind=' +
            (id === 'jobs' ? 'artifact' : 'graph'),
        );
        target = ref.parse(job.courseId);
      }
      await courseFor(u, target, true);
    }
  } else if (
    (base === 'course-space' || base === 'teacher-workspace') &&
    (prefix || url.searchParams.get('workspace'))
  ) {
    await courseFor(u, prefix || url.searchParams.get('workspace')!, true);
  }
  return who;
}
export async function members(course: string, tx: Tx = db) {
  return rows(
    sql`select u.id as "studentId",coalesce(nullif(u.full_name,''),u.email) as name,u.email,e.created_at as "enrolledAt" from enrollment e join "user" u on u.id=e.student_id where e.course_id=${course} order by e.created_at desc`,
    tx,
  );
}
const entry = z.object({
  studentNumber: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(255),
  major: z.string().trim().max(255).default(''),
  grade: z.string().trim().max(64).default(''),
  gender: z.string().trim().max(32).default(''),
  studentId: uuid.nullable().default(null),
});
const entries = (id: string, tx: Tx = db) =>
  rows(
    sql`select student_number as "studentNumber",name,major,grade,gender,user_id as "studentId" from course_student_profile where course_id=${id} order by student_number`,
    tx,
  );
async function owned(r: Request) {
  const u = await internalUser(r);
  return courseFor(u, ref.parse(r.params.id), true);
}
export async function content(c: Record<string, any>) {
  const s = await facts(c.owner_id, 'courses/' + ref.parse(c.external) + '/published-content');
  if (s.published === false) return null;
  check(
    s.published === true && s.content?.course?.id === c.external && Array.isArray(s.content?.lessons),
    503,
    '课堂数据未准备好',
  );
  return s.content;
}
export async function published(c: Record<string, any>) {
  const p = await facts(c.owner_id, 'courses/' + ref.parse(c.external) + '/publication');
  check(p.published === true, 409, '老师尚未发布这门课程');
}
export async function roster(c: Record<string, any>) {
  const [list, profiles, s, active, mastery, assessments] = await Promise.all([
    members(c.id),
    entries(c.id),
    content(c),
    rows(
      sql`select distinct b.user_id,ss.classroom_id from browser_session b join enrollment e on e.student_id=b.user_id and e.course_id=${c.id} left join student.student_sessions ss on ss.session_key=b.student_session_key and ss.user_id=b.user_id::text and ss.course_id=e.course_id::text and ss.revoked_at is null where b.expires_at>now() and b.student_seen_at>now()-interval '2 minutes'`,
    ),
    rows(
      sql`select m.user_id,ss.lesson_id,count(distinct m.knowledge_point_id)::int as n from student.knowledge_mastery m join student.student_sessions ss using(session_key,user_id,course_id) where m.course_id=${c.id} and ss.revoked_at is null and m.status='mastered' group by 1,2`,
    ),
    rows(
      sql`select ar.user_id as "studentId",ss.lesson_id as "lessonId",ar.teacher_summary as summary,ar.created_at as "createdAt" from student.after_class_reports ar join student.student_sessions ss using(session_key,user_id,course_id) join enrollment e on e.student_id::text=ar.user_id and e.course_id::text=ar.course_id where ar.course_id=${c.id} and ss.revoked_at is null order by ar.created_at desc limit 500`,
    ),
  ]);
  return {
    lessons: (s?.lessons || []).map((l: any) => ({
      id: l.id,
      title: l.title,
      classroomId: l.classroom.id,
      total: l.classroom.scenes.length,
    })),
    students: list.map((m) => ({
      studentId: m.studentId,
      name: m.name,
      ...profiles.find((p) => p.studentId === m.studentId),
      registeredName: m.name,
      online: active.some((a) => a.user_id === m.studentId),
      classroomIds: active
        .filter((a) => a.user_id === m.studentId && a.classroom_id)
        .map((a) => a.classroom_id),
      mastered: Object.fromEntries(
        mastery.filter((a) => a.user_id === m.studentId).map((a) => [a.lesson_id, a.n]),
      ),
    })),
    assessments,
  };
}
// Match the stable serialization used for published lesson revisions.
function stable(v: any): string {
  if (Array.isArray(v)) return '[' + v.map(stable).join(', ') + ']';
  if (v && typeof v === 'object')
    return (
      '{' +
      Object.keys(v)
        .sort()
        .map((k) => JSON.stringify(k) + ': ' + stable(v[k]))
        .join(', ') +
      '}'
    );
  return JSON.stringify(v ?? null);
}
function summary(scene: any) {
  if (scene.type !== 'slide') return '';
  const visible = Array.isArray(scene.visibleText)
    ? scene.visibleText.join('\n')
    : String(scene.visibleText || '');
  const script = (scene.actions || [])
    .filter((a: any) => a.type === 'speech' && typeof a.text === 'string')
    .map((a: any) => a.text)
    .join(' ');
  return (visible + '\n' + script).trim().slice(0, 1400);
}
export async function historyFor(u: User, c: Record<string, any>) {
  const s = await content(c);
  if (!s) return { knowledgePackage: null, classroomAvailable: false, lessons: [] };
  const lessons = [];
  for (const l of s.lessons) {
    const classroomId = ref.parse(l.classroom.id);
    const previous = await one(
      sql`select ss.session_key, ss.snapshot->>'phase' as phase,ss.last_active_at,ss.ended_at,ss.publication_version from student.student_sessions ss where ss.course_id=${c.id} and ss.user_id=${u.id} and ss.classroom_id=${classroomId} and ss.revoked_at is null and ss.publication_id=${s.publication.publicationId} and ss.publication_version=${s.publication.version} order by ss.last_active_at desc nulls last limit 1`,
    );
    const progress = previous
      ? await rows(
          sql`select distinct scene_id from student.playback_progress where session_key=${previous.session_key} and user_id=${u.id} and course_id=${c.id} and classroom_id=${classroomId}`,
        )
      : [];
    lessons.push({
      id: l.id,
      title: l.title,
      week: l.week,
      lessonNumber: l.lessonNumber,
      classroomId,
      publishedAt: l.publishedAt,
      playerUrl: '/classroom-player/' + classroomId + '?embedded=player',
      phase: previous?.phase,
      finished: !!previous?.ended_at,
      seen: progress.map((p) => p.scene_id),
      pages: l.classroom.scenes.map((x: any) => ({
        id: x.id,
        title: x.title,
        type: x.type,
        summary: summary(x),
      })),
    });
  }
  return {
    knowledgePackage: { ...s.publication, entries: s.entries },
    lessons,
    classroomAvailable: lessons.length > 0,
  };
}
@Controller('api/v1/internal/teacher')
export class Teacher {
  @Post('published-lesson-knowledge') @HttpCode(200) async prepare(@Req() r: Request) {
    service(r);
    const course = ref.parse(r.body.course_id),
      artifact = ref.parse(r.body.artifact_id);
    const c = await one(
      sql`select c.id,c.owner_id,l.external_course_id as external from course c join teacher_course_link l on c.id=l.course_id where c.id::text=${course} or l.external_course_id=${course}`,
    );
    check(c, 404);
    const data = await facts(c.owner_id, 'artifacts/' + artifact + '/published-lesson'),
      l = data.lesson;
    check(
      data.published &&
        l &&
        l.courseId === c.external &&
        l.classroomId === l.classroom?.id &&
        Array.isArray(l.classroom.scenes),
      409,
      '未找到已发布课时',
    );
    const scenes = l.classroom.scenes;
    const videoRevision = createHash('sha256')
      .update(stable([l.classroom.id, l.publishedAt, scenes]))
      .digest('hex');
    const points = scenes
      .filter((x: any) => x.type === 'slide')
      .map((x: any) => ({
        id: x.id,
        type: 'slide',
        title: x.title,
        description: summary(x).slice(0, 180),
        content: summary(x),
        details: [],
      }));
    // Derivation is deterministic and local. Never replace earlier teacher-approved points.
    await db.execute(sql`insert into student.published_lesson_knowledge(course_id,lesson_id,video_revision,classroom_id,scenes,points,coverage,status,extractor_hash)
 values(${c.id},${l.lessonId},${videoRevision},${l.classroomId},${JSON.stringify(scenes)}::jsonb,${JSON.stringify(points)}::jsonb,${JSON.stringify({ sceneCount: scenes.length })}::jsonb,'ready','published-slides-v1')
 on conflict(course_id,lesson_id,video_revision) do nothing`);
    return { lessonId: l.lessonId, videoRevision };
  }
  @Post('pi-turn') @HttpCode(200) async editor(@Req() r: Request) {
    service(r);
    const b = z
      .object({
        course: ref,
        session: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
        text: z.string().trim().min(1).max(16000),
      })
      .parse(r.body);
    const c = await one(
      sql`select c.id,c.title,c.owner_id from course c join teacher_course_link l on c.id=l.course_id join "user" u on u.id=c.owner_id where (l.external_course_id=${b.course} or c.id::text=${b.course}) and u.role='teacher' and u.is_active and not u.is_superuser`,
    );
    check(c);
    check(env.PILOT_MODEL_SERVICE_KEY, 503);
    const response = await fetch(
      new URL('/api/internal/editor/turn', env.PILOT_API_ORIGIN || 'http://127.0.0.1:3411'),
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(140000),
        headers: { 'Content-Type': 'application/json', 'X-Pilot-Key': env.PILOT_MODEL_SERVICE_KEY },
        body: JSON.stringify({ ...b, owner: c.owner_id, title: c.title, course: c.id }),
      },
    );
    check(response.ok, 503);
    return response.json();
  }
  @Post('authorize') @HttpCode(200) authorize(@Req() r: Request) {
    service(r);
    return authorize(r.body);
  }
  @Get('course-alias/:id') async alias(@Req() r: Request) {
    service(r);
    const id = ref.parse(r.params.id);
    const link = await one(
      sql`select course_id,external_course_id from teacher_course_link where course_id::text=${id} or external_course_id=${id}`,
    );
    check(link, 404);
    return {
      platformCourseId: link.course_id,
      legacyCourseId: link.external_course_id === id ? null : link.external_course_id,
    };
  }
  @Post('courses') @HttpCode(200) async register(@Req() r: Request) {
    service(r);
    const teacher = await identity(undefined, uuid.parse(r.body.teacher_id));
    check(isTeacher(teacher));
    const id = uuid.parse(r.body.course_id),
      title = z.string().min(1).max(255).parse(r.body.title),
      description = z.string().max(2000).nullish().parse(r.body.description) ?? null;
    return db.transaction(async (tx) => {
      const c = await one(
        sql`insert into course(id,owner_id,title,description,created_at,enroll_code) values(${id},${teacher.id},${title},${description},now(),${randomBytes(4).toString('hex').toUpperCase()}) on conflict(id) do update set title=excluded.title,description=coalesce(excluded.description,course.description) where course.owner_id=excluded.owner_id returning id`,
        tx,
      );
      check(c, 409);
      await tx.execute(
        sql`insert into teacher_course_link(course_id,external_course_id) values(${id},${id}) on conflict(course_id) do nothing`,
      );
      return c;
    });
  }
  @Get('courses/:id/members') async members(@Req() r: Request) {
    const c = await owned(r);
    return { courseId: c.id, members: await members(c.id) };
  }
  @Get('courses/:id/enrollment') async code(@Req() r: Request) {
    const c = await owned(r);
    await published(c);
    return { courseId: c.id, enrollCode: c.enroll_code };
  }
  @Get('courses/:id/roster-progress') async progress(@Req() r: Request) {
    return roster(await owned(r));
  }
  @Get('courses/:id/student-profiles') async profiles(@Req() r: Request) {
    const c = await owned(r);
    return { entries: await entries(c.id), members: await members(c.id) };
  }
  @Put('courses/:id/student-profiles') async change(@Req() r: Request) {
    const c = await owned(r);
    const b = z
      .object({ entries: z.array(entry).min(1).max(2000), previous: z.array(entry).max(2000) })
      .parse(r.body);
    return db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from course where id=${c.id} for update`);
      const old = await entries(c.id, tx);
      const before = new Map(b.previous.map((v) => [v.studentNumber, JSON.stringify(v)]));
      check(
        old.length === before.size &&
          old.every((v) => JSON.stringify(entry.parse(v)) === before.get(v.studentNumber)),
        409,
        '名单已更新，请刷新后重试',
      );
      const numbers = b.entries.map((v) => v.studentNumber);
      const linked = b.entries.flatMap((v) => (v.studentId ? [v.studentId] : []));
      const enrolled = new Set((await members(c.id, tx)).map((m) => m.studentId));
      check(
        numbers.length === new Set(numbers).size &&
          linked.length === new Set(linked).size &&
          linked.every((id) => enrolled.has(id)) &&
          !old.some((v) => !numbers.includes(v.studentNumber) && linked.includes(v.studentId)),
        422,
        '学号或账号重复，或学生未选课',
      );
      await tx.execute(
        sql`update course_student_profile set user_id=null where course_id=${c.id} and student_number=any(${sql.param(numbers)}::text[])`,
      );
      for (const v of b.entries)
        await tx.execute(
          sql`insert into course_student_profile(course_id,student_number,name,major,grade,gender,user_id,updated_at) values(${c.id},${v.studentNumber},${v.name},${v.major},${v.grade},${v.gender},${v.studentId},now()) on conflict(course_id,student_number) do update set name=excluded.name,major=excluded.major,grade=excluded.grade,gender=excluded.gender,user_id=excluded.user_id,updated_at=excluded.updated_at`,
        );
      return { entries: await entries(c.id, tx) };
    });
  }
}
