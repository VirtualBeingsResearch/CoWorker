import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const reactPackages = ['react', 'react-dom', '@types/react', '@types/react-dom'] as const
const dependencySections = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

type Manifest = Partial<Record<(typeof dependencySections)[number], Record<string, string>>>

function manifestFiles(): string[] {
  const packages: string[] = []
  for (const group of ['packages', 'plugins']) {
    const groupDir = path.join(root, group)
    if (!existsSync(groupDir)) continue
    packages.push(
      ...readdirSync(groupDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${group}/${entry.name}/package.json`)
        .filter((file) => existsSync(path.join(root, file))),
    )
  }
  return ['package.json', 'apps/web/package.json', ...packages]
}

function reactSpecs(manifest: Manifest) {
  return dependencySections.flatMap((section) => {
    const dependencies = manifest[section] ?? {}
    return reactPackages
      .filter((name) => name in dependencies)
      .map((name) => ({ section, name, spec: dependencies[name]! }))
  })
}

describe('React 19 across the repository', () => {
  for (const file of manifestFiles()) {
    it(`${file} declares React 19 only`, () => {
      const manifest = JSON.parse(readFileSync(path.join(root, file), 'utf8')) as Manifest
      for (const { section, name, spec } of reactSpecs(manifest)) {
        const majors = [...spec.matchAll(/(\d+)(?:\.\d+){0,2}/g)].map((match) => Number(match[1]))
        expect(majors, `${file} ${section}.${name}: ${spec}`).not.toHaveLength(0)
        expect(
          majors.every((major) => major === 19),
          `${file} ${section}.${name}: ${spec}`,
        ).toBe(true)
      }
    })
  }

  it('requires host applications to provide React 19', () => {
    for (const file of ['packages/ui/package.json']) {
      const manifest = JSON.parse(readFileSync(path.join(root, file), 'utf8')) as Manifest
      expect(manifest.peerDependencies?.['react'], file).toMatch(/^\^19\./)
      expect(manifest.peerDependencies?.['react-dom'], file).toMatch(/^\^19\./)
    }
  })
})
