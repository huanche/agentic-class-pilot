import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { db, sql, one, pool, mutex, hash } from '../../packages/database/index';
import { requireThat, id } from '../../packages/contracts/index';
import { defaultTenant } from '../../packages/auth/index';
import { ensureAccount, platform } from '../../packages/auth/platform';
import { store, index, read } from '../../packages/storage/index';
import { config } from '../../packages/config/index';

const apply = process.argv[2] === '--apply';
const counts = { users: 0, archived: 0, courses: 0, enrollments: 0, files: 0, bytes: 0 };
const dry = Symbol();
let done = false;
try {
  requireThat(
    platform &&
      new URL(config.url).hostname === 'postgres' &&
      ['--apply', '--check'].includes(process.argv[2]),
  );
  await db.transaction(async (tx) => {
    await mutex(tx, 'pilot-platform-import');
    await tx.execute(sql`set local idle_in_transaction_session_timeout='180s'`);
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      requireThat(!done);
      const v = JSON.parse(line);
      if (v.kind === 'user') {
        requireThat(['teacher', 'student', 'admin'].includes(v.role));
        await ensureAccount(tx, { id: id.parse(v.id), role: v.role, tenant: defaultTenant });
        counts.users++;
      } else if (v.kind === 'course') {
        id.parse(v.id);
        id.parse(v.owner);
        if (v.archived) {
          await tx.execute(
            sql`insert into legacy_ref(source,source_key,owner_id) values('archived.course',${v.id},${v.owner}) on conflict do nothing`,
          );
          counts.archived++;
          continue;
        }
        const linked = await one(
          tx,
          sql`insert into course(id,tenant,owner_id,title,code,created_at,from_platform)
           values(${v.id},${defaultTenant},${v.owner},${v.title},${randomBytes(4).toString('hex').toUpperCase()},coalesce(${v.created}::timestamptz,now()),true)
           on conflict(id) do nothing returning id`,
        );
        requireThat(
          linked ||
            (await one(
              tx,
              sql`select 1 from course where id=${v.id} and tenant=${defaultTenant} and owner_id=${v.owner} and from_platform`,
            )),
        );
        counts.courses++;
      } else if (v.kind === 'member') {
        await tx.execute(
          sql`insert into member(course_id,user_id,from_platform) values(${id.parse(v.course)},${id.parse(v.user)},true) on conflict do nothing`,
        );
        counts.enrollments++;
      } else if (v.kind === 'file') {
        id.parse(v.course);
        id.parse(v.owner);
        const bytes = Buffer.from(v.data, 'base64');
        requireThat(
          bytes.length === v.size &&
            hash(bytes) === v.sha &&
            bytes.length > 0 &&
            bytes.length <= 67108864,
          'SOURCE_MISMATCH',
        );
        requireThat(
          await one(
            tx,
            sql`select 1 from course where id=${v.course} and tenant=${defaultTenant} and owner_id=${v.owner} and from_platform`,
          ),
        );
        const ref = await one(
          tx,
          sql`select * from legacy_ref where source='teacher.mentra_course_material_files' and source_key=${v.key}`,
        );
        if (ref) {
          requireThat(ref.course_id === v.course && ref.owner_id === v.owner && ref.data_hash === v.sha);
          const m = await one(
            tx,
            sql`select asset_id from material where id=${ref.local_id} and course_id=${v.course}`,
          );
          requireThat(m && hash((await read(m.asset_id, v.course, tx)).data) === v.sha);
        } else if (apply) {
          const asset = await index(
            tx,
            await store(v.course, 'material', 'application/octet-stream', bytes),
          );
          requireThat(hash((await read(asset, v.course, tx)).data) === v.sha);
          const m = await one(
            tx,
            sql`insert into material(course_id,name,asset_id,created_at)
            values(${v.course},${v.name},${asset},to_timestamp(${v.created}::double precision/1000)) returning id`,
          );
          await tx.execute(sql`insert into legacy_ref(source,source_key,local_id,course_id,owner_id,data_hash)
            values('teacher.mentra_course_material_files',${v.key},${m.id},${v.course},${v.owner},${v.sha})`);
        }
        counts.files++;
        counts.bytes += bytes.length;
      } else {
        requireThat(v.kind === 'end');
        done = true;
      }
    }
    requireThat(done && counts.users && counts.courses, 'INCOMPLETE_SOURCE');
    if (!apply) throw dry;
  });
  console.log('Import committed', counts);
} catch (err: any) {
  if (err === dry) console.log('Dry run rolled back', counts);
  else {
    console.error(
      'Import aborted',
      counts,
      String(err?.cause?.code || err?.code || 'invalid record').slice(0, 40),
    );
    process.exitCode = 1;
  }
} finally {
  await pool.end();
}
