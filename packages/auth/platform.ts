import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { db, sql, one, all, mutex, type Tx } from '../database/index';
import { Failure, requireThat, id, type Person } from '../contracts/index';

export const platform = process.env.PLATFORM_SESSION_ORIGIN;
const grants = new WeakMap<Person, (course: string, owner: string) => Promise<void>>();
const identity = z.object({
  id,
  is_active: z.literal(true),
  is_superuser: z.boolean(),
  role: z.string(),
});
const courseInfo = z.object({
  id,
  owner_id: id,
  title: z.string().min(1).max(255),
  created_at: z.string().nullish(),
});

export async function readPlatform(cookie: string | undefined, path: string) {
  const session = cookie?.match(/(?:^|;\s*)agentedu_session=([\w-]{32,128})(?:;|$)/)?.[1];
  requireThat(platform && session, 'LOGIN_REQUIRED', 401);
  const res = await fetch(new URL('/api/v1/' + path, platform), {
    headers: { Cookie: 'agentedu_session=' + session },
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
    cache: 'no-store',
  });
  if (res.status === 401) throw new Failure('LOGIN_REQUIRED', false, 401);
  if ([403, 404].includes(res.status)) throw new Failure('FORBIDDEN', false, 403);
  requireThat(res.ok, 'PLATFORM_UNAVAILABLE', 503);
  return res.json();
}

// Never copy passwords, email addresses, access tokens or cookies into the new database.
export async function ensureAccount(tx: Tx, user: Person) {
  const result = await one(
    tx,
    sql`insert into account(id,tenant,email,passwd,role)
    values(${user.id},${user.tenant},${user.id + '@platform.invalid'},'!platform',${user.role})
    on conflict(id) do update set role=excluded.role, active=true
    where account.tenant=excluded.tenant and account.passwd='!platform'
      and (account.role<>excluded.role or not account.active) returning id`,
  );
  if (!result)
    requireThat(
      await one(
        tx,
        sql`select 1 from account where id=${user.id}
    and tenant=${user.tenant} and passwd='!platform' and role=${user.role} and active`,
      ),
      'ACCOUNT_CONFLICT',
    );
}

export async function platformUser(cookie: string | undefined, tenant: string) {
  const raw = identity.parse(await readPlatform(cookie, 'users/me'));
  const role = raw.is_superuser ? 'admin' : raw.role;
  requireThat(role === 'teacher' || role === 'student' || role === 'admin');
  const user: Person = { id: raw.id, role, tenant };
  // Bound to this request and deliberately absent from JSON, jobs, logs and SSE data.
  grants.set(user, async (course, owner) => {
    const current = courseInfo.parse(await readPlatform(cookie, 'courses/' + id.parse(course)));
    requireThat(current.id === course && current.owner_id === owner);
  });
  const found = await one(
    db,
    sql`select 1 from account where id=${user.id} and tenant=${tenant} and role=${role} and active and passwd='!platform'`,
  );
  if (!found) await ensureAccount(db, user);
  return user;
}

export async function checkPlatformCourse(user: Person, course: string, owner: string) {
  await grants.get(user)?.(course, owner);
}

export async function syncCourses(user: Person, cookie?: string) {
  if (!platform || user.role === 'admin') return [];
  const teacher = user.role === 'teacher';
  const response = z
    .object({ data: z.array(courseInfo), count: z.number().int() })
    .parse(await readPlatform(cookie, teacher ? 'courses/?limit=10000' : 'enrollments/my-courses'));
  requireThat(response.count === response.data.length, 'INCOMPLETE_ROSTER', 503);
  return db.transaction(async (tx) => {
    await mutex(tx, 'roster:' + user.id);
    const ids: string[] = [];
    const archived = new Set(
      (
        await all(
          tx,
          sql`select source_key from legacy_ref where source='archived.course' and owner_id=${user.id}`,
        )
      ).map((row) => row.source_key),
    );
    for (const c of [...response.data].sort((a, b) => a.id.localeCompare(b.id))) {
      requireThat(teacher ? c.owner_id === user.id : c.owner_id !== user.id);
      if (teacher && archived.has(c.id)) continue;
      if (!teacher)
        await tx.execute(sql`insert into account(id,tenant,email,passwd,role,active)
        values(${c.owner_id},${user.tenant},${c.owner_id + '@platform.invalid'},'!platform','teacher',false)
        on conflict(id) do nothing`);
      const found = await one(
        tx,
        sql`insert into course(id,owner_id,title,code,tenant,from_platform,created_at)
        values(${c.id},${c.owner_id},${c.title},${randomBytes(4).toString('hex').toUpperCase()},${user.tenant},true,coalesce(${c.created_at || null}::timestamptz,now()))
        on conflict(id) do update set title=excluded.title where course.from_platform and course.owner_id=excluded.owner_id and course.tenant=excluded.tenant
        returning id`,
      );
      requireThat(found, 'COURSE_CONFLICT');
      ids.push(c.id);
      if (!teacher)
        await tx.execute(
          sql`insert into member(course_id,user_id,from_platform) values(${c.id},${user.id},true) on conflict do nothing`,
        );
    }
    if (!teacher)
      await tx.execute(
        sql`delete from member where user_id=${user.id} and from_platform and not(course_id=any(${sql.param(ids)}::uuid[]))`,
      );
    return ids;
  });
}
