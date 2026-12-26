import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Controller, Get, Module, Req } from '@nestjs/common';
import { json, urlencoded } from 'express';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { pool, one, sql, Errors, env, current, type Request, type Response } from './core';
import { Teacher } from './teacher';
import { Models } from './models';
import { Identity } from './identity';
import { Courses } from './courses';
import { Preview } from './preview';

@Controller()
class Health {
  @Get(['api/v1/utils/health-check', 'api/session/health']) async check() {
    await one(sql`select 1 from public.course limit 1`);
    return { ok: true, revision: env.PILOT_REVISION, service: 'nest-platform' };
  }
  @Get(['api/v1/student/status', 'api/v1/platform/status']) async state(@Req() r: Request) {
    await current(r);
    return this.check();
  }
}
@Module({ controllers: [Identity, Models] })
class AccountsModule {}
@Module({ controllers: [Courses, Teacher, Preview] })
class ClassroomModule {}
@Module({ imports: [AccountsModule, ClassroomModule], controllers: [Health] })
class PlatformModule {}
const app = await NestFactory.create(PlatformModule, { logger: ['error', 'warn'], bodyParser: false });
app.useGlobalFilters(new Errors());
app.use((_: Request, res: Response, next: () => void) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
app.use(json({ limit: '2mb' }));
app.use(urlencoded({ extended: false, limit: '16kb' }));
const spec = SwaggerModule.createDocument(
  app,
  new DocumentBuilder()
    .setTitle('Pilot platform')
    .setVersion('1.0')
    .addCookieAuth('agentedu_session')
    .build(),
);
SwaggerModule.setup('internal/docs', app, spec, { jsonDocumentUrl: 'internal/openapi.json' });
await app.listen(Number(env.PLATFORM_PORT || 3420), env.PLATFORM_BIND || '127.0.0.1');
console.log('Nest platform ready', env.PILOT_REVISION);
async function stop() {
  await app.close();
  await pool.end();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
