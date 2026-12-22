import { sql, one, all, mutex, type Tx } from '../../packages/database/index';
import { defaultTenant } from '../../packages/auth/index';
import { requireThat } from '../../packages/contracts/index';
import { profile, config } from '../../packages/config/index';
const exists = async (tx: Tx, name: string) =>
  (await one(tx, sql`select to_regclass(${name}) is not null ok`)).ok;
export async function importLegacy(tx: Tx) {
  await mutex(tx, 'pilot-legacy');
  requireThat(
    profile !== 'production' &&
      ['127.0.0.1', 'localhost', 'postgres'].includes(new URL(config.url).hostname),
    'LOCAL_ONLY',
  );
  for (const t of ['public."user"', 'public.course', 'public.enrollment'])
    requireThat(await exists(tx, t), 'SOURCE_TABLES_REQUIRED');
  // Fail closed on collisions instead of reassigning data from another tenant or owner.
  const collision = await one(
    tx,
    sql`select 1 from public."user" u join pilot.account a on lower(u.email)=a.email or u.id=a.id where a.tenant<>${defaultTenant} or a.email<>lower(u.email) or a.id<>u.id or not exists(select 1 from pilot.legacy_ref where source='public.user' and local_id=u.id) limit 1`,
  );
  requireThat(!collision, 'LEGACY_ACCOUNT_CONFLICT');
  await tx.execute(sql`insert into pilot.account(id,tenant,email,role,active,passwd)
 select u.id,${defaultTenant},lower(u.email),case when is_superuser then 'admin' when role='teacher' then 'teacher' else 'student' end,
 is_active and (is_superuser or role in ('teacher','student')),hashed_password from public."user" u on conflict(id) do nothing`);
  await tx.execute(sql`insert into pilot.legacy_ref(source,source_key,local_id,owner_id)
 select 'public.user',id::text,id,id from public."user" on conflict do nothing`);
  requireThat(
    !(await one(
      tx,
      sql`select 1 from public.course c join pilot.course p on c.id=p.id where c.owner_id<>p.owner_id or p.tenant<>${defaultTenant} or not exists(select 1 from pilot.legacy_ref where source='public.course' and local_id=c.id)`,
    )),
    'LEGACY_COURSE_CONFLICT',
  );
  await tx.execute(sql`insert into pilot.course(id,tenant,owner_id,title,code)
 select id,${defaultTenant},owner_id,title,coalesce(nullif(enroll_code,''),upper(left(replace(gen_random_uuid()::text,'-',''),8))) from public.course on conflict(id) do nothing`);
  await tx.execute(sql`insert into pilot.legacy_ref(source,source_key,local_id,course_id,owner_id)
 select 'public.course',id::text,id,id,owner_id from public.course on conflict do nothing`);
  await tx.execute(
    sql`insert into pilot.member(course_id,user_id) select course_id,student_id from public.enrollment on conflict do nothing`,
  );
  if (await exists(tx, 'teacher.mentra_course_material_files')) {
    // Preserve immutable original bytes in their original table. Do not read rows
    // with an unknown course or silently repoint an existing reference.
    const bad = await one(
      tx,
      sql`select 1 from teacher.mentra_course_material_files f
      left join pilot.legacy_ref r on r.source='teacher.mentra_course_material_files' and r.source_key=f.storage_key
      where encode(sha256(f.bytes),'hex')<>f.sha256 or octet_length(f.bytes)<>f.size_bytes
      or (r.local_id is not null and (r.data_hash<>f.sha256 or r.course_id::text<>f.course_id))
      or not exists(select 1 from pilot.legacy_ref c where c.source='public.course' and c.source_key=f.course_id) limit 1`,
    );
    requireThat(!bad, 'LEGACY_FILE_CONFLICT');
    await tx.execute(sql`insert into pilot.asset(course_id,sha,kind,size,mime)
      select distinct course_id::uuid,sha256,'legacy_material',size_bytes,'application/octet-stream'
      from teacher.mentra_course_material_files on conflict do nothing`);
    await tx.execute(sql`insert into pilot.legacy_ref(source,source_key,local_id,owner_id,course_id,data_hash)
      select 'teacher.mentra_course_material_files',f.storage_key,gen_random_uuid(),c.owner_id,c.id,f.sha256
      from teacher.mentra_course_material_files f join pilot.course c on f.course_id=c.id::text
      on conflict do nothing`);
    await tx.execute(sql`insert into pilot.material(id,course_id,name,asset_id)
      select r.local_id,r.course_id,f.file_name,a.id from pilot.legacy_ref r
      join teacher.mentra_course_material_files f on f.storage_key=r.source_key
      join pilot.asset a on a.course_id=r.course_id and a.sha=r.data_hash and a.kind='legacy_material'
      where r.source='teacher.mentra_course_material_files' on conflict(id) do nothing`);
  }
  if (await exists(tx, 'teacher.mentra_classrooms'))
    await tx.execute(sql`insert into pilot.legacy_ref(source,source_key,course_id,owner_id)
 select 'teacher.mentra_classrooms',a.id,c.id,c.owner_id from teacher.mentra_classrooms a join pilot.course c on a.course_id=c.id::text on conflict do nothing`);
  if (await exists(tx, 'student.student_sessions'))
    await tx.execute(sql`insert into pilot.legacy_ref(source,source_key,course_id,owner_id)
 select 'student.student_sessions',s.session_key,m.course_id,m.user_id from student.student_sessions s join pilot.member m on s.course_id=m.course_id::text and s.user_id=m.user_id::text on conflict do nothing`);
  const counts = await all(
    tx,
    sql`select source,count(*)::int linked from pilot.legacy_ref group by source order by source`,
  );
  const missing = await one(
    tx,
    sql`select count(*)::int n from public.enrollment e left join pilot.member m on m.user_id=e.student_id and e.course_id=m.course_id where m.user_id is null`,
  );
  requireThat(missing.n === 0, 'MISSING_ENROLLMENT');
  return counts;
}
