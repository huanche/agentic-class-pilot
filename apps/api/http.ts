import {
  Catch,
  type ArgumentsHost,
  Controller,
  Get,
  Res,
  Req,
  Post,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  HttpException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { db, sql, one, hash } from '../../packages/database/index';
import { platform, platformUser } from '../../packages/auth/platform';
import { authenticate, login, register, cookie, defaultTenant } from '../../packages/auth/index';
import { Failure, requireThat, id, type Person } from '../../packages/contracts/index';
import { profile, config } from '../../packages/config/index';
export type R = Request & { user: Person };
export type { Response };
export function token(r: Request) {
  return (
    r.headers.authorization?.match(/^Bearer ([\w-]+)$/)?.[1] ||
    r.headers.cookie?.match(/(?:^|;\s*)pilot_sid=([\w-]+)/)?.[1] ||
    ''
  );
}
export const identityFor = (r: R) =>
  platform ? platformUser(r.headers.cookie, defaultTenant) : authenticate(token(r));
export const param = (r: Request, name = 'id') => id.parse(r.params[name]);
export function role(r: R, role: Person['role']) {
  requireThat(r.user.role === role);
  return r.user;
}
@Injectable()
export class Gate implements CanActivate {
  async canActivate(ctx: ExecutionContext) {
    const r = ctx.switchToHttp().getRequest<R>();
    if (r.path === '/api/internal/editor/turn' && r.method === 'POST') {
      const key = process.env.PILOT_MODEL_SERVICE_KEY;
      const supplied = r.headers['x-pilot-key'];
      requireThat(
        platform &&
          key &&
          typeof supplied === 'string' &&
          Buffer.byteLength(supplied) === Buffer.byteLength(key) &&
          timingSafeEqual(Buffer.from(key), Buffer.from(supplied)),
      );
      return true;
    }
    if (r.method !== 'GET' && (platform || r.headers.origin)) {
      const expected = process.env.WEB_ORIGIN || 'http://127.0.0.1:3410';
      requireThat(
        r.headers.origin === expected ||
          (profile !== 'production' && r.headers.origin === 'http://localhost:3410'),
        'INVALID_ORIGIN',
      );
    }
    if (platform) requireThat(!r.path.toLowerCase().startsWith('/api/auth/'), 'PLATFORM_SIGN_IN', 404);
    if (['/api/health', '/api/auth/login', '/api/auth/register', '/api/classroom'].includes(r.path))
      return true;
    r.user = await identityFor(r);
    return true;
  }
}
@Catch()
export class Errors {
  catch(e: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const code =
      e instanceof Failure
        ? e.code
        : e instanceof z.ZodError
          ? 'INVALID_INPUT'
          : e instanceof HttpException
            ? 'HTTP_ERROR'
            : 'SERVICE_ERROR';
    if (code === 'SERVICE_ERROR')
      console.error(
        'api.error',
        (e as any)?.cause?.code || 'unknown',
        (e as any)?.stack
          ?.split('\n')
          .filter((s: string) => s.includes('apps/api/'))
          .slice(-2),
      );
    if (!res.headersSent)
      res
        .status(
          e instanceof Failure
            ? e.http
            : e instanceof z.ZodError
              ? 400
              : e instanceof HttpException
                ? e.getStatus()
                : 503,
        )
        .json({ error: code });
  }
}
const credentials = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(128),
});
@Controller('auth')
export class AuthController {
  @Post('register') async signup(@Req() r: R) {
    requireThat(!platform, 'PLATFORM_SIGN_IN', 404);
    const b = credentials
      .extend({ role: z.enum(['teacher', 'student']), invite: z.string().optional() })
      .parse(r.body);
    if (b.role === 'teacher' && profile === 'production')
      requireThat(!!process.env.TEACHER_INVITE && b.invite === process.env.TEACHER_INVITE);
    return register(b.email, b.password, b.role);
  }
  @Post('login') async signin(@Req() r: R, @Res() res: Response) {
    requireThat(!platform, 'PLATFORM_SIGN_IN', 404);
    const b = credentials.parse(r.body);
    const result = await login(b.email, b.password);
    res.setHeader('Set-Cookie', cookie(result.token));
    res.json(result.user);
  }
  @Post('logout') async logout(@Req() r: R, @Res() res: Response) {
    await db.execute(sql`delete from login_session where digest=${hash(token(r))}`);
    res.setHeader('Set-Cookie', cookie(''));
    res.json({ ok: true });
  }
}
@Controller()
export class UserController {
  @Get('me') me(@Req() r: R) {
    return r.user;
  }
  @Get('health') async health() {
    await db.execute(sql`select 1`);
    return {
      ok: true,
      revision: config.revision,
      model: config.provider,
      synthetic:
        profile !== 'production' &&
        config.provider === 'mock' &&
        !process.env.TTS_URL &&
        ['TEACHER_PROVIDER', 'STUDENT_PROVIDER'].every((k) =>
          ['mock', 'default'].includes(process.env[k] || 'default'),
        ),
    };
  }
}
@Controller('organization')
export class OrganizationController {
  @Get() get(@Req() r: R) {
    return one(db, sql`select * from organization where id=${r.user.tenant}`);
  }
}
@Controller('models')
export class ModelController {
  @Get() list(@Req() r: R) {
    role(r, 'teacher');
    return {
      provider: config.provider,
      available: [
        'default',
        ...['deepseek', 'qwen', 'compatible'].filter(
          (k) =>
            process.env[k.toUpperCase() + '_API_KEY'] ||
            process.env.AVAILABLE_MODELS?.split(',').includes(k),
        ),
      ],
    };
  }
}
