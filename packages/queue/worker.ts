import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BullModule, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import { EventEmitter } from 'node:events';
import { ZodError } from 'zod';
import { db, sql, json, one, pool, randomUUID } from '../database/index';
import type { Task } from '../database/schema';
import { config, prefix, type QueueName } from '../config/index';
import { connection } from '../redis/index';
import { checkVersion, emit, lockTask } from './index';
import { Failure } from '../contracts/index';
import type { Report, Commit } from '../courseware/index';
import { disconnectModel } from '../model-provider/index';
const cancelled = new EventEmitter();
const lease = sql`now()+${config.lease}*interval '1 millisecond'`;
async function calculate(t: Task, signal: AbortSignal, report: Report): Promise<Commit> {
  switch (t.type) {
    case 'outline':
      return (await import('../courseware/index')).outline(t, signal, report);
    case 'page':
      return (await import('../courseware/index')).generate(t, signal);
    case 'tts':
      return (await import('../tts/index')).speech(t, signal, report);
    case 'thumbnail':
      return (await import('../video/preview')).thumbnail(t, signal);
    case 'video':
      return (await import('../video/index')).video(t, signal, report);
    default: {
      const result = await (await import('../agent-core/index')).runAgent(t, signal, report);
      return async (tx) => {
        await tx.execute(
          sql`insert into message(session_id,seq,role,body)values(${t.resource_id},${t.resource_version},'assistant',${result.text})`,
        );
        await tx.execute(
          sql`update conversation set summary=${result.summary} where id=${t.resource_id}`,
        );
        const operation = result.requested
          ? await (await import('../courseware/operations')).consumeGrant(tx, t)
          : undefined;
        await emit(tx, t, 'message', { text: result.text, seq: t.resource_version, operation });
        return { seq: t.resource_version };
      };
    }
  }
}
export async function execute(q: QueueName, job: Job<{ id: string; version: number }>) {
  const { id, version } = job.data;
  const token = randomUUID();
  const t = await db.transaction(async (tx) => {
    const current = await lockTask(tx, id);
    if (
      !current ||
      current.queue !== q ||
      current.execution_version !== version ||
      !['queued', 'retry_wait', 'running'].includes(current.status)
    )
      return;
    if (
      current.status === 'running' &&
      current.lease_until &&
      new Date(current.lease_until) > new Date()
    )
      throw Error('ACTIVE_LEASE');
    const active = await one<Task>(
      tx,
      sql`update task set token=${token},lease_until=${lease},status='running',started_at=coalesce(started_at,now()),progress=1,attempts=attempts+1,error_code=null where id=${id} returning *`,
    );
    await emit(tx, active);
    return active;
  });
  if (!t) return;
  const controller = new AbortController(),
    signal = controller.signal;
  const abort = () => controller.abort(new Failure('CANCELLED'));
  cancelled.once(id, abort);
  const timer = setTimeout(
    () => controller.abort(new Failure('TIMEOUT', true)),
    t.type === 'video' ? Math.max(config.timeout, 600000) : config.timeout,
  );
  const heartbeat = setInterval(
    async () => {
      try {
        const ok = await one(
          db,
          sql`update task set lease_until=${lease} where id=${id} and token=${token} and status='running' returning id`,
        );
        if (!ok) abort();
      } catch {
        controller.abort(new Failure('DB_UNAVAILABLE', true));
      }
    },
    Math.max(250, Math.min(4000, config.lease / 3)),
  );
  const report: Report = async (kind, data) => {
    signal.throwIfAborted();
    await db.transaction(async (tx) => {
      const row = await lockTask(tx, id);
      if (row.token !== token || row.status !== 'running') throw new Failure('CANCELLED');
      if (kind === 'progress')
        await tx.execute(sql`update task set progress=${(data as any).progress} where id=${id}`);
      await emit(tx, row, kind, data);
    });
  };
  try {
    await db.transaction(async (tx) => {
      const current = await lockTask(tx, id);
      if (current.token !== token || current.status !== 'running') throw new Failure('CANCELLED');
      await checkVersion(tx, t);
    });
    const save = await calculate(t, signal, report);
    await db.transaction(async (tx) => {
      const current = await lockTask(tx, id);
      if (
        current.token !== token ||
        current.execution_version !== version ||
        current.status !== 'running'
      )
        throw new Failure('CANCELLED');
      signal.throwIfAborted();
      await checkVersion(tx, t);
      const result = await save(tx);
      signal.throwIfAborted();
      const updated = await one<Task>(
        tx,
        sql`update task set result=${json(result)},status=${t.type === 'outline' ? 'waiting_approval' : 'succeeded'},token=null,lease_until=null,progress=100,finished_at=now() where id=${id} returning *`,
      );
      await emit(tx, updated);
    });
  } catch (err) {
    const e = signal.aborted ? signal.reason : err;
    const code =
      e instanceof Failure ? e.code : e instanceof ZodError ? 'INVALID_STRUCTURE' : 'EXECUTION_FAILED';
    const retry =
      (e instanceof Failure ? e.retryable : !(e instanceof ZodError)) && t.attempts < config.attempts;
    const state = await db.transaction(async (tx) => {
      const row = await lockTask(tx, id);
      if (row.token !== token || row.execution_version !== version) return 'stale';
      const state =
        row.status === 'cancel_requested' || code === 'CANCELLED' || code === 'STALE_VERSION'
          ? 'cancelled'
          : retry
            ? 'retry_wait'
            : 'failed';
      const updated = await one<Task>(
        tx,
        sql`update task set status=${state},error_code=${code},token=null,lease_until=null,finished_at=case when ${state}='retry_wait' then null else now() end where id=${id} returning *`,
      );
      await emit(tx, updated);
      return state;
    });
    console.warn(
      JSON.stringify({ id, queue: q, code, state, reason: e instanceof Error ? e.name : 'Unknown' }),
    );
    if (state === 'retry_wait') throw Error(code);
    if (state === 'failed') throw new UnrecoverableError(code);
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    cancelled.off(id, abort);
  }
}
export async function start(queue: QueueName) {
  @Processor(queue, {
    concurrency: config.concurrency[queue],
    lockDuration: config.lease,
    stalledInterval: Math.max(1000, config.lease / 2),
    maxStalledCount: 2,
  })
  class ProcessorHost extends WorkerHost {
    process(job: Job) {
      return execute(queue, job);
    }
  }
  @Module({
    imports: [
      BullModule.forRoot({ connection: connection(true), prefix }),
      BullModule.registerQueue({ name: queue }),
    ],
    providers: [ProcessorHost],
  })
  class WorkerModule {}
  const listener = await pool.connect();
  await listener.query('LISTEN pilot_cancel');
  listener.on('notification', (e) => {
    if (e.payload) cancelled.emit(e.payload);
  });
  listener.on('error', () => process.exit(1));
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['error', 'warn'] });
  const worker = app.get(ProcessorHost).worker;
  worker.on('error', () => console.warn('worker.connection_error'));
  const id = randomUUID();
  let cpu = process.cpuUsage(),
    last = Date.now();
  async function ping() {
    const used = process.cpuUsage(cpu);
    const pct = (used.user + used.system) / Math.max(1, Date.now() - last) / 10;
    cpu = process.cpuUsage();
    last = Date.now();
    await db.execute(
      sql`insert into worker_health(id,queue,cpu,rss) values(${id},${queue},${pct},${process.memoryUsage().rss}) on conflict(id) do update set cpu=excluded.cpu,rss=excluded.rss,seen=now()`,
    );
  }
  await ping();
  const health = setInterval(
    () => void ping().catch(() => {}),
    Number(process.env.HEALTH_SAMPLE_MS || 5000),
  );
  console.log('Ready', queue, config.concurrency[queue]);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(health);
    await app.close();
    disconnectModel();
    listener.release(true);
    await pool.end();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
