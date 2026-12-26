import { Controller, Get, Post, Patch, Req, Res, HttpCode } from '@nestjs/common';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { verify, hash } from '@node-rs/argon2';
import {
  db,
  sql,
  z,
  check,
  same,
  browser,
  current,
  safe,
  one,
  rows,
  fields,
  uuid,
  csrf,
  token,
  mac,
  digest,
  env,
  origin,
  type Request,
  type Response,
} from './core';

const email = z.string().trim().email().max(254).toLowerCase();
const pass = z.string().min(8).max(128);
const name = z.string().trim().min(1).max(128);
const roles = z.enum(['teacher', 'student']);
const cookie = (res: Response, value: string) =>
  res.cookie('agentedu_session', value, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: origin.startsWith('https:'),
    maxAge: value ? 43200000 : 0,
  });
const mailer = createRequire(import.meta.url)('nodemailer');
async function send(to: string, subject: string, text: string) {
  check(env.SMTP_HOST && env.EMAILS_FROM_EMAIL, 503, '邮件服务未配置');
  const transport = mailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT),
    secure: /^(true|1|yes)$/i.test(env.SMTP_SSL || ''),
    requireTLS: true,
    connectionTimeout: 8000,
    socketTimeout: 12000,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
  });
  await transport.sendMail({ from: env.EMAILS_FROM_EMAIL, to, subject, text });
}
async function codeFor(r: Request, reset: boolean) {
  browser(r);
  const address = email.parse(reset ? r.params.email : r.body.email);
  const reply = { message: reset ? '如账号存在，验证码将发送至邮箱。' : '验证码已发送至邮箱' };
  const user = await one(sql`select id from "user" where lower(email)=${address}`);
  if (reset && !user) return reply;
  check(reset || !user, 409, '该邮箱已注册');
  const code = String(randomInt(100000, 1000000));
  const record = randomUUID();
  const key = mac((reset ? 'reset:' : 'register:') + address + ':' + code);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${address}))`);
    const state = await one(
      sql`select count(*) as n,max(created_at)>now()-interval '60 seconds' as cooldown from emailverification where email=${address} and created_at>now()-interval '24 hours'`,
      tx,
    );
    check(!state.cooldown && Number(state.n) < 10, 429, '请求过于频繁，请稍后重试');
    await tx.execute(
      sql`update emailverification set expires_at=now() where email=${address} and expires_at>now()`,
    );
    await tx.execute(
      sql`insert into emailverification(id,email,code_hash,attempts,created_at,expires_at) values(${record},${address},${key},0,now(),now()+interval '10 minutes')`,
    );
  });
  await send(
    address,
    reset ? '重置密码验证码' : '注册验证码',
    '验证码为 ' + code + '，十分钟内有效。请勿转发。',
  );
  return reply;
}
async function confirm(r: Request, reset: boolean) {
  browser(r);
  const address = email.parse(r.body.email),
    code = z
      .string()
      .regex(/^\d{6}$/)
      .parse(r.body.code);
  const password = await hash(pass.parse(reset ? r.body.new_password : r.body.password));
  const verified = await db.transaction(async (tx) => {
    const v = await one(
      sql`select * from emailverification where email=${address} and expires_at>now() and attempts<5 order by created_at desc limit 1 for update`,
      tx,
    );
    if (!v) return false;
    if (!same(v.code_hash, mac((reset ? 'reset:' : 'register:') + address + ':' + code))) {
      await tx.execute(sql`update emailverification set attempts=attempts+1 where id=${v.id}`);
      return false;
    }
    await tx.execute(sql`update emailverification set expires_at=now() where id=${v.id}`);
    if (reset) {
      const user = await one(
        sql`update "user" set hashed_password=${password} where lower(email)=${address} returning id`,
        tx,
      );
      check(user, 400);
      await tx.execute(sql`delete from browser_session where user_id=${user.id}`);
    } else {
      const u = await one(
        sql`insert into "user"(id,email,full_name,role,is_active,is_superuser,hashed_password,created_at) values(${randomUUID()},${address},${name.parse(r.body.full_name)},${roles.parse(r.body.role)},true,false,${password},now()) on conflict do nothing returning id`,
        tx,
      );
      check(u, 409, '该邮箱已注册');
    }
    return true;
  });
  check(verified, 400, '验证码无效或已过期');
  return { message: reset ? '密码已重置，请重新登录' : '注册成功，请登录' };
}

@Controller('api/v1')
export class Identity {
  @Post('login/access-token') @HttpCode(200) async login(@Req() r: Request, @Res() res: Response) {
    browser(r);
    const username = email.parse(r.body.username),
      password = z.string().min(1).max(256).parse(r.body.password);
    const u = await one(
      sql`select ${fields},u.hashed_password from "user" u where lower(u.email)=${username}`,
    );
    check(
      u && u.is_active && (await verify(u.hashed_password, password)),
      400,
      '邮箱或密码错误，或账号已停用',
    );
    const raw = randomBytes(48).toString('base64url');
    await db.transaction(async (tx) => {
      const valid = await one(
        sql`select id from "user" where id=${u.id} and hashed_password=${u.hashed_password} and is_active for update`,
        tx,
      );
      check(valid, 401);
      await tx.execute(sql`delete from browser_session where user_id=${u.id}`);
      await tx.execute(
        sql`insert into browser_session(token_hash,user_id,expires_at)values(${digest(raw)},${u.id},now()+interval '12 hours')`,
      );
    });
    cookie(res, raw);
    res.json({ id: u.id, role: u.role });
  }
  @Get('login/session') async session(@Req() r: Request) {
    const u = await current(r);
    return { userId: u.id, expiresAt: u.expires_at, csrfToken: csrf(token(r)!) };
  }
  @Get('users/me') async me(@Req() r: Request) {
    const u = await current(r);
    await db.execute(
      sql`update browser_session set last_seen_at=now() where token_hash=${digest(token(r)!)} and last_seen_at<now()-interval '60 seconds'`,
    );
    return safe(u);
  }
  @Post('logout') async logout(@Req() r: Request, @Res() res: Response) {
    browser(r, true);
    await db.execute(sql`delete from browser_session where token_hash=${digest(token(r)!)}`);
    cookie(res, '');
    res.json({ message: '已退出登录' });
  }
  @Post('users/send-verification-code') code(@Req() r: Request) {
    return codeFor(r, false);
  }
  @Post('users/signup') signup(@Req() r: Request) {
    return confirm(r, false);
  }
  @Post('password-recovery/:email') recover(@Req() r: Request) {
    return codeFor(r, true);
  }
  @Post('reset-password') reset(@Req() r: Request) {
    return confirm(r, true);
  }
  @Patch('users/me') async profile(@Req() r: Request) {
    browser(r, true);
    const u = await current(r);
    await db.execute(sql`update "user" set full_name=${name.parse(r.body.full_name)} where id=${u.id}`);
    return this.me(r);
  }
  @Patch('users/me/password') async password(@Req() r: Request) {
    browser(r, true);
    const u = await current(r);
    const prev = await one(sql`select hashed_password from "user" where id=${u.id}`);
    check(await verify(prev.hashed_password, pass.parse(r.body.current_password)), 400, '原密码错误');
    const next = await hash(pass.parse(r.body.new_password));
    await db.transaction(async (tx) => {
      check(
        await one(
          sql`update "user" set hashed_password=${next} where id=${u.id} and hashed_password=${prev.hashed_password} returning id`,
          tx,
        ),
        409,
      );
      await tx.execute(
        sql`delete from browser_session where user_id=${u.id} and token_hash<>${digest(token(r)!)}`,
      );
    });
    return { message: '密码已更新' };
  }
  @Get('users') async users(@Req() r: Request) {
    await current(r, 'admin');
    const offset = z.coerce.number().int().nonnegative().default(0).parse(r.query.skip);
    const limit = z.coerce.number().int().min(1).max(250).default(100).parse(r.query.limit);
    const data = await rows(
      sql`select ${fields} from "user" u order by u.created_at desc,u.id offset ${offset} limit ${limit}`,
    );
    return { data, count: Number((await one(sql`select count(*) as total from "user"`)).total) };
  }
  @Patch('users/:id') async update(@Req() r: Request) {
    browser(r, true);
    const admin = await current(r, 'admin');
    const id = uuid.parse(r.params.id);
    check(id !== admin.id);
    const active = z.boolean().parse(r.body.is_active);
    await db.transaction(async (tx) => {
      check(
        await one(
          sql`update "user" set is_active=${active} where id=${id} and not is_superuser returning id`,
          tx,
        ),
      );
      if (!active) await tx.execute(sql`delete from browser_session where user_id=${id}`);
    });
    return { id, is_active: active };
  }
}
