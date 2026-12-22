import { Queue } from 'bullmq';
import { config, prefix, queues, type QueueName } from '../config/index';
import { connection } from '../redis/index';
import { db, one, all, sql, json, hash, mutex, type Tx } from '../database/index';
import type { Task } from '../database/schema';
import { Failure, requireThat, type Kind, type Person } from '../contracts/index';

const routing: Record<Kind, QueueName> = {
  teacher: 'teacher-agent',
  student: 'student-agent',
  outline: 'courseware',
  page: 'courseware',
  tts: 'tts',
  thumbnail: 'video-render',
  video: 'video-render',
};
export const view = (t: Task) => ({
  id: t.id,
  type: t.type,
  queue: t.queue,
  courseId: t.course_id,
  resourceId: t.resource_id,
  resourceVersion: t.resource_version,
  executionVersion: t.execution_version,
  progress: t.progress,
  status: t.status,
  errorCode: t.error_code,
  attempts: t.attempts,
  createdAt: t.created_at,
  finishedAt: t.finished_at,
});
export const jobId = (t: Task) => t.id + '-v' + t.execution_version;
export const owner = (t: Task): Person => ({
  id: t.user_id,
  tenant: t.tenant_id,
  role: t.type === 'student' ? 'student' : 'teacher',
});
export function producers() {
  return Object.fromEntries(
    queues.map((name) => {
      const queue = new Queue(name, {
        prefix,
        connection: connection(),
        defaultJobOptions: {
          attempts: config.attempts,
          backoff: { type: 'exponential', delay: 1200, jitter: 0.4 },
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: false,
        },
      });
      queue.on('error', () => {});
      return [name, queue];
    }),
  ) as Record<QueueName, Queue>;
}
export async function emit(tx: Tx, t: Task, kind = 'status', data: unknown = view(t)) {
  const e = await one(
    tx,
    sql`insert into event(task_id,resource_id,kind,data) values(${t.id},${t.resource_id},${kind},${json(data)}) returning id`,
  );
  await tx.execute(sql`select pg_notify('pilot_events',${JSON.stringify([t.id, t.resource_id, e.id])})`);
}
export async function existing(tx: Tx, user: Person, key: string, input: unknown) {
  await mutex(tx, user.tenant + user.id + key);
  const row = await one<Task>(
    tx,
    sql`select * from task where tenant_id=${user.tenant} and user_id=${user.id} and idempotency_key=${key}`,
  );
  if (row && row.input_hash !== hash(input)) throw new Failure('IDEMPOTENCY_CONFLICT');
  return row;
}
export async function dispatch(tx: Tx, t: Task) {
  await tx.execute(
    sql`insert into outbox(task_id,version) values(${t.id},${t.execution_version}) on conflict(task_id,version) do update set sent_at=null,available_at=now()`,
  );
  await emit(tx, t);
  return t;
}
export async function submit(
  tx: Tx,
  user: Person,
  course: string,
  kind: Kind,
  resource: string,
  version: number,
  input: unknown,
  key = kind + '-' + resource + '-' + version,
  priority = 20,
) {
  const old = await existing(tx, user, key, input);
  if (old) return old;
  const row = await one<Task>(
    tx,
    sql`insert into task(type,queue,user_id,tenant_id,course_id,resource_id,resource_version,input_hash,idempotency_key,priority)
 values(${kind},${routing[kind]},${user.id},${user.tenant},${course},${resource},${version},${hash(input)},${key},${priority}) on conflict(type,resource_id,resource_version) do nothing returning *`,
  );
  if (row) return dispatch(tx, row);
  const saved = await one<Task>(
    tx,
    sql`select * from task where type=${kind} and resource_id=${resource} and resource_version=${version}`,
  );
  requireThat(
    saved && saved.input_hash === hash(input) && saved.user_id === user.id,
    'VERSION_CONFLICT',
    409,
  );
  return saved;
}
export async function lockTask(tx: Tx, id: string) {
  return one<Task>(tx, sql`select * from task where id=${id} for update`);
}
export async function checkVersion(tx: Tx, t: Task) {
  const record =
    t.type === 'thumbnail'
      ? sql`select 1 revision from source_preview s join draft d on s.draft_id=d.id where s.id=${t.resource_id} and d.course_id=${t.course_id} for update of s`
      : t.type === 'outline'
        ? sql`select revision from draft where id=${t.resource_id} and course_id=${t.course_id} for update`
        : t.type === 'teacher' || t.type === 'student'
          ? sql`select revision from conversation where id=${t.resource_id} and user_id=${t.user_id} and course_id=${t.course_id} and (publication_id is null or publication_id=(select publication_id from course where id=${t.course_id})) for update`
          : sql`select p.revision from page p join draft d on p.draft_id=d.id where p.id=${t.resource_id} and d.course_id=${t.course_id} for update of p`;
  const row = await one(tx, record);
  if (row?.revision !== t.resource_version) throw new Failure('STALE_VERSION');
  const valid = await one(
    tx,
    sql`select 1 from account u join course c on c.tenant=u.tenant where u.id=${t.user_id} and u.active and c.id=${t.course_id} and u.tenant=${t.tenant_id} and
 ((${t.type}='student' and u.role='student' and exists(select 1 from member m where m.user_id=u.id and m.course_id=c.id)) or (${t.type}<>'student' and c.owner_id=u.id and u.role='teacher'))`,
  );
  requireThat(valid, 'ACCESS_REVOKED');
}
export async function control(user: Person, id: string, action: 'retry' | 'cancel') {
  return db.transaction(async (tx) => {
    const t = await lockTask(tx, id);
    requireThat(t && t.tenant_id === user.tenant && (t.user_id === user.id || user.role === 'admin'));
    if (action === 'retry') {
      if (t.status !== 'failed' && t.status !== 'cancelled') throw new Failure('NOT_RETRYABLE');
      await checkVersion(tx, t);
      const unknown = await one(
        tx,
        sql`select 1 from model_call where task_id=${id} and state in ('started','unknown')`,
      );
      if (unknown) throw new Failure('VERIFY_PROVIDER_RESULT');
      const row = await one<Task>(
        tx,
        sql`update task set execution_version=execution_version+1,status='pending_dispatch',token=null,attempts=0,error_code=null,started_at=null,finished_at=null,progress=0 where id=${id} returning *`,
      );
      await dispatch(tx, row);
    } else {
      if (!['running', 'pending_dispatch', 'queued', 'retry_wait'].includes(t.status))
        throw new Failure('NOT_CANCELLABLE');
      const row = await one<Task>(
        tx,
        sql`update task set status=case when status='running' then 'cancel_requested' else 'cancelled' end,finished_at=case when status='running' then null else now() end where id=${id} returning *`,
      );
      await emit(tx, row);
      await tx.execute(sql`select pg_notify('pilot_cancel',${id})`);
    }
    await tx.execute(sql`insert into audit(actor,action,resource) values(${user.id},${action},${id})`);
    return view(await lockTask(tx, id));
  });
}

