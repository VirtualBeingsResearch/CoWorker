import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { INITIAL_CUBE, randomTurn, turnCube } from '../src/status/cube-state.ts';

const coreRequire = createRequire(new URL('../../packages/core/package.json', import.meta.url));
let chromium;
try {
  ({ chromium } = coreRequire('playwright'));
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
const hasBrowser = chromium && existsSync(chromium.executablePath());

test('quarter-turns move one slice and preserve the cube and all six sticker colors', () => {
  for (const axis of [0, 1, 2]) {
    for (const layer of [-1, 0, 1]) {
      const move = { axis, layer, direction: 1 };
      const turned = turnCube(INITIAL_CUBE, move);
      assert.equal(turned.filter((piece, index) => piece !== INITIAL_CUBE[index]).length, 9);
      assert.equal(new Set(turned.map(piece => String(piece.position))).size, 27);
      assert.deepEqual(turnCube(turned, { ...move, direction: -1 }), INITIAL_CUBE);
      assert.deepEqual([move, move, move].reduce(turnCube, turned), INITIAL_CUBE);
      const colors = new Map();
      for (const { position, stickers } of turned) {
        for (const { normal, color } of stickers) {
          assert.equal(normal.reduce((sum, value, i) => sum + value * position[i], 0), 1);
          colors.set(color, (colors.get(color) ?? 0) + 1);
        }
      }
      assert.deepEqual([...colors.values()], Array(6).fill(9));
      const next = randomTurn(move);
      assert.ok(next.axis !== move.axis || next.layer !== move.layer);
    }
  }
});

test('the status page turns one layer at a time and honors reduced motion', { skip: !hasBrowser, timeout: 30_000 }, async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const { output } = await build({
    root,
    logLevel: 'silent',
    envFile: false,
    define: { 'import.meta.env.VITE_API_BASE_URL': '""' },
    build: { write: false },
  });
  const assets = new Map(output.map(item => [item.fileName, item.type === 'chunk' ? item.code : item.source]));
  const contentTypes = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1200, height: 830 }, reducedMotion: 'reduce', colorScheme: 'light' });
    page.setDefaultTimeout(5000);
    await page.route('http://status.test/**', route => {
      const path = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      const content = assets.get(path);
      if (content !== undefined) return route.fulfill({ body: content, contentType: contentTypes[path.split('.').at(-1)] });
      if (path === 'status') return route.fulfill({ json: {
        identity: { name: 'Atlas' },
        usage_stats: {
          today: {
            total_tokens: 631330,
            input_tokens: 629240,
            output_tokens: 2080,
            cached_tokens: 397180,
            cache_rate: 0.631,
            llm_calls: 8,
            tool_calls: 11,
            avg_thinking_seconds: 8.8,
            avg_reasoning_tokens_per_call: 156,
            thinking_calls: 8,
            reasoning_output_share: 0.549,
            by_model: { 'deepseek-v4.1-flash-eco': { total_tokens: 631330, llm_calls: 8, cache_rate: 0.631 } },
            tools: { read_file: 4, communicate: 2, execute_code: 2 },
          },
          last_7_days: {},
          lifetime: {},
        },
      } });
      if (path === 'profile') return route.fulfill({ json: { readme: 'Atlas 的个人档案。' } });
      return route.fulfill({ json: {} });
    });
    await page.clock.install();
    await page.goto('http://status.test/');

    const stage = page.getByRole('img', { name: '三阶魔方' });
    await stage.waitFor();
    const pieces = stage.locator('.status-cube-piece');
    const layer = page.locator('.status-cube-turn');
    const model = stage.locator('.status-cube-model');
    const ascii = stage.locator('.status-cube-ascii');
    await ascii.waitFor();
    const frame = () => ascii.evaluate(canvas => canvas.toDataURL());
    const initialFrame = await frame();
    await page.clock.runFor(500);
    const spinningFrame = await frame();
    assert.notEqual(spinningFrame, initialFrame);
    await page.clock.runFor(1500);
    assert.notEqual(await frame(), spinningFrame);
    assert.equal(await model.count(), 0);
    assert.equal(await ascii.evaluate(canvas => canvas.getAnimations().length), 0);

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await model.waitFor();
    const spin = await model.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.animationName, style.animationDuration, style.animationTimingFunction, style.animationIterationCount];
    });
    assert.deepEqual(spin, ['status-cube-spin', '56s', 'linear', 'infinite']);
    const visibleFaces = await model.evaluate(el => {
      const [spin] = el.getAnimations();
      const originalTime = spin.currentTime;
      const { duration } = spin.effect.getComputedTiming();
      const visible = new Set();
      for (let step = 0; step < 32; step++) {
        spin.currentTime = duration * step / 32;
        const { m13, m23, m33 } = new DOMMatrixReadOnly(getComputedStyle(el).transform);
        // The third row projects each face normal onto the camera's Z axis.
        for (const [index, z] of [m13, m23, m33].entries()) {
          // Count faces shown at a readable angle, not just grazing the edge.
          if (Math.abs(z) > 0.5) visible.add(index * 2 + (z > 0 ? 1 : 0));
        }
      }
      spin.currentTime = originalTime;
      return visible.size;
    });
    assert.equal(visibleFaces, 6);
    const initialOrientation = await model.evaluate(el => getComputedStyle(el).transform);
    assert.equal(await ascii.count(), 0);
    assert.equal(await pieces.count(), 27);
    const stickers = stage.locator('.status-cube-face[data-sticker]');
    assert.equal(await stickers.count(), 54);
    const stickerPaint = () => stickers.evaluateAll(faces => {
      const paints = {};
      for (const face of faces) {
        (paints[face.dataset.sticker] ??= new Set()).add(getComputedStyle(face, '::after').backgroundColor);
      }
      return Object.fromEntries(Object.entries(paints).map(([color, values]) => [color, [...values]]));
    });
    const paints = await stickerPaint();
    assert.equal(Object.keys(paints).length, 6);
    assert.ok(Object.values(paints).every(values => values.length === 1));

    await layer.waitFor();
    const turning = await layer.evaluate(el => [
      el.children.length,
      getComputedStyle(el).animationName,
      getComputedStyle(el).animationDuration,
      getComputedStyle(el.parentElement).transform,
    ]);
    assert.deepEqual(turning.slice(0, 3), [9, 'status-cube-quarter-turn', '0.38s']);
    assert.notEqual(turning[3], initialOrientation);
    await layer.waitFor({ state: 'detached' });
    assert.deepEqual(await stickerPaint(), paints);

    await page.getByRole('button', { name: '切换到运行日志' }).click();
    const backCard = page.locator('.back-card');
    const usage = backCard.locator('.usage-panel');
    await usage.waitFor();
    await page.getByRole('button', { name: '展开统计' }).click();
    const expandedRegion = usage.locator('.usage-expanded-region');
    await expandedRegion.waitFor();
    const desktopColumns = await usage.locator('.usage-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    assert.equal(desktopColumns, 5);
    assert.equal(await usage.locator('.usage-detail-grid > *').count(), 3);
    const timeline = backCard.locator('.ledger-feed');
    await timeline.waitFor();
    await timeline.evaluate(el => {
      el.replaceChildren(...Array.from({ length: 12 }, (_, index) => {
        const row = document.createElement('div');
        row.className = 'le msg_in';
        row.innerHTML = `<span class="le-time">05:28:${String(index + 30).padStart(2, '0')}</span><span class="le-icon">✉</span><span class="le-body"><span class="le-heading"><span class="le-tag">收到消息</span></span><span class="le-text">Status timeline fixture event ${index + 1}</span></span>`;
        return row;
      }));
    });
    await page.locator('.ledger .le').nth(5).waitFor();
    const desktopLayout = await page.evaluate(() => {
      const panel = document.querySelector('.usage-panel.usage-expanded');
      const ledger = document.querySelector('.back-card .ledger');
      const row = document.querySelector('.ledger .le');
      return {
        panelBasis: getComputedStyle(panel).flexBasis,
        ledgerHeight: ledger.getBoundingClientRect().height,
        rowBorder: getComputedStyle(row).borderTopWidth,
        feedGap: getComputedStyle(document.querySelector('.ledger-feed')).rowGap,
        marker: getComputedStyle(document.querySelector('.le-time'), '::before').content,
      };
    });
    assert.equal(desktopLayout.panelBasis, '56%');
    assert.ok(desktopLayout.ledgerHeight >= 160);
    assert.equal(desktopLayout.rowBorder, '0px');
    assert.equal(desktopLayout.feedGap, '0px');
    assert.notEqual(desktopLayout.marker, 'none');
    const readStatusColors = () => page.evaluate(() => {
      const shell = getComputedStyle(document.querySelector('.shell'));
      const ledger = getComputedStyle(document.querySelector('.ledger'));
      return {
        surface: shell.getPropertyValue('--status-surface').trim(),
        accent: shell.getPropertyValue('--status-accent').trim(),
        timelineAccent: ledger.getPropertyValue('--ledger-in').trim(),
      };
    });
    const settleColorScheme = async scheme => {
      await page.emulateMedia({ colorScheme: scheme });
      // The theme listener flips data-cw-color on a later browser task; wait for it.
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await page.evaluate(color => document.documentElement.dataset.cwColor === color, scheme)) return;
        await page.waitForTimeout(20);
      }
      throw new Error(`color scheme did not settle to ${scheme}`);
    };
    const lightStatusColors = await readStatusColors();
    assert.equal(lightStatusColors.timelineAccent, lightStatusColors.accent);
    await settleColorScheme('dark');
    const darkStatusColors = await readStatusColors();
    assert.equal(darkStatusColors.timelineAccent, darkStatusColors.accent);
    assert.notDeepEqual(darkStatusColors, lightStatusColors);
    await settleColorScheme('light');

    await page.setViewportSize({ width: 390, height: 812 });
    const narrowColumns = await usage.locator('.usage-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    const narrowDetails = await usage.locator('.usage-detail-grid').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    assert.equal(narrowColumns, 2);
    assert.equal(narrowDetails, 1);
    const narrowLayout = await page.evaluate(() => {
      const region = document.querySelector('.usage-expanded-region');
      const ledger = document.querySelector('.back-card .ledger');
      const feed = document.querySelector('.ledger-feed');
      return {
        regionOverflow: getComputedStyle(region).overflowY,
        regionScrolls: region.scrollHeight > region.clientHeight,
        ledgerHeight: ledger.getBoundingClientRect().height,
        feedHeight: feed.getBoundingClientRect().height,
        feedScrolls: feed.scrollHeight > feed.clientHeight,
      };
    });
    assert.equal(narrowLayout.regionOverflow, 'auto');
    assert.ok(narrowLayout.regionScrolls);
    assert.ok(narrowLayout.ledgerHeight >= 160);
    assert.ok(narrowLayout.feedHeight > 0);
    assert.ok(narrowLayout.feedScrolls);
    await page.getByRole('button', { name: '收起统计' }).click();
    assert.equal(await expandedRegion.count(), 0);
    await page.getByRole('button', { name: '展开统计' }).click();
    await page.setViewportSize({ width: 1200, height: 830 });
    await page.getByRole('button', { name: '返回身份档案' }).click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.status-cube-model')).animationPlayState === 'running');

    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    await ascii.waitFor();
    assert.equal(await model.count(), 0);
    await page.getByRole('button', { name: '切换到运行日志' }).click();
    const backingCanvas = page.locator('.status-cube-ascii');
    const pausedFrame = await backingCanvas.evaluate(canvas => canvas.toDataURL());
    await page.clock.runFor(1000);
    assert.equal(await backingCanvas.evaluate(canvas => canvas.toDataURL()), pausedFrame);
    await page.getByRole('button', { name: '返回身份档案' }).click();
    await page.clock.runFor(1000);
    assert.notEqual(await frame(), pausedFrame);

    await page.getByRole('combobox', { name: '切换界面语言' }).click();
    await page.getByRole('option', { name: /English/ }).click();
    await page.setViewportSize({ width: 375, height: 812 });
    const englishStage = page.getByRole('img', { name: '3×3×3 Rubik’s Cube' });
    const outer = await englishStage.boundingBox();
    const inner = await englishStage.locator('.status-cube-ascii').boundingBox();
    assert.ok(inner.width > 0 && inner.height > 0);
    assert.ok(inner.x > outer.x && inner.y > outer.y);
    assert.ok(inner.x + inner.width < outer.x + outer.width);
    assert.ok(inner.y + inner.height < outer.y + outer.height);
  } finally {
    await browser.close();
  }
});
