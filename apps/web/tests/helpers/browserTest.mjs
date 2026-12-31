import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

// helpers -> tests -> apps/web -> apps -> repository root
const repoRoot = new URL('../../../../', import.meta.url)

function browserTestsRequired() {
  return (
    process.env.WEB_BROWSER_TEST_REQUIRED === '1' ||
    process.env.COWORKER_BROWSER_TEST_REQUIRED === '1'
  )
}

function chromiumMissingMessage(detail) {
  return new Error(
    `Chromium is required for web browser tests, but ${detail}. ` +
      'Run `pnpm install` and `pnpm run browser:install chromium`, then re-run the tests.',
  )
}

function esbuildMissingMessage(detail) {
  return new Error(
    `esbuild is required for web browser tests that bundle TSX fixtures, but ${detail}. ` +
      'Run `pnpm install`, then re-run the tests.',
  )
}

function loadModule(name, manifest, required, missingMessage) {
  const requireFromPackage = createRequire(new URL(manifest, repoRoot))
  try {
    return requireFromPackage(name)
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND') throw error
    if (required) throw missingMessage(error)
    return undefined
  }
}

/**
 * Load Playwright (and, when requested, esbuild) for the web browser tests.
 *
 * Returns null when browser dependencies are unavailable and the suite is not
 * required, so tests can pass `{ skip: !deps }` instead of crashing with
 * MODULE_NOT_FOUND. When WEB_BROWSER_TEST_REQUIRED=1 or
 * COWORKER_BROWSER_TEST_REQUIRED=1, a missing module or Chromium executable
 * throws a clear error so CI fails loudly instead of silently skipping.
 */
export function loadWebBrowserDeps({ needEsbuild = false } = {}) {
  const required = browserTestsRequired()

  const playwright = loadModule(
    'playwright',
    'plugins/tool-browser/package.json',
    required,
    (error) =>
      chromiumMissingMessage(
        `Playwright could not be loaded from plugins/tool-browser (${error.message})`,
      ),
  )
  if (!playwright) return null

  const executablePath = playwright.chromium.executablePath()
  if (!existsSync(executablePath)) {
    if (required) {
      throw chromiumMissingMessage(`no Chromium executable exists at ${executablePath}`)
    }
    return null
  }

  let build
  if (needEsbuild) {
    const esbuild = loadModule('esbuild', 'packages/dsh-plugin/package.json', required, (error) =>
      esbuildMissingMessage(
        `esbuild could not be loaded from packages/dsh-plugin (${error.message})`,
      ),
    )
    if (!esbuild) return null
    build = esbuild.build
  }

  return { chromium: playwright.chromium, build }
}

/**
 * Decide whether assertions on built web-plugin bundles can run.
 *
 * The lightweight Frontend (Web) CI job installs only @coworker/web and never
 * builds plugins/*, so plugins/<slug>/dist/web does not exist there. Returns
 * false in that case so tests can pass `{ skip: !ready }`; when
 * WEB_BROWSER_TEST_REQUIRED=1 or COWORKER_BROWSER_TEST_REQUIRED=1, a missing
 * bundle throws a clear error so CI fails loudly instead of silently
 * skipping. The full TypeScript CI job runs web:test after `pnpm run build`,
 * where the bundles always exist and the assertions stay enforced.
 */
export function loadWebBundleReadiness(slugs) {
  const ready = slugs.every((slug) =>
    existsSync(new URL(`plugins/${slug}/dist/web/manifest.json`, repoRoot)),
  )
  if (!ready && browserTestsRequired()) {
    throw new Error(
      `Built web plugin bundles are required (${slugs.join(', ')}), but ` +
        'plugins/*/dist/web has not been built. ' +
        'Run `pnpm run build`, then re-run the tests.',
    )
  }
  return ready
}