export class Relay {
  readonly queue = producers();
  async prepare() {
    await this.queue['video-render'].setGlobalConcurrency(config.global);
  }
  async send() {
    // Keep the row lock across the short Redis acknowledgement. If we crash after add,
    // the same job id is delivered again and the worker still checks the DB fence.
    return db.transaction(async (tx) => {
      const t = await one<Task>(
        tx,
        sql`select t.* from task t join outbox o on o.task_id=t.id and o.version=t.execution_version where o.sent_at is null and o.available_at<=now() and t.status='pending_dispatch' order by t.priority,o.available_at for update of t,o skip locked limit 1`,
      );
      if (!t) return false;
      try {
        const q = this.queue[t.queue];
        if (t.queue === 'video-render') await this.prepare();
        await q.add(
          t.type,
          { id: t.id, version: t.execution_version },
          { jobId: jobId(t), priority: t.priority },
        );
      } catch {
        await tx.execute(
          sql`update outbox set tries=tries+1,available_at=now()+least(15, power(2,least(tries,4))) * interval '1 second' where task_id=${t.id} and version=${t.execution_version}`,
        );
        return false;
      }
      await tx.execute(
        sql`update outbox set sent_at=now() where task_id=${t.id} and version=${t.execution_version}`,
      );
      await emit(
        tx,
        await one<Task>(
          tx,
          sql`update task set status='queued',checked_at=now() where id=${t.id} returning *`,
        ),
      );
      return true;
    });
  }
  async reconcile() {
    const candidates = await all<Task>(
      db,
      sql`select * from task where (status in ('queued','retry_wait') and checked_at<now()- interval '3 seconds') or (status in ('running','cancel_requested') and lease_until<now()) order by checked_at limit 100`,
    );
    for (const row of candidates) {
      const state = await this.queue[row.queue].getJobState(jobId(row));
      await db.transaction(async (tx) => {
        const t = await lockTask(tx, row.id);
        if (
          t.execution_version !== row.execution_version ||
          t.status !== row.status ||
          t.token !== row.token
        )
          return;
        if (t.lease_until && new Date(t.lease_until) > new Date()) return;
        if (
          t.status === 'cancel_requested' ||
          ((state === 'failed' || t.status === 'running') && t.attempts >= config.attempts)
        ) {
          await emit(
            tx,
            await one<Task>(
              tx,
              sql`update task set status=${t.status === 'cancel_requested' ? 'cancelled' : 'failed'},finished_at=now(),token=null,lease_until=null,error_code='WORKER_STOPPED' where id=${t.id} returning *`,
            ),
          );
          return;
        }
        if (['unknown', 'failed', 'completed'].includes(state) || t.status === 'running') {
          const next = await one<Task>(
            tx,
            sql`update task set execution_version=execution_version+1,status='pending_dispatch',token=null,lease_until=null,checked_at=now() where id=${t.id} returning *`,
          );
          await dispatch(tx, next);
        } else await tx.execute(sql`update task set checked_at=now() where id=${t.id}`);
      });
    }
  }
  async close() {
    await Promise.all(Object.values(this.queue).map((q) => q.close()));
  }
}
