import { type Person, request, requireThat, type Draft, id } from '../contracts/index';
import { draftAccess, member } from '../auth/index';
import { one, sql, type Tx, json } from '../database/index';
import { existing, submit, view, owner } from '../queue/index';
import { queueVideos } from './index';
import type { Task } from '../database/schema';
import { z } from 'zod';

export async function createDraft(tx: Tx, u: Person, b: Draft, k: string) {
  await member(tx, u, b.courseId, true);
  const old = await existing(tx, u, k, b);
  if (old) return view(old);
  requireThat(
    await one(tx, sql`select id from material where id=${b.materialId} and course_id=${b.courseId}`),
    'NO_MATERIAL',
    404,
  );
  const draft = await one(
    tx,
    sql`insert into draft(course_id,material_id,title,mode,overview,model)values(${b.courseId},${b.materialId},${b.title},${b.mode},${b.overview},${b.model}) returning id`,
  );
  return view(await submit(tx, u, b.courseId, 'outline', draft.id, 1, b, k, 3));
}
export const grant = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('outline'), input: request }).strict(),
  z.object({ kind: z.literal('render'), draftId: id, revision: z.number().int().positive() }).strict(),
]);
export async function checkGrant(tx: Tx, u: Person, courseId: string, op: z.infer<typeof grant>) {
  requireThat(u.role === 'teacher');
  await member(tx, u, courseId, true);
  if (op.kind === 'outline') {
    requireThat(
      op.input.courseId === courseId &&
        (await one(
          tx,
          sql`select 1 from material where id=${op.input.materialId} and course_id=${courseId}`,
        )),
    );
  } else {
    const d = await draftAccess(tx, u, op.draftId, true);
    requireThat(
      d.course_id === courseId && d.approved && d.revision === op.revision,
      'STALE_VERSION',
      409,
    );
  }
}
// Only the authenticated teacher can choose an operation and its arguments.
// The model gets a parameterless tool. Effects commit with the assistant turn.
export async function consumeGrant(tx: Tx, t: Task) {
  const entry = await one(tx, sql`select * from teacher_grant where task_id=${t.id} for update`);
  requireThat(t.type === 'teacher' && entry && !entry.consumed_at);
  const op = grant.parse(entry.operation),
    u = owner(t);
  await checkGrant(tx, u, t.course_id, op);
  let result;
  if (op.kind === 'outline') {
    const job = await createDraft(tx, u, op.input, 'teacher-grant-' + t.id);
    result = { draftId: job.resourceId, taskId: job.id };
  } else {
    await tx.execute(sql`update draft set render=true where id=${op.draftId}`);
    await queueVideos(tx, op.draftId, u);
    result = { draftId: op.draftId };
  }
  await tx.execute(
    sql`update teacher_grant set consumed_at=now(),result=${json(result)} where task_id=${t.id}`,
  );
  await tx.execute(
    sql`insert into audit(actor,action,resource) values(${u.id},${'grant-' + op.kind},${result.draftId})`,
  );
  return result;
}
