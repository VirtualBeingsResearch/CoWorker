import { existsSync } from 'node:fs'
import path from 'node:path'

/** Whether missing browser-test dependencies must fail instead of skipping. */
export function browserTestsRequired(): boolean {
  return (
    process.env['COWORKER_BROWSER_TEST_REQUIRED'] === '1' ||
    process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1'
  )
}

/**
 * Returns `available` unchanged; under a required switch a missing dependency
 * throws with the given message instead of letting the test file skip.
 */
export function requireBrowserDependency(available: boolean, message: string): boolean {
  if (!available && browserTestsRequired()) throw new Error(message)
  return available
}

/**
 * Whether Chromium is installed for a browser test.
 *
 * When browser tests are required — `COWORKER_BROWSER_TEST_REQUIRED=1`, or the
 * earlier `PLATFORM_UI_BROWSER_REQUIRED=1` — a missing Chromium fails the file
 * at collection time instead of quietly skipping its cases.
 */
export function chromiumReady(chromium: { executablePath(): string }): boolean {
  const installed = existsSync(chromium.executablePath())
  return requireBrowserDependency(
    installed,
    'Chromium is required for browser tests; run pnpm run browser:install chromium',
  )
}

/**
 * Whether the web app's React dependencies resolve from `apps/web/node_modules`.
 * Under a required switch a missing React or react-dom/client fails the file
 * instead of silently skipping its browser cases.
 */
export function webReactReady(repo: string): boolean {
  const missing = ['react', 'react-dom/client.js']
    .map((relative) => `apps/web/node_modules/${relative}`)
    .filter((relative) => !existsSync(path.join(repo, relative)))
  return requireBrowserDependency(
    missing.length === 0,
    `Web React dependencies are required for browser tests; missing ${missing.join(', ')} (run pnpm install at the repository root)`,
  )
}
