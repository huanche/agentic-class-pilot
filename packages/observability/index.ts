import { db, sql, all, pool } from '../database/index';
import { producers } from '../queue/index';
export const timing = { count: 0, total: 0 };
export async function metrics(tenant: string, connections: number) {
  const queues = producers();
  try {
    const counts = await Promise.all(
      Object.entries(queues).map(async ([name, q]) => ({
        name,
        ...(await q.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed')),
      })),
    );
    const redis = await queues.tts.client;
    const info = await redis.info();
    const memory = Number(info.match(/used_memory:(\d+)/)?.[1]),
      max = Number(info.match(/maxmemory:(\d+)/)?.[1]);
    return {
      counts,
      connections,
      apiMs: timing.total / Math.max(timing.count, 1),
      postgres: { size: pool.totalCount, waiting: pool.waitingCount },
      redis: { memory, max, alert: max > 0 && memory / max > 0.8 },
      workers: await all(
        db,
        sql`select queue,cpu,rss,seen from worker_health where seen>now()-interval '20 seconds'`,
      ),
      tasks: await all(
        db,
        sql`select queue,status,count(*)::int,round(avg(extract(epoch from started_at-created_at)),3) wait,round(avg(extract(epoch from finished_at-started_at)),3) duration from task where tenant_id=${tenant} group by queue,status`,
      ),
      video: await all(
        db,
        sql`select p.draft_id,extract(epoch from min(t.finished_at) filter(where p.n=1)-min(t.created_at)) first,extract(epoch from max(t.finished_at)-min(t.created_at)) total from task t join page p on p.id=t.resource_id where t.type='video' and tenant_id=${tenant} and t.status='succeeded' group by p.draft_id limit 100`,
      ),
      models: await all(
        db,
        sql`select provider,model,state,sum(tokens) tokens,sum(cost) cost from model_call m join task t on t.id=m.task_id where t.tenant_id=${tenant} group by provider,model,state`,
      ),
    };
  } finally {
    await Promise.all(Object.values(queues).map((q) => q.close()));
  }
}
