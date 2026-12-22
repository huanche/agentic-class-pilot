import { all, db, sql } from '../database/index';
import { member } from '../auth/index';
import type { Task } from '../database/schema';
import { owner } from '../queue/index';
export async function teacherHarness(t: Task) {
  const c = await member(db, owner(t), t.course_id, true);
  const materials = await all(
    db,
    sql`select name,left(parsed::text,2000) excerpt from material where course_id=${c.id} order by created_at desc limit 4`,
  );
  const drafts = await all(
    db,
    sql`select title,approved,revision,mode from draft where course_id=${c.id} order by created_at desc limit 12`,
  );
  return {
    system:
      '你是教师备课助理。用课程资料设计教案、教学目标、动画顺序和逐页口播。给出发布前缺项，发布和评分由老师确认。',
    name: 'course_workspace',
    data: { course: c.title, materials, drafts },
    description: '查看本课程的备课资料和草稿审核情况',
  };
}
