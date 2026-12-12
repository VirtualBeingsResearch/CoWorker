/**
 * Writes the words of the interface where a browser can read them.
 *
 * The interface's words are owned by Coworker's catalogs, like every other
 * word a person reads: `packages/i18n/catalogs/<locale>/platform.toml`, under
 * `platform.ui`. The package that reads those catalogs runs on Node, and a
 * page cannot; so the keys under `platform.ui` are copied here, as they stand
 * in both languages, and the page reads this file.
 *
 *     node scripts/strings.mjs           says whether the copy is current
 *     node scripts/strings.mjs --write   writes it again from the catalogs
 *
 * A test compares the two, so a word changed in a catalog and not copied here
 * is noticed before it reaches anybody.
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..', '..')
const catalogs = path.join(root, 'packages', 'i18n', 'catalogs')
const target = path.join(here, '..', 'src', 'strings.generated.json')
/** What the page reads: the interface's words, and nothing else. */
const PREFIX = 'platform.ui'

/** The keys under `platform.ui`, by their full name: a table of the catalog is a dot in the name. */
async function wordsOf(locale) {
  const catalog = parse(await readFile(path.join(catalogs, locale, 'platform.toml'), 'utf8'))
  const platform = catalog['platform']
  const ui = platform && typeof platform === 'object' ? platform['ui'] : undefined
  if (!ui || typeof ui !== 'object') throw new Error(`platform.ui is missing from ${locale}`)
  const flat = {}
  const walk = (at, under) => {
    for (const [name, value] of Object.entries(under)) {
      if (typeof value === 'string') flat[`${PREFIX}.${at}${name}`] = value
      else if (value && typeof value === 'object') walk(`${at}${name}.`, value)
    }
  }
  walk('', ui)
  return Object.fromEntries(Object.entries(flat).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

export async function stringsOf() {
  return {
    'zh-CN': await wordsOf('zh-CN'),
    en: await wordsOf('en'),
  }
}

const asText = (strings) => `${JSON.stringify(strings, null, 2)}\n`

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const strings = asText(await stringsOf())
  if (process.argv.includes('--write')) {
    await writeFile(target, strings, 'utf8')
    process.stdout.write(`wrote ${target}\n`)
  } else {
    const current = await readFile(target, 'utf8').catch(() => undefined)
    if (current !== strings) {
      process.stdout.write(
        `${target} is not what the catalogs say. Run: pnpm --filter @coworker/platform-ui run strings\n`,
      )
      process.exitCode = 1
    } else process.stdout.write('the interface words are current\n')
  }
}
