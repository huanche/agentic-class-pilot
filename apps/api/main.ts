import 'reflect-metadata';
import { TeacherBridge } from './teacher-bridge';
import { HistoryController } from './history';
import { Module, Get, Req, Controller } from '@nestjs/common';
import { NestFactory, APP_GUARD } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { json as expressJson } from 'express';
import { config } from '../../packages/config/index';
import { metrics, timing } from '../../packages/observability/index';
import { all, db, sql, pool } from '../../packages/database/index';
import { view } from '../../packages/queue/index';
import type { Task } from '../../packages/database/schema';
import {
  role,
  type R,
  Errors,
  Gate,
  AuthController,
  UserController,
  OrganizationController,
  ModelController,
} from './http';
import { ReceiptController } from './receipts';
import { TaskController, EventController, listenEvents, live } from './tasks';
import {
  CourseController,
  MaterialController,
  WorkspaceController,
  PublicationController,
  StorageController,
  TTSController,
  VideoController,
  CoursewareController,
} from './course';
import { LearningController, AssessmentController, ChatController } from './learning';
@Controller('admin')
class AdminController {
  @Get('metrics') stats(@Req() r: R) {
    return metrics(role(r, 'admin').tenant, live);
  }
  @Get('tasks') async tasks(@Req() r: R) {
    const u = role(r, 'admin');
    return (
      await all<Task>(
        db,
        sql`select * from task where tenant_id=${u.tenant} order by created_at desc limit 200`,
      )
    ).map(view);
  }
  @Get('audit') audit(@Req() r: R) {
    const u = role(r, 'admin');
    return all(
      db,
      sql`select action,resource,a.created_at from audit a join account u on u.id=a.actor where u.tenant=${u.tenant} order by a.id desc limit 100`,
    );
  }
}
@Module({ controllers: [AuthController] })
class AuthModule {}
@Module({ controllers: [UserController] })
class UserModule {}
@Module({ controllers: [OrganizationController] })
class OrganizationModule {}
@Module({ providers: [{ provide: APP_GUARD, useClass: Gate }] })
class PermissionModule {}
@Module({ controllers: [CourseController] })
class CourseModule {}
@Module({ controllers: [WorkspaceController] })
class WorkspaceModule {}
@Module({ controllers: [MaterialController] })
class MaterialModule {}
@Module({ controllers: [CoursewareController] })
class CoursewareModule {}
@Module({ controllers: [PublicationController] })
class PublicationModule {}
@Module({ controllers: [LearningController, HistoryController] })
class LearningModule {}
@Module({ controllers: [AssessmentController] })
class AssessmentModule {}
@Module({ controllers: [ChatController, TeacherBridge] })
class AgentModule {}
@Module({ controllers: [ModelController] })
class ModelModule {}
@Module({ controllers: [TTSController] })
class TTSModule {}
@Module({ controllers: [VideoController] })
class VideoModule {}
@Module({ controllers: [StorageController] })
class StorageModule {}
@Module({ controllers: [TaskController] })
class TaskModule {}
@Module({ controllers: [EventController] })
class EventModule {}
@Module({ controllers: [AdminController, ReceiptController] })
class AuditModule {}
@Module({
  imports: [
    AuthModule,
    UserModule,
    OrganizationModule,
    PermissionModule,
    CourseModule,
    WorkspaceModule,
    MaterialModule,
    CoursewareModule,
    PublicationModule,
    LearningModule,
    AssessmentModule,
    AgentModule,
    ModelModule,
    TTSModule,
    VideoModule,
    StorageModule,
    TaskModule,
    EventModule,
    AuditModule,
  ],
})
class ApiModule {}
const app = await NestFactory.create(ApiModule, { logger: ['warn', 'error'], bodyParser: false });
app.use(expressJson({ limit: '2mb' }));
app.setGlobalPrefix('api');
app.useGlobalFilters(new Errors());
app.use((_req: R, res: import('express').Response, next: () => void) => {
  const start = performance.now();
  res.on('finish', () => {
    timing.count++;
    timing.total += performance.now() - start;
  });
  next();
});
const spec = SwaggerModule.createDocument(
  app,
  new DocumentBuilder()
    .setTitle('Agentic Class Pilot')
    .setVersion('2.0')
    .addCookieAuth('pilot_sid')
    .build(),
);
SwaggerModule.setup('api/docs', app, spec, { jsonDocumentUrl: 'api/openapi.json' });
const close = await listenEvents();
await app.listen(config.port, process.env.API_HOST || '127.0.0.1');
console.log('API ready', config.port);
async function stop() {
  close();
  await app.close();
  await pool.end();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
