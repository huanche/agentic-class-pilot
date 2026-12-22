import { Controller, Get, Post, Req, Res } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { db, sql, one, all, pool } from '../../packages/database/index';

import { createDraft } from '../../packages/courseware/operations';
import { view, control } from '../../packages/queue/index';
import type { Task } from '../../packages/database/schema';
import { key, request, requireThat } from '../../packages/contracts/index';
import { param, role, token, type R, type Response } from './http';
import { authenticate } from '../../packages/auth/index';

export async function owned(r: R) {
  const t = await one<Task>(
    db,
    sql`select * from task where id=${param(r)} and tenant_id=${r.user.tenant} and (user_id=${r.user.id} or ${r.user.role === 'admin'})`,
  );
  requireThat(t);
  return t;
}
@Controller('tasks')
export class TaskController {
  @Post() async create(@Req() r: R) {
    const u = role(r, 'teacher'),
      b = request.parse(r.body),
      k = key.parse(r.headers['idempotency-key']);
    return db.transaction((tx) => createDraft(tx, u, b, k));
  }
  @Get(':id') async get(@Req() r: R) {
    return view(await owned(r));
  }
  @Post(':id/cancel') cancel(@Req() r: R) {
    return control(r.user, param(r), 'cancel');
  }
  @Post(':id/retry') retry(@Req() r: R) {
    return control(r.user, param(r), 'retry');
  }
}
const listeners = new EventEmitter();
listeners.setMaxListeners(0);
export let live = 0;
export async function listenEvents() {
  const client = await pool.connect();
  await client.query('LISTEN pilot_events');
  client.on('notification', (e) => {
    if (e.payload) {
      const [task, session] = JSON.parse(e.payload);
      listeners.emit(task);
      listeners.emit(session);
    }
  });
  client.on('error', () => console.warn('events.polling'));
  return () => client.release(true);
}
@Controller()
export class EventController {
  @Get('tasks/:id/events') async task(@Req() r: R, @Res() res: Response) {
    await owned(r);
    return this.stream(r, res, false);
  }
  @Get('agent/sessions/:id/events') async chat(@Req() r: R, @Res() res: Response) {
    requireThat(
      await one(db, sql`select 1 from conversation where id=${param(r)} and user_id=${r.user.id}`),
    );
    return this.stream(r, res, true);
  }
  async stream(r: R, res: Response, session: boolean) {
    const target = param(r);
    let cursor = String(r.headers['last-event-id'] || r.query.after || 0);
    requireThat(/^\d{1,18}$/.test(cursor), 'BAD_CURSOR', 400);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache,no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    live++;
    let reading = false,
      again = false,
      closed = false;
    const read = async () => {
      if (reading) {
        again = true;
        return;
      }
      reading = true;
      try {
        do {
          again = false;
          const events = await all(
            db,
            sql`select id,kind,data from event where ${session ? sql`resource_id` : sql`task_id`}=${target} and id>${cursor} order by id limit 100`,
          );
          if (closed) return;
          for (const event of events) {
            cursor = event.id;
            if (
              !res.write(
                'id: ' +
                  cursor +
                  '\nevent: ' +
                  event.kind +
                  '\ndata: ' +
                  JSON.stringify(event.data) +
                  '\n\n',
              )
            ) {
              res.end();
              return;
            }
          }
          if (events.length === 100) again = true;
        } while (again && !closed);
      } catch {
        res.end();
      } finally {
        reading = false;
      }
    };
    const heartbeat = setInterval(async () => {
      try {
        await authenticate(token(r));
        res.write(': heartbeat\n\n');
        await read();
      } catch {
        res.end();
      }
    }, 12000);
    res.once('close', () => {
      closed = true;
      live--;
      clearInterval(heartbeat);
      listeners.off(target, read);
    });
    listeners.on(target, read);
    await read();
  }
}
