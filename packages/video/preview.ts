import { chromium } from 'playwright-core';
import { db, sql, one } from '../database/index';
import { Failure, requireThat } from '../contracts/index';
import type { Task } from '../database/schema';
import { index, store } from '../storage/index';
import { nativeFrame } from './index';
import type { Commit } from '../courseware/index';

export async function thumbnail(t: Task, signal: AbortSignal): Promise<Commit> {
  const ref = await one(db, sql`select * from source_preview where id=${t.resource_id}`);
  requireThat(ref, 'PREVIEW_NOT_FOUND', 404);
  if (!process.env.ONLYOFFICE_ORIGIN) throw new Failure('ONLYOFFICE_NOT_CONFIGURED');
  signal.throwIfAborted();
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true,
    args: ['--mute-audio', '--disable-dev-shm-usage'],
  });
  const close = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener('abort', close);
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({ viewport: { width: 1024, height: 576 } });
    await nativeFrame(page, ref.draft_id, ref.id);
    const data = await page.screenshot({ type: 'jpeg', quality: 86 });
    const asset = await store(t.course_id, 'thumbnail', 'image/jpeg', data);
    return async (tx) => {
      const id = await index(tx, asset);
      await tx.execute(sql`update source_preview set asset_id=${id} where id=${ref.id}`);
      return { id };
    };
  } finally {
    signal.removeEventListener('abort', close);
    await browser.close();
  }
}
