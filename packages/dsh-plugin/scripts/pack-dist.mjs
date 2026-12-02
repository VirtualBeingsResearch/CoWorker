import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const output = path.join(root, 'dist-pkg')
const source = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

if (!existsSync(path.join(root, 'dist', 'index.js'))) {
  throw new Error('dist/index.js is missing; run the build first')
}

rmSync(output, { recursive: true, force: true })
mkdirSync(output, { recursive: true })
for (const entry of ['dist', 'locale', 'docs', 'icon.svg', 'cordis.patch.yml', 'README.md']) {
  const from = path.join(root, entry)
  if (!existsSync(from)) continue
  cpSync(from, path.join(output, entry), { recursive: true })
}

const dependencies = Object.fromEntries(
  Object.entries(source.dependencies ?? {}).filter(
    ([name, range]) => !name.startsWith('@coworker/') && !String(range).startsWith('workspace:'),
  ),
)
const optionalDependencies = Object.fromEntries(
  Object.entries(source.optionalDependencies ?? {}).filter(
    ([name, range]) => !name.startsWith('@coworker/') && !String(range).startsWith('workspace:'),
  ),
)

const publishable = {
  name: source.name,
  version: source.version,
  type: source.type,
  description: source.description,
  license: source.license,
  icon: source.icon,
  engines: source.engines,
  exports: source.exports,
  files: ['dist', 'locale', 'docs', 'icon.svg', 'cordis.patch.yml', 'README.md'],
  dsh: source.dsh,
  dependencies,
  ...(Object.keys(optionalDependencies).length > 0 ? { optionalDependencies } : {}),
  ...(source.peerDependencies ? { peerDependencies: source.peerDependencies } : {}),
  publishConfig: { access: 'public' },
}

const serialized = `${JSON.stringify(publishable, null, 2)}\n`
if (serialized.includes('workspace:')) {
  throw new Error('dist-pkg package.json still contains a workspace dependency')
}
writeFileSync(path.join(output, 'package.json'), serialized, 'utf8')

// The generated declarations import workspace type names, which a standalone
// consumer cannot resolve. Publish a small truthful surface instead.
writeFileSync(
  path.join(output, 'dist', 'index.d.ts'),
  `export interface AppliedCoworkerPlugin {
  dispose(): Promise<void>
  snapshot(): Promise<Record<string, unknown>>
}

export declare const name: '@virtualbeings/dsh-plugin-coworker'

export declare function apply(ctx: unknown, config: unknown): AppliedCoworkerPlugin

export declare function normalizeConfig(input: unknown, env?: NodeJS.ProcessEnv): {
  enabled: boolean
  coworkers: Array<Record<string, unknown>>
  [key: string]: unknown
}
`,
  'utf8',
)

process.stdout.write(`dist-pkg ok: ${publishable.name}@${publishable.version}\n`)
