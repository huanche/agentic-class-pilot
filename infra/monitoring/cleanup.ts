// Conservative sweep of abandoned, never-indexed local assets.
// Stop writers first. Index presence alone protects every historical publication.
import { join } from 'node:path';
import { lstat, readdir, unlink } from 'node:fs/promises';
import { config, profile } from '../../packages/config/index';
import { db, one, sql, pool } from '../../packages/database/index';
const apply = process.argv.includes('--offline-apply');
try {
  if (process.env.S3_BUCKET || profile === 'production') throw Error('Local volumes only');
  if (
    apply &&
    (await one(db, sql`select 1 from worker_health where seen>now()-interval '60 seconds' limit 1`))
  )
    throw Error('Workers still active');
  let count = 0,
    bytes = 0;
  for (const course of await readdir(config.root, { withFileTypes: true })) {
    if (!course.isDirectory() || !/^[0-9a-f-]{36}$/.test(course.name)) continue;
    for (const kind of await readdir(join(config.root, course.name), { withFileTypes: true })) {
      if (
        !kind.isDirectory() ||
        !['material', 'native', 'audio', 'fragment', 'video', 'thumbnail'].includes(kind.name)
      )
        continue;
      const dir = join(config.root, course.name, kind.name);
      for (const name of await readdir(dir)) {
        if (!/^([a-f0-9]{64}|[a-f0-9-]{36}\.part)$/.test(name)) continue;
        const file = join(dir, name),
          stat = await lstat(file);
        if (!stat.isFile() || Date.now() - stat.mtimeMs < 7 * 86400000) continue;
        if (
          await one(
            db,
            sql`select 1 from asset where course_id=${course.name} and kind=${kind.name} and sha=${name}`,
          )
        )
          continue;
        count++;
        bytes += stat.size;
        if (apply) await unlink(file);
      }
    }
  }
  console.log({ apply, count, bytes });
} finally {
  await pool.end();
}
