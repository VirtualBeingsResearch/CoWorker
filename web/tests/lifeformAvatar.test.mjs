import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const coreRequire = createRequire(new URL('../../packages/core/package.json', import.meta.url));
let chromium;
try {
  ({ chromium } = coreRequire('playwright'));
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
const hasBrowser = chromium && existsSync(chromium.executablePath());

const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };

test('snow sprite follows live activity, localizes its label and respects reduced motion', { skip: !hasBrowser, timeout: 30_000 }, async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { output } = await build({
    root,
    logLevel: 'silent',
    envFile: false,
    define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
    build: { write: false },
  });
  const assets = new Map(output.map(item => [item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1200, height: 830 }, reducedMotion: 'no-preference', colorScheme: 'light' });
    page.setDefaultTimeout(5000);
    await page.addInitScript(() => {
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = (url, options) => {
        if (new URL(url, window.location.href).pathname !== '/logs/stream') return fetchOriginal(url, options);
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            window.emitLog = event => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          },
        }), { headers: { 'Content-Type': 'text/event-stream' } }));
      };
    });
    await page.route('http://status.test/**', route => {
      const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      const content = assets.get(path);
      if (content !== undefined) return route.fulfill({ body: content, contentType: types[path.split('.').at(-1)] });
      if (path === 'status') return route.fulfill({ json: { identity: { name: 'Atlas', birth: '2026-10-14' } } });
      if (path === 'profile') return route.fulfill({ json: { current_location: '演示工作区', readme: '我是 Atlas。我会记下每次探索的线索，在下一次醒来时从那里接着走。' } });
      return route.fulfill({ json: {} });
    });
    await page.goto('http://status.test/');
    const avatar = page.getByRole('img', { name: /^雪精灵表情：/ });
    await avatar.waitFor();
    assert.equal(await avatar.getAttribute('data-activity'), 'idle');
    assert.equal(await avatar.getAttribute('aria-label'), '雪精灵表情：待命中');
    const eyes = page.locator('.lifeform-eyes');
    const spriteBody = page.locator('.lifeform-body');
    const wing = page.locator('.lifeform-wing-left');
    const animationName = el => getComputedStyle(el).animationName;
    assert.equal(await eyes.evaluate(animationName), 'lifeform-blink');
    assert.equal(await spriteBody.evaluate(animationName), 'lifeform-breathe');
    assert.equal(await wing.evaluate(animationName), 'lifeform-flap-left');
    assert.equal(await page.locator('.lifeform-mouth').evaluate(el => getComputedStyle(el).display), 'none');

    const box = await avatar.boundingBox();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.5);
    await page.waitForFunction(() => document.querySelector('.lifeform-stage').style.getPropertyValue('--lifeform-look-x') !== '');
    assert.notEqual(await page.locator('.lifeform-gaze').evaluate(el => getComputedStyle(el).transform), 'none');
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => document.querySelector('.lifeform-stage').style.getPropertyValue('--lifeform-look-x') === '');

    await page.waitForFunction(() => typeof window.emitLog === 'function');
    const emit = event => page.evaluate(payload => window.emitLog(payload), event);
    async function expectActivity(activity, name) {
      await page.getByRole('img', { name, exact: true }).waitFor();
      assert.equal(await page.locator('.lifeform-stage').getAttribute('data-activity'), activity);
    }
    await emit({ type: 'thinking_start', seq: 1 });
    await expectActivity('thinking', '雪精灵表情：思考中');
    await page.locator('.lifeform-think').waitFor();
    assert.equal(await page.locator('.lifeform-mouth').evaluate(el => getComputedStyle(el).display), 'block');
    await emit({ type: 'llm_response', seq: 2 });
    await emit({ type: 'tool_call', id: 'look', name: 'read_file', seq: 3 });
    await expectActivity('exploring', '雪精灵表情：探索中');
    await page.locator('.lifeform-sparkles').waitFor();
    await emit({ type: 'tool_result', id: 'look', seq: 4 });
    await emit({ type: 'tool_call', id: 'say', name: 'communicate', seq: 5 });
    await expectActivity('communicating', '雪精灵表情：沟通中');
    await page.locator('.lifeform-bubble').waitFor();
    assert.equal(await page.locator('.lifeform-mouth').evaluate(animationName), 'lifeform-speak');
    await emit({ type: 'tool_result', id: 'say', seq: 6 });
    await emit({ type: 'tool_call', id: 'rest', name: 'sleep', seq: 7 });
    await expectActivity('sleeping', '雪精灵表情：休息中');
    await page.locator('.lifeform-dream').waitFor();
    assert.equal(await page.locator('.lifeform-lids').evaluate(el => getComputedStyle(el).display), 'block');
    assert.equal(await eyes.evaluate(animationName), 'none');

    await page.getByRole('button', { name: /切换界面语言为 English/ }).click();
    await expectActivity('sleeping', 'Snow sprite expression: Resting');
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    await page.setViewportSize({ width: 375, height: 812 });
    await page.locator('.lifeform-dream').waitFor({ state: 'detached' });
    assert.equal(await spriteBody.evaluate(animationName), 'none');
    assert.equal(await wing.evaluate(animationName), 'none');
    await emit({ type: 'tool_result', id: 'rest', seq: 8 });
    await expectActivity('idle', 'Snow sprite expression: Standing by');
    assert.equal(await eyes.evaluate(animationName), 'none');
    assert.equal(await page.locator('.lifeform-gaze').evaluate(el => getComputedStyle(el).transform), 'none');
    const portrait = await page.locator('.lifeform-scene').boundingBox();
    const stage = await page.locator('.lifeform-stage').boundingBox();
    assert.ok(portrait.x > stage.x && portrait.y > stage.y);
    assert.ok(portrait.x + portrait.width < stage.x + stage.width);
    assert.ok(portrait.y + portrait.height < stage.y + stage.height);
  } finally {
    await browser.close();
  }
});
