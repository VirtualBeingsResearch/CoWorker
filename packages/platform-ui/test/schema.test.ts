/**
 * The editor and the server read a document through the same schema. The
 * schema is built from one list of extensions, and this file reads both
 * sides to see that neither has drifted from the other or from the schema
 * snapshot this version of the documents is written with.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Editor, getSchema } from '@tiptap/core'
import {
  createPlatformDocSchema,
  createPlatformDocSchemaExtensions,
  requiredSchemaVersion,
} from '@coworker/platform-core/doc-schema'
import { describe, expect, it } from 'vitest'

const fields = [
  'group',
  'content',
  'marks',
  'inline',
  'atom',
  'code',
  'attrs',
  'defining',
  'isolating',
  'draggable',
  'selectable',
  'whitespace',
  'linebreakReplacement',
] as const
const markFields = ['excludes', 'group', 'code', 'spanning', 'inclusive', 'attrs'] as const

const pick = (spec: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(
    names.filter((name) => spec[name] !== undefined).map((name) => [name, spec[name]]),
  )

const snapshotOf = (schema: ReturnType<typeof createPlatformDocSchema>) => ({
  nodes: Object.fromEntries(
    Object.entries(schema.nodes).map(([name, node]) => [name, pick(node.spec, fields)]),
  ),
  marks: Object.fromEntries(
    Object.entries(schema.marks).map(([name, mark]) => [name, pick(mark.spec, markFields)]),
  ),
})

describe('the document schema', () => {
  it('is the v5 snapshot', () => {
    const expected = JSON.parse(
      readFileSync(
        path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'schema-v5.json'),
        'utf8',
      ),
    )
    expect(snapshotOf(createPlatformDocSchema())).toEqual(expected)
  })

  it('is the same for the server and an editor built from the shared extensions', () => {
    const server = createPlatformDocSchema()
    const editor = new Editor({
      element: null,
      extensions: createPlatformDocSchemaExtensions(),
      content: server.node('doc', null, [server.node('paragraph')]) as never,
    })
    expect(snapshotOf(editor.schema)).toEqual(snapshotOf(server))
    expect(snapshotOf(getSchema(createPlatformDocSchemaExtensions()))).toEqual(snapshotOf(server))
    expect(editor.schema.marks.link).toBeDefined()
    expect(editor.schema.marks.underline).toBeDefined()
    expect(editor.schema.nodes.table).toBeDefined()
    expect(editor.schema.nodes.taskList).toBeDefined()
    expect(editor.schema.nodes.platformImage).toBeDefined()
  })

  it('knows which schema version a document needs', () => {
    const schema = createPlatformDocSchema()
    const plain = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('plain')])])
    expect(requiredSchemaVersion(plain)).toBe(1)
    const linked = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('linked', [schema.marks.link!.create({ href: 'https://example.test/' })]),
      ]),
    ])
    expect(requiredSchemaVersion(linked)).toBe(2)
    const pictured = schema.node('doc', null, [
      schema.node('platformImage', {
        drive_uri: 'obj:drive:spc_1:n_1',
        alt: '图',
        caption: null,
        width: null,
      }),
    ])
    expect(requiredSchemaVersion(pictured)).toBe(4)
    const named = schema.node('doc', null, [
      schema.node('codeBlock', { language: 'ts', filename: 'retry-backoff.ts' }, [
        schema.text('const x = 1'),
      ]),
    ])
    expect(requiredSchemaVersion(named)).toBe(5)
  })
})
