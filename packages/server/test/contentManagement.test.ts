import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }
const skill = (name: string, description = '示例技能') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n技能正文`

describe('content management endpoints', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const skillsDir = path.join(harness.tmp, 'skills')
    const palacesDir = path.join(harness.tmp, 'palaces')
    const subconsciousDir = path.join(harness.tmp, 'subconscious')
    for (const dir of [skillsDir, palacesDir, subconsciousDir]) {
      mkdirSync(dir, { recursive: true })
    }
    const app = mountApp(harness, { resolvedDirs: { skillsDir, palacesDir, subconsciousDir } })
    const put = (p: string, body: unknown) =>
      app.request(p, { method: 'PUT', headers: ADMIN, body: JSON.stringify(body) })
    const detailOf = async (res: Response) => ((await res.json()) as { detail: unknown }).detail
    const seed = (slug: string, files: Record<string, string | Buffer> = {}) => {
      const dir = path.join(skillsDir, slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'SKILL.md'), skill(slug), 'utf8')
      for (const [name, content] of Object.entries(files)) {
        writeFileSync(path.join(dir, name), content)
      }
      return dir
    }
    return { harness, app, put, detailOf, skillsDir, seed }
  }

  it('accepts content directories named in any script, up to 80 characters', async () => {
    const { app, put, skillsDir, seed } = await boot()
    seed('中文技能')
    seed('日本語スキル')
    seed('a'.repeat(80))

    const listing = (await (
      await app.request('/api/admin/content/skills', { headers: ADMIN })
    ).json()) as {
      items: Array<{ id: string; name: string; summary: string; valid: boolean }>
    }
    expect(listing.items.map((item) => item.id).sort()).toEqual(
      ['a'.repeat(80), '中文技能', '日本語スキル'].sort(),
    )
    expect(listing.items.find((item) => item.id === '中文技能')).toMatchObject({
      name: '中文技能',
      summary: '示例技能',
      valid: true,
    })

    // Creating one through the API works as well.
    const created = await put('/api/admin/content/skills/新技能', { raw: skill('新技能') })
    expect(created.status).toBe(200)
    expect(existsSync(path.join(skillsDir, '新技能', 'SKILL.md'))).toBe(true)
  })

  it('refuses names that are not plain directory names', async () => {
    const { put, detailOf, skillsDir } = await boot()
    const refused: Array<[string, number]> = [
      ['...', 400],
      ['a b', 400],
      ['a%2Fb', 400],
      ['x'.repeat(81), 400],
      // A slash or a `..` segment never becomes part of a name: the URL is
      // normalized or the route is missed before validation can reject it.
      ['..', -1],
      ['a/b', -1],
    ]
    for (const [slug, expected] of refused) {
      const res = await put(`/api/admin/content/skills/${encodeURIComponent(slug)}`, {
        raw: skill('x'),
      })
      if (expected > 0) {
        expect(res.status, slug).toBe(expected)
        expect(await detailOf(res), slug).toBe(tr('api.admin.content_identity_invalid'))
      } else {
        expect([400, 404], slug).toContain(res.status)
      }
    }
    // Nothing was created for a refused name.
    expect(existsSync(path.join(skillsDir, '...'))).toBe(false)
    expect(existsSync(path.join(skillsDir, 'a b'))).toBe(false)
  })

  it('lists the primary definition first and applies the Python suffix set and size limit', async () => {
    const { app, put, detailOf, seed } = await boot()
    const underLimit = 'u'.repeat(1_000_000)
    const overLimit = 'o'.repeat(1_000_001)
    const dir = seed('demo', {
      'z-last.ps1': 'Write-Output ok',
      'a-first.sql': 'SELECT 1;',
      'run.bat': 'echo ok',
      'small.env': 'SECRET=1',
      'under.txt': underLimit,
      'over.txt': overLimit,
      'latin1.md': Buffer.from([0xff, 0xfe, 0x61]),
    })

    const listing = (await (
      await app.request('/api/admin/content/skills/demo/files', { headers: ADMIN })
    ).json()) as {
      files: Array<{ path: string; editable: boolean; primary: boolean }>
    }
    const files = listing.files
    expect(files[0]?.path).toBe('SKILL.md')
    expect(files.map((f) => f.path)).toEqual([
      'SKILL.md',
      ...[
        'a-first.sql',
        'latin1.md',
        'over.txt',
        'run.bat',
        'small.env',
        'under.txt',
        'z-last.ps1',
      ],
    ])
    const editable = Object.fromEntries(files.map((f) => [f.path, f.editable]))
    expect(editable).toMatchObject({
      'run.bat': true,
      'a-first.sql': true,
      'z-last.ps1': true,
      'small.env': false,
      'under.txt': true,
      'over.txt': false,
    })

    const read = async (name: string) =>
      app.request(`/api/admin/content/skills/demo/files/${name}`, { headers: ADMIN })

    // Up to 1 000 000 bytes can be opened online.
    const biggest = await read('under.txt')
    expect(biggest.status).toBe(200)
    expect(((await biggest.json()) as { content: string }).content).toHaveLength(1_000_000)

    const oversized = await read('over.txt')
    expect(oversized.status).toBe(413)
    expect(await detailOf(oversized)).toBe(tr('api.admin.file_too_large'))

    const binary = await read('latin1.md')
    expect(binary.status).toBe(415)
    expect(await detailOf(binary)).toBe(tr('api.admin.file_not_utf8'))

    const env = await read('small.env')
    expect(env.status).toBe(415)
    expect(await detailOf(env)).toBe(tr('api.admin.file_type_unsupported'))

    // The suffix rule and the size limit both apply to writes.
    const writeEnv = await put('/api/admin/content/skills/demo/files/other.env', { content: 'A=1' })
    expect(writeEnv.status).toBe(415)
    const writeBig = await put('/api/admin/content/skills/demo/files/big.ps1', {
      content: overLimit,
    })
    expect(writeBig.status).toBe(413)
    expect(existsSync(path.join(dir, 'big.ps1'))).toBe(false)
    const writeOk = await put('/api/admin/content/skills/demo/files/new.sql', {
      content: 'SELECT 2;',
    })
    expect(writeOk.status).toBe(200)
    expect(readFileSync(path.join(dir, 'new.sql'), 'utf8')).toBe('SELECT 2;')
  })

  it('answers with the Python status codes and localized messages', async () => {
    const { app, put, detailOf, skillsDir, seed } = await boot()
    const dir = seed('demo', { 'notes.md': '# notes' })

    const missingRoot = await app.request('/api/admin/content/skills/absent/files', {
      headers: ADMIN,
    })
    expect(missingRoot.status).toBe(404)
    expect(await detailOf(missingRoot)).toBe(tr('api.admin.content_root_missing'))

    const missingFile = await app.request('/api/admin/content/skills/demo/files/nope.md', {
      headers: ADMIN,
    })
    expect(missingFile.status).toBe(404)
    expect(await detailOf(missingFile)).toBe(tr('api.admin.file_missing'))

    const badPath = await app.request('/api/admin/content/skills/demo/files/a//b.md', {
      headers: ADMIN,
    })
    expect(badPath.status).toBe(400)
    expect(await detailOf(badPath)).toBe(tr('api.admin.file_path_invalid'))

    const escape = await app.request('/api/admin/content/skills/demo/files/..%2F..%2Fsecret.txt', {
      headers: ADMIN,
    })
    expect(escape.status).toBe(400)

    const deletePrimary = await app.request('/api/admin/content/skills/demo/files/SKILL.md', {
      method: 'DELETE',
      headers: ADMIN,
    })
    expect(deletePrimary.status).toBe(409)
    expect(await detailOf(deletePrimary)).toBe(tr('api.admin.main_file_delete_forbidden'))

    const deleteMissing = await app.request('/api/admin/content/skills/absent', {
      method: 'DELETE',
      headers: ADMIN,
    })
    expect(deleteMissing.status).toBe(404)
    expect(await detailOf(deleteMissing)).toBe(tr('api.admin.content_missing'))

    const invalid = await put('/api/admin/content/skills/broken', { raw: 'no front matter at all' })
    expect(invalid.status).toBe(422)

    // Deleting a secondary file works and leaves the rest of the skill in place.
    const deleteNote = await app.request('/api/admin/content/skills/demo/files/notes.md', {
      method: 'DELETE',
      headers: ADMIN,
    })
    expect(deleteNote.status).toBe(200)
    expect(existsSync(path.join(dir, 'notes.md'))).toBe(false)
    expect(existsSync(path.join(dir, 'SKILL.md'))).toBe(true)
    expect(skillsDir).toBe(path.dirname(dir))
  })
})
