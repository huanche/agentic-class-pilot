import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { parse } from '../../packages/courseware/index';
test(
  '一维数组第五页保留七个原稿点击和两个下一次点击退出',
  { skip: !process.env.ARRAY_SAMPLE },
  async () => {
    const data = await readFile(process.env.ARRAY_SAMPLE!);
    const parsed = await parse('数组.pptx', data);
    const page = parsed.pages[4];
    assert.equal(page.page, 5);
    assert.equal(page.clicks.length, 7);
    assert.match(page.clicks[2].description, /错误/);
    assert.match(page.clicks[3].description, /移出.*错误/);
    assert.match(page.clicks[5].description, /short/);
    assert.match(page.clicks[6].description, /移出.*short/);
    assert.ok(page.clicks.every((c) => c.durationMs > 0));
    console.log('array source pages', parsed.pages.length);
  },
);
