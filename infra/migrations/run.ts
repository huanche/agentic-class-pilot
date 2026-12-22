import { readFile, readdir } from 'node:fs/promises';
import { db, sql, hash, pool, one, mutex } from '../../packages/database/index';
try {
  await db.transaction(async (tx) => {
    await mutex(tx, 'pilot-schema');
    await tx.execute(
      sql.raw(
        'CREATE SCHEMA IF NOT EXISTS pilot; CREATE TABLE IF NOT EXISTS pilot.migrations(name text primary key, digest text not null, applied timestamptz default now())',
      ),
    );
    for (const name of (await readdir('infra/migrations'))
      .filter((n) => /^\d+.*\.sql$/.test(n))
      .sort()) {
      const source = (await readFile('infra/migrations/' + name, 'utf8')).replaceAll('\r\n', '\n');
      const digest = hash(source);
      const row = await one(tx, sql`select * from pilot.migrations where name=${name}`);
      if (row) {
        if (row.digest !== digest) throw Error('Migration drift ' + name);
        continue;
      }
      await tx.execute(sql.raw(source));
      await tx.execute(sql`insert into pilot.migrations(name,digest)values(${name},${digest})`);
      console.log('Applied', name);
    }
  });
  console.log('Schema verified');
} finally {
  await pool.end();
}
