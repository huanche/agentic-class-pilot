import { Catch, HttpException, type ArgumentsHost } from '@nestjs/common';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export { sql, z };
export type { Request, Response };
export const env = process.env;
export const origin = new URL(env.WEB_ORIGIN!).origin;
export const upstream = new URL(env.TEACHER_URL!);
export const teacherKey = env.TEACHER_SERVICE_KEY!;
const secret = env.SECRET_KEY!;
if (!env.PLATFORM_DATABASE_URL || !secret || secret.length < 24 || !teacherKey || teacherKey.length < 16)
  throw Error('Missing platform credentials');
if (env.PILOT_ENV === 'production' && !origin.startsWith('https://'))
  throw Error('HTTPS origin required');
export const pool = new Pool({
  connectionString: env.PLATFORM_DATABASE_URL.replace(/^postgresql\+psycopg[0-9]*:/, 'postgresql:'),
  max: 10,
  connectionTimeoutMillis: 4000,
  statement_timeout: 9000,
  options: '-c search_path=public -c lock_timeout=5000 -c idle_in_transaction_session_timeout=15000',
});
pool.on('error', () => console.error('platform.db.disconnected'));
export const db = drizzle(pool);
export type Tx = Pick<typeof db, 'execute'>;
export const uuid = z.string().uuid();
export const ref = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const mac = (s: string) => createHmac('sha256', secret).update(s).digest('hex');
export function same(v: unknown, expected: string) {
  return (
    typeof v === 'string' &&
    v.length > 0 &&
    Buffer.byteLength(v) === Buffer.byteLength(expected) &&
    timingSafeEqual(Buffer.from(v), Buffer.from(expected))
  );
}
export const token = (r: Request) =>
  r.headers.cookie?.match(/(?:^|;\s*)agentedu_session=([\w-]{32,128})(?=;|$)/)?.[1];
export const csrf = (t: string) => mac('learning-csrf:v1:' + digest(t));
export function check(value: unknown, code = 403, detail = '无权访问该资源'): asserts value {
  if (!value) throw new HttpException(detail, code);
}
export function service(r: Request) {
  check(same(r.headers['x-teacher-service-key'], teacherKey));
}
export function browser(r: Request, write = false) {
  check(r.headers.origin === origin, 403, '请求来源不匹配');
  if (write)
    check(same(r.headers['x-csrf-token'], csrf(token(r) || '')), 403, '会话已更新，请刷新后重试');
}
export const rows = async (q: SQL, conn: Tx = db) =>
  (await conn.execute(q)).rows as Record<string, any>[];
export const one = async (q: SQL, conn: Tx = db) => (await rows(q, conn))[0];
export type User = {
  id: string;
  email: string;
  full_name: string | null;
  is_active: boolean;
  is_superuser: boolean;
  role: string;
  created_at: string;
  expires_at?: Date;
};
export const fields = sql`u.id,u.email,u.full_name,u.is_active,u.is_superuser,u.role,u.created_at`;
export function safe(u: User) {
  return {
    id: u.id,
    email: u.email,
    full_name: u.full_name,
    role: u.role,
    is_active: u.is_active,
    is_superuser: u.is_superuser,
    created_at: u.created_at,
  };
}
export async function identity(raw: string | undefined, subject?: string): Promise<User> {
  check(subject || raw, 401, '请先登录');
  const u = subject
    ? await one(sql`select ${fields} from "user" u where u.id=${uuid.parse(subject)} and u.is_active`)
    : await one(
        sql`select ${fields},s.expires_at from browser_session s join "user" u on u.id=s.user_id where s.token_hash=${digest(raw!)} and s.expires_at>now() and u.is_active`,
      );
  check(u, 401, '登录已失效，请重新登录');
  return u as User;
}
export async function current(r: Request, role?: 'admin' | 'teacher' | 'student') {
  const u = await identity(token(r));
  if (role) check(role === 'admin' ? u.is_superuser : u.role === role);
  return u;
}
export function internalUser(r: Request) {
  service(r);
  return identity(undefined, uuid.parse(r.headers['x-platform-subject']));
}
export const isTeacher = (u: User) => u.is_superuser || u.role === 'teacher';
export async function courseFor(u: User, course: string, edit = false, tx: Tx = db) {
  const key = ref.parse(course);
  const row = await one(
    sql`select c.*,coalesce(l.external_course_id,c.id::text) as external, exists(select 1 from enrollment e where e.course_id=c.id and e.student_id=${u.id}) as enrolled from course c left join teacher_course_link l on l.course_id=c.id where c.id::text=${key} or l.external_course_id=${key} order by (c.id::text=${key}) desc limit 1`,
    tx,
  );
  check(row, 404, '课程不存在');
  check(
    u.is_superuser ||
      (u.role === 'teacher' && row.owner_id === u.id) ||
      (!edit && u.role === 'student' && row.enrolled),
  );
  return row;
}
export async function facts(subject: string, path: string): Promise<any> {
  const res = await fetch(new URL('/api/internal/platform/' + path, upstream), {
    headers: { 'X-Platform-Service-Key': teacherKey, 'X-Platform-Subject': uuid.parse(subject) },
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  check(res.ok, res.status === 404 ? 404 : 503, '课堂数据暂时不可用，请重试');
  return res.json();
}
@Catch()
export class Errors {
  catch(e: unknown, h: ArgumentsHost) {
    const r = h.switchToHttp().getResponse<Response>();
    const code = e instanceof HttpException ? e.getStatus() : e instanceof z.ZodError ? 400 : 503;
    if (code >= 500)
      console.error(
        'platform.request_failed',
        h.switchToHttp().getRequest<Request>().route?.path,
        (e as any)?.cause?.code || 'unavailable',
      );
    if (!r.headersSent)
      r.status(code).json({
        detail:
          e instanceof HttpException
            ? e.message
            : code === 400
              ? '参数不正确'
              : '服务暂时不可用，请重试',
      });
  }
}
