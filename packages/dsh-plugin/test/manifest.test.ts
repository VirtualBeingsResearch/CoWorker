/**
 * What the bundle tells a DSH Host about itself before that Host will load it.
 *
 * DSH refuses a plugin whose `engines.dsh` rejects the running release, and the
 * refusal is total: the profile skips the bundle, so neither the Host half nor
 * the browser half loads. An exact version names one release only, so pinning
 * one is how this bundle came to be refused by the release after it — the
 * manifest has to name a range, and the README has to state the release that
 * range starts at, in both of its languages.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

/** The range form DSH's plugin version reference prescribes: a caret and one release. */
const RANGE = /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** The release a person is told this bundle supports. */
const STATED = /DeepSeek Harness `([^`]+)`/g

it('names the DSH releases it runs on as a range rather than one exact release', async () => {
  const manifest = JSON.parse(await readFile(`${root}/package.json`, 'utf8')) as {
    engines?: { dsh?: unknown }
  }
  const declared = String(manifest.engines?.dsh ?? '')
  // `^0.3.0-rc.1` accepts 0.3.0-rc.1, 0.3.0, and later 0.3.x releases; `0.3.0-rc.1` accepts itself only.
  expect(declared, 'engines.dsh must be a range of DSH releases, such as ^0.3.0-rc.1').toMatch(
    RANGE,
  )

  const readme = await readFile(`${root}/README.md`, 'utf8')
  const stated = [...readme.matchAll(STATED)].map((match) => match[1])
  // One claim per language, and each names the release the declared range starts at.
  expect(stated).toEqual([RANGE.exec(declared)?.[1], RANGE.exec(declared)?.[1]])
})
