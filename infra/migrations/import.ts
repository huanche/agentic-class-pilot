import { db, pool, sql } from '../../packages/database/index';
import { importLegacy } from './legacy';
const validate = new Error('rollback dry run');
try {
  await db.transaction(async (tx) => {
    await tx.execute(sql`set transaction isolation level repeatable read`);
    console.table(await importLegacy(tx));
    if (!process.argv.includes('--apply-local')) throw validate;
  });
} catch (e) {
  if (e !== validate) throw e;
  console.log('Dry run rolled back');
} finally {
  await pool.end();
}
