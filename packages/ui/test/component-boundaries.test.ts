import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { readdirSync, readFileSync } from 'node:fs'

const root = new URL('../src/', import.meta.url)
const clients = [
  new URL('../../../web/src/', import.meta.url),
  new URL('../../dsh-plugin/src/client/', import.meta.url),
]

function sourceFiles(directory: URL) {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.[cm]?tsx?$/.test(path))
    .map((path) => path.replaceAll('\\', '/'))
}

function inspect(source: ts.SourceFile, shared = true) {
  const violations: string[] = []
  function visit(node: ts.Node, inEffect = false) {
    let label: string | undefined
    if (shared && ts.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      if (callee === 'crypto.randomUUID' || callee === 'globalThis.crypto.randomUUID') {
        label = 'use useId or a local sequence for UI identities'
      }
      if (inEffect && /\.(?:getBoundingClientRect|getClientRects)$/.test(callee)) {
        label = 'move pixel measurements into a dedicated hook'
      }
      inEffect ||= /^(?:React\.)?use(?:Layout)?Effect$/.test(callee)
    }
    if (inEffect && ts.isPropertyAccessExpression(node) && node.name.text === 'scrollHeight') {
      label = 'move pixel measurements into a dedicated hook'
    }
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'role') {
      const role = node.initializer
      if (role && ts.isStringLiteral(role) && ['menu', 'listbox'].includes(role.text)) {
        let withinSurface = false
        for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
          if (ts.isJsxOpeningElement(current) || ts.isJsxSelfClosingElement(current)) {
            withinSurface ||= current.tagName.getText(source) === 'MenuSurface'
          } else if (ts.isJsxElement(current)) {
            withinSurface ||= current.openingElement.tagName.getText(source) === 'MenuSurface'
          }
        }
        if (!withinSurface) label = `render role="${role.text}" within MenuSurface`
      }
    }
    if (label) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      violations.push(`${source.fileName}:${line + 1} ${label}`)
    }
    ts.forEachChild(node, (child) => visit(child, inEffect))
  }
  visit(source)
  return violations
}

describe('shared UI component boundaries', () => {
  it('keeps pixel measurements in hooks and uses shared menu surfaces and local IDs', () => {
    function scan(directory: URL, shared: boolean) {
      return sourceFiles(directory).flatMap((file) => {
        if (shared && file.startsWith('hooks/')) return []
        const url = new URL(file, directory)
        return inspect(
          ts.createSourceFile(
            url.pathname,
            readFileSync(url, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
          ),
          shared,
        )
      })
    }
    expect([
      ...scan(root, true),
      ...clients.flatMap((directory) => scan(directory, false)),
    ]).toEqual([])
  })

  it('rejects ordinary component measurement effects, menu divs, and secure-context-only UUIDs', () => {
    const bad = `useLayoutEffect(() => node.getBoundingClientRect(), []);\nuseEffect(() => node.scrollHeight, []);\nconst badMenu = <div role="menu" />;\ncrypto.randomUUID();`
    expect(
      inspect(ts.createSourceFile('Sample.tsx', bad, ts.ScriptTarget.Latest, true)),
    ).toHaveLength(4)
  })
})
