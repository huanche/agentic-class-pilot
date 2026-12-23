import { randomBytes } from 'node:crypto';
import { hash as password, verify } from '@node-rs/argon2';
import { compare } from 'bcryptjs';
import { db, sql, hash, one, type Tx } from '../database/index';
import { type Person, requireThat, Failure } from '../contracts/index';
import { checkPlatformCourse } from './platform';
import { profile } from '../config/index';
export const defaultTenant = '00000000-0000-4000-8000-000000000001';
export async function register(email: string, secret: string, role: Person['role']) {
  const result = await one(
    db,
    sql`insert into account(tenant,email,passwd,role) values(${defaultTenant},${email.toLowerCase()},${await password(secret)},${role}) on conflict(email) do nothing returning id`,
  );
  if (!result) throw new Failure('ACCOUNT_EXISTS');
  return result;
}
export async function login(email: string, secret: string) {
  const user = await one(db, sql`select * from account where email=${email.toLowerCase()} and active`);
  requireThat(
    user &&
      /^\$(?:argon2(?:id|i|d)|2[aby])\$/.test(user.passwd) &&
      (await (user.passwd.startsWith('$2')
        ? compare(secret, user.passwd)
        : verify(user.passwd, secret))),
    'INVALID_CREDENTIALS',
    401,
  );
  const token = randomBytes(32).toString('base64url');
  await db.execute(
    sql`insert into login_session(digest,user_id,expires_at) values(${hash(token)},${user.id},now()+interval '12 hours')`,
  );
  return { token, user: { id: user.id, role: user.role, tenant: user.tenant } };
}
export async function authenticate(token: string) {
  const user = await one<Person>(
    db,
    sql`select a.id,a.tenant,a.role from account a join login_session s on s.user_id=a.id where a.active and s.expires_at>now() and s.digest=${hash(token)}`,
  );
  requireThat(user, 'LOGIN_REQUIRED', 401);
  return user;
}
export function cookie(token: string) {
  return (
    'pilot_sid=' +
    token +
    '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' +
    (token ? '43200' : '0') +
    (profile === 'production' ? '; Secure' : '')
  );
}
export async function member(tx: Tx, u: Person, course: string, write = false) {
  const row = await one(
    tx,
    sql`select c.*, exists(select 1 from member m where m.user_id=${u.id} and m.course_id=c.id and not m.from_platform) as new_enrollment from course c where c.id=${course} and c.tenant=${u.tenant} and
 ((c.owner_id=${u.id} and ${u.role === 'teacher'}) or (${!write && u.role === 'student'} and exists(select 1 from member m where m.user_id=${u.id} and m.course_id=c.id)))`,
  );
  requireThat(row);
  if (row.from_platform && (write || !row.new_enrollment))
    await checkPlatformCourse(u, course, row.owner_id);
  return row;
}
export async function draftAccess(tx: Tx, u: Person, id: string, lock = false) {
  const d = await one(
    tx,
    sql`select * from draft where id=${id} ${lock ? sql`for update` : sql.empty()}`,
  );
  requireThat(d);
  await member(tx, u, d.course_id, true);
  return d;
}
