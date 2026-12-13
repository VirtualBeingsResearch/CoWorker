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

test('hub navigation, command palette, and scoped maintenance work with fixture APIs', {
  skip: !chromium || !existsSync(chromium.executablePath()), timeout: 30_000,
}, async () => {
  const { output } = await build({
    root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'silent', envFile: false,
    define: { 'import.meta.env.VITE_API_BASE_URL': '""' }, build: { write: false },
  });
  const assets = new Map(output.map(item => [item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const contentTypes = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1200, height: 830 } });
    page.setDefaultTimeout(4500);
    await page.addInitScript(() => localStorage.setItem('coworker-admin-token', 'fixture-token'));
    const fixture = {
      '/api/admin/session/verify': { name: 'CoWorker', confirmation_name: 'CoWorker' },
      '/api/admin/identity': { name: '' },
      '/api/admin/bootstrap': { required: false },
      '/api/admin/overview': { status: { is_running: true, is_sleeping: true }, counts: {}, memory: {}, platform: { web_ui_available: true, url: 'https://space.test/' } },
      '/api/admin/sprites': { sprites: [] },
      '/api/admin/tasks': { tasks: [] },
      '/api/admin/interactions': { events: [
        { seq: 8, ts: '2026-12-13T02:00:00.000Z', type: 'message_in', preview: 'new entry' },
        { seq: 7, ts: '2026-12-13T01:00:00.000Z', type: 'message_in', preview: 'old entry' },
      ] },
      '/api/admin/config': { config: { i18n: {}, llm: { max_tokens: 1024 } }, secret_status: {}, effective_providers: [] },
      '/api/chat/sprites': { sprites: [{ id: 'spr_test', name: 'Atlas', status: 'active' }] },
    };
    const requests = [];
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error));
    await page.route('http://hub.test/**', route => {
      const url = new URL(route.request().url());
      requests.push(url.pathname + url.search);
      const path = url.pathname === '/' || url.pathname === '/admin' ? 'index.html' : url.pathname.slice(1);
      if (assets.has(path)) return route.fulfill({ body: assets.get(path), contentType: contentTypes[path.split('.').at(-1)] });
      return route.fulfill({ json: fixture[url.pathname] ?? {} });
    });

    await page.goto('http://hub.test/admin?section=runtime');
    const sidebar = page.locator('.admin-sidebar');
    await sidebar.getByText('搭档中枢', { exact: true }).waitFor();
    assert.equal(await page.title(), '搭档中枢');
    await page.getByRole('link', { name: '协作空间 ↗' }).waitFor();
    assert.equal(await sidebar.getByText('待命', { exact: true }).count(), 1);
    assert.equal(await page.getByRole('button', { name: '系统维护' }).count(), 0);

    const opener = page.getByRole('button', { name: '命令面板' });
    await opener.click();
    const palette = page.getByRole('dialog', { name: '命令面板' });
    const commandSearch = palette.getByRole('searchbox');
    await commandSearch.waitFor();
    assert.equal(await commandSearch.evaluate(node => node === document.activeElement), true);
    await page.keyboard.press('Escape');
    await palette.waitFor({ state: 'hidden' });
    assert.equal(await opener.evaluate(node => node === document.activeElement), true);

    await page.keyboard.press('Control+k');
    await commandSearch.fill('系统维护');
    await commandSearch.dispatchEvent('compositionstart');
    await commandSearch.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await palette.isVisible(), true);
    await commandSearch.dispatchEvent('compositionend');
    await commandSearch.dispatchEvent('keyup', { key: 'Enter' });
    await commandSearch.fill('运行语言');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForURL('**/admin?section=settings&group=i18n');
    await sidebar.getByRole('link', { name: '服务商与定价' }).click();
    await page.waitForURL('**/admin?section=settings&group=llm#model-pricing');
    await page.goBack();
    await page.waitForURL('**/admin?section=settings&group=i18n');
    await page.goForward();
    await page.waitForURL('**/admin?section=settings&group=llm#model-pricing');
    const budget = page.locator('input[type="number"]').first();
    await budget.fill('2048');
    await page.getByText('有未保存修改', { exact: true }).waitFor();
    const onConfirm = async dialog => {
      assert.equal(dialog.type(), 'confirm');
      await dialog.dismiss();
    };
    page.once('dialog', onConfirm);
    await page.evaluate(() => history.back());
    await page.waitForURL('**/admin?section=settings&group=llm#model-pricing');
    assert.equal(await budget.inputValue(), '2048');
    await page.getByRole('button', { name: '放弃本组修改' }).click();

    await page.setViewportSize({ width: 390, height: 812 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.dataset.cwColor === 'dark');
    const settingsSearch = sidebar.getByRole('searchbox');
    await settingsSearch.fill('Telegram');
    assert.equal(await sidebar.getByRole('link', { name: 'Telegram', exact: true }).isVisible(), true);
    assert.equal(await sidebar.getByRole('link', { name: '系统维护', exact: true }).isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.getByRole('combobox', { name: '切换界面语言' }).click();
    await page.getByRole('option', { name: /English/ }).click();
    fixture['/api/admin/identity'].name = 'CoWorker';
    fixture['/api/admin/overview'].platform.web_ui_available = false;
    await page.goto('http://hub.test/admin?section=runtime&runtime_tab=maintenance&subject=spr_missing');
    await page.getByRole('alert').filter({ hasText: 'System maintenance applies only to the host' }).waitFor();
    await page.waitForFunction(() => document.title === 'CoWorker · CoWorker Hub');
    assert.equal(await page.getByRole('link', { name: 'Collaboration Space ↗' }).count(), 0);

    requests.length = 0;
    await page.goto('http://hub.test/admin?section=runtime&subject=spr_missing');
    await page.getByRole('alert').filter({ hasText: 'This sprite is unavailable' }).waitFor();
    assert.ok(!requests.includes('/api/admin/tasks'));

    fixture['/api/admin/sprites'].sprites = [{ manifest: { id: 'spr_test', name: 'Atlas', status: 'archived' }, runtime: {} }];
    await page.goto('http://hub.test/admin?section=runtime&subject=spr_test');
    await page.getByText(/task board is read.only/i).waitFor();
    assert.equal(await page.locator('.task-compose').count(), 0);
    await page.goto('http://hub.test/admin?section=runtime&runtime_tab=logs');
    const range = page.getByRole('button', { name: 'Range', exact: true });
    const rows = page.locator('.interaction-row-copy code');
    await rows.first().waitFor();
    assert.deepEqual(await rows.allTextContents(), ['old entry', 'new entry']);
    assert.equal(await range.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.interaction-context-toggle').count(), 0);
    await range.click();
    assert.equal(await range.getAttribute('aria-expanded'), 'true');

    await page.goto('http://hub.test/');
    const target = page.getByRole('combobox', { name: 'Conversation' });
    await target.click();
    await page.getByRole('option', { name: 'Atlas' }).click();
    assert.equal(await target.inputValue(), 'Atlas');
    await page.getByRole('button', { name: /Atlas/ }).click();
    await page.locator('#coworker-chat').waitFor();
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
  }
});
