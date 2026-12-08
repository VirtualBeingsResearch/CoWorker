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
      if (path === 'status') return route.fulfill({ json: { identity: { name: 'Atlas' } } });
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
    const reorientation = model.and(page.locator('[data-reorienting]'));
    const stickerPaint = () => stage.locator('[data-sticker]').evaluateAll(faces => {
      const paints = {};
      for (const face of faces) {
        (paints[face.dataset.sticker] ??= new Set()).add(getComputedStyle(face, '::after').backgroundColor);
      }
      return Object.fromEntries(Object.entries(paints).map(([color, values]) => [color, [...values]]));
    });
    const layout = () => pieces.evaluateAll(elements => elements.map(el => [
      el.style.cssText,
      [...el.querySelectorAll('[data-sticker]')].map(face => [face.className, face.dataset.sticker]),
    ]));
    assert.equal(await pieces.count(), 27);
    assert.equal(await stage.locator('[data-sticker]').count(), 54);
    const initial = await layout();
    const paints = await stickerPaint();
    assert.equal(Object.keys(paints).length, 6);
    assert.ok(Object.values(paints).every(values => values.length === 1));
    const initialOrientation = await model.evaluate(el => getComputedStyle(el).transform);
    await page.clock.fastForward(3000);
    assert.equal(await layer.count(), 0);
    assert.equal(await reorientation.count(), 0);
    assert.deepEqual(await layout(), initial);

    await page.evaluate(() => {
      const model = document.querySelector('.status-cube-model');
      const snapshot = () => ({
        transform: getComputedStyle(model).transform,
        pieces: [...model.children].map(piece => piece.outerHTML),
      });
      const observer = new MutationObserver(() => {
        if (model.hasAttribute('data-reorienting')) {
          window.cubeReorientation = {
            before: snapshot(),
            animation: getComputedStyle(model).animationName,
            layerCount: model.querySelectorAll('.status-cube-turn').length,
          };
        } else if (window.cubeReorientation) {
          window.cubeReorientation.after = snapshot();
          observer.disconnect();
        }
      });
      observer.observe(model, { attributes: true, attributeFilter: ['data-reorienting'] });
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await layer.waitFor();
    assert.equal(await layer.locator('.status-cube-piece').count(), 9);
    const animation = await layer.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.animationName, style.animationDuration];
    });
    assert.deepEqual(animation, ['status-cube-quarter-turn', '0.38s']);
    await layer.waitFor({ state: 'detached' });
    assert.deepEqual(await stickerPaint(), paints);

    await page.waitForFunction(() => window.cubeReorientation?.after, undefined, { timeout: 10000 });
    const turn = await page.evaluate(() => window.cubeReorientation);
    assert.equal(turn.animation, 'status-cube-reorient');
    assert.equal(turn.layerCount, 0);
    assert.equal(turn.before.pieces.length, 27);
    assert.deepEqual(turn.after.pieces, turn.before.pieces);
    assert.notEqual(turn.after.transform, initialOrientation);
    assert.deepEqual(await stickerPaint(), paints);

    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    await layer.waitFor({ state: 'detached' });
    await reorientation.waitFor({ state: 'detached' });
    const resting = await layout();
    assert.notDeepEqual(resting, initial);
    await page.clock.fastForward(3000);
    assert.equal(await layer.count(), 0);
    assert.equal(await reorientation.count(), 0);
    assert.equal(await model.evaluate(el => getComputedStyle(el).transform), turn.after.transform);
    assert.deepEqual(await layout(), resting);

    await page.getByRole('button', { name: /切换界面语言为 English/ }).click();
    await page.setViewportSize({ width: 375, height: 812 });
    const englishStage = page.getByRole('img', { name: '3×3×3 Rubik’s Cube' });
    const outer = await englishStage.boundingBox();
    const inner = await englishStage.locator('.status-cube-view').boundingBox();
    assert.ok(inner.width > 0 && inner.height > 0);
    assert.ok(inner.x > outer.x && inner.y > outer.y);
    assert.ok(inner.x + inner.width < outer.x + outer.width);
    assert.ok(inner.y + inner.height < outer.y + outer.height);
  } finally {
    await browser.close();
  }
});
