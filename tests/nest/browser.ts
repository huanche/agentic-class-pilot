import 'dotenv/config';
import { chromium } from 'playwright-core';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
const base = process.env.WEB_ORIGIN || 'http://127.0.0.1:3410';
assert.ok(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base));
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH,
  args: ['--mute-audio'],
});
const page = await browser.newPage({ viewport: { width: 1366, height: 840 } });
page.setDefaultTimeout(45000);
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('response', (r) => {
  if (r.status() >= 400 && !r.url().endsWith('/me')) console.log(r.status(), new URL(r.url()).pathname);
});
const click = (text: string) => page.getByRole('button', { name: text, exact: true }).first().click();
async function signup(role: string) {
  await click('注册本地账号');
  await page.locator('input[name=email]').fill(randomUUID() + '@example.invalid');
  await page.locator('input[name=password]').fill(randomUUID());
  await page.locator('select[name=role]').selectOption(role);
  await page.getByRole('button', { name: /创建账号/ }).click();
}
try {
  await page.goto(base);
  await page.getByText('登录课堂').waitFor();
  await page.screenshot({ path: '.runtime/login.png', animations: 'disabled' });
  await signup('teacher');
  await page.locator('input[name=title]').fill('C 语言程序设计');
  await click('＋ 创建');
  await page
    .locator('.upload input')
    .setInputFiles({
      name: 'chapter.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('一维数组\n---\n下标从零开始'),
    });
  await page.getByText('chapter.md', { exact: true }).waitFor({ state: 'attached' });
  await page.locator('textarea').first().fill('掌握一维数组');
  await page.getByRole('button', { name: /生成大纲/ }).click();
  await page.getByText('教学大纲').waitFor();
  await click('＋ 随堂题');
  await page.screenshot({ path: '.runtime/outline.png', animations: 'disabled' });
  const code = await page.locator('article small b').first().innerText();
  await page.getByRole('button', { name: /确认并生成/ }).click();
  await page.getByRole('button', { name: /全屏打开/ }).click();
  await page.locator('video:not([hidden])').waitFor({ timeout: 50000 });
  await page.waitForFunction(
    () => document.querySelector<HTMLVideoElement>('video:not([hidden])')!.readyState >= 2,
  );
  await page.screenshot({ path: '.runtime/player.png', animations: 'disabled' });
  await click('← 返回课程');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.script small')).filter((x) => x.textContent === '可播放')
        .length === 2,
  );
  await click('发布课件');
  await page.getByText('已发布到学生端。').waitFor();
  await click('退出登录');
  await signup('student');
  await page.locator('input[name=code]').fill(code);
  await click('加入 →');
  const player = page.locator('video:not([hidden])');
  await player.waitFor();
  await player.evaluate(async (el) => {
    const v = el as HTMLVideoElement;
    v.muted = true;
    await v.play();
  });
  await page.locator('.questions').waitFor();
  await page.locator('.questions button').first().click();
  await page.getByText(/回答正确/).waitFor();
  await click('返回视频');
  await click('下一页 ›');
  await click('字幕开');
  await page.getByText('字幕关').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS browser signup / teacher / SSE / publish / student / quiz / subtitles');
} catch (e) {
  console.error(errors, (await page.locator('body').innerText()).slice(-500));
  await page.screenshot({ path: '.runtime/failed.png' });
  throw e;
} finally {
  await browser.close();
}
