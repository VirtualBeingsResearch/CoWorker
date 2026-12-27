/**
 * What the bundle tells a DSH Host about itself before that Host will load it.
 *
 * DSH refuses a plugin whose `engines.dsh` rejects the running release, and the
 * refusal is total: the profile skips the bundle, so neither the Host half nor
 * the browser half loads. An exact version names one release only, so pinning
 * one is how this bundle came to be refused by the release after it — the
 * manifest has to name a range, and the README has to state the release each
 * supported series starts at, in both of its languages.
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

/** One `^X` alternative of the union DSH's plugin version reference prescribes. */
const ALTERNATIVE = /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** The release a person is told this bundle supports. */
const STATED = /DeepSeek Harness `([^`]+)`/g

it('names the DSH releases it runs on as a union of ranges rather than one exact release', async () => {
  const manifest = JSON.parse(await readFile(`${root}/package.json`, 'utf8')) as {
    engines?: { dsh?: unknown }
  }
  const declared = String(manifest.engines?.dsh ?? '')
  // `^0.3.0-rc.1 || ^0.4.0-rc.1` accepts every later 0.3.x/0.4.x release; `0.3.0-rc.1`
  // alone accepts itself only, and a bare union member must stay a caret range.
  const starts = declared.split(' || ').map((alternative) => {
    expect(
      alternative,
      `every engines.dsh alternative must be a caret range, such as ^0.3.0-rc.1; got ${alternative}`,
    ).toMatch(ALTERNATIVE)
    return ALTERNATIVE.exec(alternative)?.[1] as string
  })
  expect(
    starts.length,
    'engines.dsh must name at least one supported release series',
  ).toBeGreaterThan(0)

  const readme = await readFile(`${root}/README.md`, 'utf8')
  const stated = [...readme.matchAll(STATED)].map((match) => match[1])
  // One claim per language for every supported series, each naming the release that series starts at.
  expect(stated.sort()).toEqual(starts.flatMap((start) => [start, start]).sort())
})
