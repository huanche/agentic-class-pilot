import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, pool, sql, one, randomUUID } from '../../packages/database/index';
import { read } from '../../packages/storage/index';
import { importLegacy } from '../../infra/migrations/legacy';
import { profile, config } from '../../packages/config/index';
test('isolated legacy fixture migrates twice without overwriting source rows', async () => {
  assert.ok(
    profile !== 'production' && ['127.0.0.1', 'postgres'].includes(new URL(config.url).hostname),
  );
  const rollback = Error('fixture rollback');
  try {
    await db.transaction(async (tx) => {
      assert.equal(
        (await one(tx, sql`select to_regclass('public."user"') present`)).present,
        null,
        'Never run legacy fixtures in existing platform database',
      );
      await tx.execute(
        sql.raw(
          `create table public."user"(id uuid,email text,role text,hashed_password text,is_active boolean,is_superuser boolean);create table public.course(id uuid, title text,owner_id uuid,enroll_code text);create table public.enrollment(course_id uuid,student_id uuid); create schema teacher;create schema student; create table teacher.mentra_course_material_files(storage_key text primary key,course_id text,file_name text,sha256 text,size_bytes bigint,bytes bytea);create table teacher.mentra_classrooms(id text,course_id text);create table student.student_sessions(session_key text,course_id text,user_id text);`,
        ),
      );
      const u = randomUUID(),
        s = randomUUID(),
        c = randomUUID();
      await tx.execute(
        sql`insert into public."user" values(${u},'t@pilot.invalid','teacher','fixture',true,false),(${s},'s@pilot.invalid','student','fixture',true,false)`,
      );
      await tx.execute(sql`insert into public.course values(${c},'legacy',${u},'LEGACY01')`);
      await tx.execute(sql`insert into public.enrollment values(${c},${s})`);
      await tx.execute(sql`insert into teacher.mentra_classrooms values('legacy-classroom',${c})`);
      await tx.execute(sql`insert into student.student_sessions values('legacy-session',${c},${s})`);
      await tx.execute(
        sql`insert into teacher.mentra_course_material_files values('file1',${c},'introduction.txt',encode(sha256('lesson'::bytea),'hex'),6,'lesson'::bytea)`,
      );
      const first = await importLegacy(tx);
      const second = await importLegacy(tx);
      assert.deepEqual(first, second);
      assert.equal(first.length, 5);
      const file = await one(tx, sql`select asset_id from material where course_id=${c}`);
      assert.equal((await read(file.asset_id, c, tx)).data.toString(), 'lesson');
      await tx.execute(sql`update teacher.mentra_course_material_files set bytes='changed'::bytea`);
      await assert.rejects(importLegacy(tx), { code: 'LEGACY_FILE_CONFLICT' });
      assert.equal((await one(tx, sql`select count(*)::int n from public."user"`)).n, 2);
      assert.equal(
        (
          await one(
            tx,
            sql`select count(*)::int n from pilot.member where course_id=${c} and user_id=${s}`,
          )
        ).n,
        1,
      );
      throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
  } finally {
    await pool.end();
  }
});
