import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import { createFileTools, type FileToolsOptions } from '../src/tools/builtin.js'

const dirs: string[] = []

function tempDir(prefix: string): string {
  // The tools report the real path of a directory, and `os.tmpdir()` is a
  // symbolic link on macOS.
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `coworker-file-tools-${prefix}-`)))
  dirs.push(dir)
  return dir
}

function toolsFor(root: string, options: FileToolsOptions = {}) {
  const [readFile, writeFile, listDirectory, findFiles, grepFiles] = createFileTools(root, options)
  return {
    readFile: readFile!,
    writeFile: writeFile!,
    listDirectory: listDirectory!,
    findFiles: findFiles!,
    grepFiles: grepFiles!,
  }
}

function text(out: unknown): string {
  if (typeof out === 'string') return out
  return String((out as { content: string }).content)
}

/** Locale-independent matchers for messages whose placeholder values vary. */
const OUTSIDE = /路径超出工作区|outside the workspace/
const REGEX_ERROR = /正则表达式错误|Invalid regular expression/

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('write_file never truncates a file without usable content (T2)', () => {
  it('rejects a write that omits content and leaves the existing file untouched', async () => {
    const root = tempDir('t2')
    writeFileSync(path.join(root, 'notes.md'), 'keep me', 'utf8')
    const { writeFile } = toolsFor(root)

    // Tools report failures by throwing; the registry turns them into error results.
    await expect(writeFile.execute({ path: 'notes.md' }, {})).rejects.toThrow(
      tr('tool_result.file.needs_content'),
    )
    expect(readFileSync(path.join(root, 'notes.md'), 'utf8')).toBe('keep me')
  })

  it('rejects non-string content (null, number, object) instead of stringifying it', async () => {
    const root = tempDir('t2b')
    writeFileSync(path.join(root, 'a.txt'), 'original', 'utf8')
    const { writeFile } = toolsFor(root)

    // `null` counts as missing content; anything else that is not a string is refused too.
    for (const content of [42, { text: 'nope' }, ['nope'], true]) {
      await expect(writeFile.execute({ path: 'a.txt', content }, {})).rejects.toThrow(
        tr('tool_result.file.content_not_string'),
      )
    }
    for (const content of [undefined, null]) {
      await expect(writeFile.execute({ path: 'a.txt', content }, {})).rejects.toThrow(
        tr('tool_result.file.needs_content'),
      )
    }
    expect(readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('original')
  })

  it('does not create a new file when content is missing', async () => {
    const root = tempDir('t2c')
    const { writeFile } = toolsFor(root)

    await expect(writeFile.execute({ path: 'new/file.txt' }, {})).rejects.toThrow(
      tr('tool_result.file.needs_content'),
    )
    expect(readdirSync(root)).toEqual([])
  })
})

describe('file tools aligned with Python file_tools.py (T1)', () => {
  it('read_file pages by line with offset/limit and truncates at 5000 characters', async () => {
    const root = tempDir('read')
    // 9 characters per line ("line 001\n"): 555 whole lines fit into the 5000-character page.
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${String(i + 1).padStart(3, '0')}`)
    writeFileSync(path.join(root, 'big.txt'), lines.join('\n') + '\n', 'utf8')
    const { readFile } = toolsFor(root)

    expect(text(await readFile.execute({ path: 'big.txt', offset: 2, limit: 2 }, {}))).toBe(
      'line 002\nline 003\n',
    )
    expect(text(await readFile.execute({ path: 'big.txt', offset: 1000 }, {}))).toBe('line 1000\n')
    expect(text(await readFile.execute({ path: 'big.txt', offset: 1001, limit: 5 }, {}))).toBe('')

    const truncated = text(await readFile.execute({ path: 'big.txt' }, {}))
    expect(truncated).toContain(tr('tool_result.file.read_truncated', { total: 1000, shown: 555 }))
    expect(truncated.startsWith('line 001\nline 002\n')).toBe(true)
    // 5000 characters of content, a blank line, then the notice.
    expect(truncated.split('\n\n')[0]).toHaveLength(5_000)

    // A short file is returned verbatim, without a notice.
    writeFileSync(path.join(root, 'small.txt'), 'hello\r\nworld', 'utf8')
    expect(text(await readFile.execute({ path: 'small.txt' }, {}))).toBe('hello\r\nworld')
  })

  it('read_file pages a single long line by character offset and limit', async () => {
    const root = tempDir('read-chars')
    writeFileSync(path.join(root, 'one-line.txt'), 'x'.repeat(12_000), 'utf8')
    const { readFile } = toolsFor(root)

    const first = text(
      await readFile.execute({ path: 'one-line.txt', char_offset: 0, char_limit: 5000 }, {}),
    )
    expect(first).toContain(
      tr('tool_result.file.read_chars', { start: 0, end: 5000, total: 12_000 }),
    )
    expect(first).toContain(tr('tool_result.file.read_chars_next', { offset: 5000 }))
    expect(first.slice(first.indexOf('\n') + 1)).toBe('x'.repeat(5000))

    const second = text(
      await readFile.execute({ path: 'one-line.txt', char_offset: 5000, char_limit: 5000 }, {}),
    )
    expect(second).toContain(
      tr('tool_result.file.read_chars', { start: 5000, end: 10_000, total: 12_000 }),
    )

    const last = text(
      await readFile.execute({ path: 'one-line.txt', char_offset: 10_000, char_limit: 5000 }, {}),
    )
    expect(last).toContain(
      tr('tool_result.file.read_chars', { start: 10_000, end: 12_000, total: 12_000 }),
    )
    expect(last).not.toContain('char_offset=')
    expect(last.slice(last.indexOf('\n') + 1)).toBe('x'.repeat(2000))
  })

  it('read_file character paging decodes multibyte text across stream chunks', async () => {
    const root = tempDir('read-utf8')
    // 30,000 CJK characters are 90 KB of UTF-8, so the window crosses the
    // stream's internal read boundary.
    writeFileSync(path.join(root, 'long.txt'), '中'.repeat(30_000), 'utf8')
    const { readFile } = toolsFor(root)

    const page = text(
      await readFile.execute({ path: 'long.txt', char_offset: 25_000, char_limit: 10 }, {}),
    )
    expect(page).toContain(
      tr('tool_result.file.read_chars', { start: 25_000, end: 25_010, total: 30_000 }),
    )
    expect(page.slice(page.indexOf('\n') + 1)).toBe('中'.repeat(10))
  })

  it('write_file appends, overwrites by default and creates parent directories', async () => {
    const root = tempDir('write')
    const { writeFile } = toolsFor(root)

    expect(text(await writeFile.execute({ path: 'nested/dir/out.txt', content: 'one' }, {}))).toBe(
      tr('tool_result.file.written', { path: 'nested/dir/out.txt' }),
    )
    await writeFile.execute({ path: 'nested/dir/out.txt', content: 'two' }, {})
    expect(readFileSync(path.join(root, 'nested/dir/out.txt'), 'utf8')).toBe('two')
    await writeFile.execute({ path: 'nested/dir/out.txt', content: '+three', append: true }, {})
    expect(readFileSync(path.join(root, 'nested/dir/out.txt'), 'utf8')).toBe('two+three')
  })

  it('write_file patches a unique snippet, reports ambiguity and honours replace_all', async () => {
    const root = tempDir('patch')
    const file = path.join(root, 'code.ts')
    writeFileSync(file, 'const a = 1;\nconst b = foo();\nconst c = foo();\n', 'utf8')
    const { writeFile } = toolsFor(root)

    expect(
      text(
        await writeFile.execute(
          { path: 'code.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
          {},
        ),
      ),
    ).toBe(tr('tool_result.file.replaced', { count: 1, path: 'code.ts' }))
    expect(readFileSync(file, 'utf8')).toContain('const a = 2;')

    await expect(
      writeFile.execute({ path: 'code.ts', old_string: 'foo();', new_string: 'bar();' }, {}),
    ).rejects.toThrow(tr('tool_result.file.patch_ambiguous', { count: 2 }))

    await writeFile.execute(
      {
        path: 'code.ts',
        old_string: 'foo();',
        new_string: 'bar();',
        replace_all: true,
      },
      {},
    )
    expect(readFileSync(file, 'utf8').match(/bar\(\);/g)).toHaveLength(2)

    await expect(
      writeFile.execute({ path: 'code.ts', old_string: 'absent', new_string: 'x' }, {}),
    ).rejects.toThrow(tr('tool_result.file.patch_not_found'))
    await expect(writeFile.execute({ path: 'code.ts', old_string: 'const' }, {})).rejects.toThrow(
      tr('tool_result.file.patch_needs_new'),
    )
    // Replacement text is taken literally, including `$&`.
    await writeFile.execute(
      { path: 'code.ts', old_string: 'const a = 2;', new_string: '$& const a = 3;' },
      {},
    )
    expect(readFileSync(file, 'utf8')).toContain('$& const a = 3;')
  })

  it('patch mode takes precedence over a full write and never replaces an empty old_string', async () => {
    const root = tempDir('patch2')
    const file = path.join(root, 'doc.md')
    writeFileSync(file, 'alpha beta', 'utf8')
    const { writeFile } = toolsFor(root)

    // Both given: only the snippet is replaced, `content` is ignored.
    await writeFile.execute(
      { path: 'doc.md', content: 'WHOLE FILE', old_string: 'beta', new_string: 'gamma' },
      {},
    )
    expect(readFileSync(file, 'utf8')).toBe('alpha gamma')

    await expect(
      writeFile.execute(
        { path: 'doc.md', old_string: '', new_string: 'zzz', replace_all: true },
        {},
      ),
    ).rejects.toThrow(tr('tool_result.file.patch_empty_old'))
    expect(readFileSync(file, 'utf8')).toBe('alpha gamma')
  })

  it('serializes concurrent patches so no update is lost (write lock)', async () => {
    const root = tempDir('lock')
    const file = path.join(root, 'counter.txt')
    const rows = Array.from({ length: 200 }, (_, i) => `row ${String(i + 1).padStart(4, '0')}`)
    writeFileSync(file, rows.join('\n'), 'utf8')
    const { writeFile } = toolsFor(root)

    // Without the lock both calls would read the same original text and one
    // replacement would silently overwrite the other.
    await Promise.all(
      rows.map((row) =>
        writeFile.execute(
          { path: 'counter.txt', old_string: row, new_string: row.toUpperCase() },
          {},
        ),
      ),
    )
    const updated = readFileSync(file, 'utf8')
    expect(updated.match(/^ROW \d{4}$/gm)).toHaveLength(200)
    expect(updated).not.toMatch(/^row \d{4}$/m)
  })

  it('list_directory shows types and sizes, sorts directories first and hides dotfiles', async () => {
    const root = tempDir('list')
    mkdirSync(path.join(root, 'zeta'))
    mkdirSync(path.join(root, 'alpha'))
    writeFileSync(path.join(root, 'b.txt'), 'x'.repeat(2048), 'utf8')
    writeFileSync(path.join(root, 'a.txt'), 'x'.repeat(10), 'utf8')
    writeFileSync(path.join(root, '.hidden'), 'secret', 'utf8')
    const { listDirectory } = toolsFor(root)

    const listing = text(await listDirectory.execute({}, {}))
    const lines = listing.split('\n')
    expect(lines[0]).toBe(tr('tool_result.file.directory', { path: path.resolve(root) }))
    expect(lines.slice(2)).toEqual([
      tr('tool_result.file.directory_entry', { name: 'alpha' }),
      tr('tool_result.file.directory_entry', { name: 'zeta' }),
      tr('tool_result.file.file_entry', { name: 'a.txt', size: '10B' }),
      tr('tool_result.file.file_entry', { name: 'b.txt', size: '2.0KB' }),
    ])

    const withHidden = text(await listDirectory.execute({ show_hidden: true }, {}))
    expect(withHidden).toContain('.hidden')

    await expect(listDirectory.execute({ path: 'missing' }, {})).rejects.toThrow(
      tr('tool_result.file.path_missing', { path: 'missing' }),
    )
    await expect(listDirectory.execute({ path: 'a.txt' }, {})).rejects.toThrow(
      tr('tool_result.file.not_directory', { path: 'a.txt' }),
    )
  })

  it('find_files takes a root, matches basenames of path patterns and reports limits', async () => {
    const root = tempDir('find')
    mkdirSync(path.join(root, 'src', 'deep'), { recursive: true })
    mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(path.join(root, 'src', 'a.ts'), '', 'utf8')
    writeFileSync(path.join(root, 'src', 'deep', 'b.TS'), '', 'utf8')
    writeFileSync(path.join(root, 'src', 'c.json'), '', 'utf8')
    writeFileSync(path.join(root, 'node_modules', 'pkg', 'd.ts'), '', 'utf8')
    const { findFiles } = toolsFor(root)

    const all = text(await findFiles.execute({ pattern: '**/*.ts' }, {}))
    expect(all.split('\n').slice(1)).toEqual(['src/a.ts', 'src/deep/b.TS'])
    expect(all.split('\n')[0]).toBe(
      tr('tool_result.file.find_header', {
        root: path.resolve(root),
        pattern: '**/*.ts',
        count: 2,
      }),
    )
    expect(all).not.toContain('result limit')

    const limited = text(await findFiles.execute({ pattern: '*.ts', max_results: 1 }, {}))
    expect(limited.split('\n')).toHaveLength(3)
    expect(limited).toContain(tr('tool_result.file.result_limit', { limit: 1 }))

    // `root` narrows the search; the legacy `path` spelling still works.
    const scoped = text(await findFiles.execute({ pattern: '*.ts', root: 'src/deep' }, {}))
    expect(scoped).toContain('b.TS')
    expect(scoped).not.toContain('a.ts')
    expect(text(await findFiles.execute({ pattern: '*.ts', path: 'src' }, {}))).toContain('a.ts')

    expect(text(await findFiles.execute({ pattern: '*.nope' }, {}))).toBe(
      tr('tool_result.file.find_none', { pattern: '*.nope' }),
    )
    await expect(findFiles.execute({ pattern: '*.ts', root: 'missing' }, {})).rejects.toThrow(
      tr('tool_result.file.root_missing', { path: 'missing' }),
    )
  })

  it('find_files stops after scanning the file limit and says so', async () => {
    const root = tempDir('scan')
    mkdirSync(path.join(root, 'd'), { recursive: true })
    // Scanned in directory order: `a_*.txt` fill the scan budget before `z_match.txt`.
    for (let i = 0; i < 6; i += 1) writeFileSync(path.join(root, 'd', `a_${i}.txt`), '', 'utf8')
    writeFileSync(path.join(root, 'z_match.txt'), '', 'utf8')
    const { findFiles } = toolsFor(root, { limits: { findMaxScan: 4 } })

    const out = text(await findFiles.execute({ pattern: '*.txt', max_results: 50 }, {}))
    expect(out).toContain(tr('tool_result.file.scan_limit', { limit: 4 }))
    expect(out).not.toContain('z_match.txt')
  })

  it('grep_files supports ignore_case, context lines, a single-file target and output limits', async () => {
    const root = tempDir('grep')
    mkdirSync(path.join(root, 'lib'), { recursive: true })
    writeFileSync(
      path.join(root, 'lib', 'a.js'),
      'one\nNeedle here\ntwo\nthree\nNEEDLE again\nfour\n',
      'utf8',
    )
    writeFileSync(path.join(root, 'lib', 'b.txt'), 'needle in text\n', 'utf8')
    const { grepFiles } = toolsFor(root)

    expect(text(await grepFiles.execute({ pattern: 'nothing-here' }, {}))).toBe(
      tr('tool_result.file.grep_none', { pattern: 'nothing-here' }),
    )

    const caseSensitive = text(await grepFiles.execute({ pattern: 'NEEDLE' }, {}))
    expect(caseSensitive).toBe(
      `${tr('tool_result.file.grep_header', { pattern: 'NEEDLE', count: 1 })}\n\nlib/a.js:5> NEEDLE again`,
    )

    const ignoreCase = text(
      await grepFiles.execute({ pattern: 'needle', ignore_case: true, file_pattern: '*.js' }, {}),
    )
    expect(ignoreCase.split('\n').slice(2)).toEqual([
      'lib/a.js:2> Needle here',
      'lib/a.js:5> NEEDLE again',
    ])

    const withContext = text(
      await grepFiles.execute({ pattern: 'needle', ignore_case: true, context_lines: 1 }, {}),
    )
    expect(withContext.split('\n').slice(2)).toEqual([
      'lib/a.js:1  one',
      'lib/a.js:2> Needle here',
      'lib/a.js:3  two',
      '--',
      'lib/a.js:4  three',
      'lib/a.js:5> NEEDLE again',
      'lib/a.js:6  four',
      '--',
      'lib/b.txt:1> needle in text',
      '--',
    ])

    // A single file can be targeted; its base name is used as the label.
    const singleFile = text(
      await grepFiles.execute({ pattern: 'needle', path: 'lib/b.txt', ignore_case: true }, {}),
    )
    expect(singleFile).toContain('b.txt:1> needle in text')

    const limited = text(
      await grepFiles.execute({ pattern: 'needle', ignore_case: true, max_matches: 1 }, {}),
    )
    expect(limited).toContain(tr('tool_result.file.grep_match_limit', { limit: 1 }))

    await expect(grepFiles.execute({ pattern: '(' }, {})).rejects.toThrow(REGEX_ERROR)
    await expect(grepFiles.execute({ pattern: 'x', path: 'missing' }, {})).rejects.toThrow(
      tr('tool_result.file.path_missing', { path: 'missing' }),
    )
  })

  it('grep_files caps output at 3000 characters with a continuation notice', async () => {
    const root = tempDir('greplimit')
    // Each result line is "big.log:N> " + 1407 characters, i.e. 1419 with its
    // separator: two fit under 3000, the third does not.
    const longLine = `needle ${'x'.repeat(1400)}`
    writeFileSync(path.join(root, 'big.log'), `${longLine}\n${longLine}\n${longLine}\n`, 'utf8')
    const { grepFiles } = toolsFor(root)

    const out = text(await grepFiles.execute({ pattern: 'needle' }, {}))
    expect(out).toContain(tr('tool_result.file.grep_output_limit', { limit: 3000 }))
    // Header + blank line + two matches fit; the third would exceed the budget.
    expect(out.match(/big\.log:\d+> needle/g)).toHaveLength(2)

    // A single match that alone exceeds the limit is still returned, truncated.
    const huge = 'needle' + 'y'.repeat(4000)
    writeFileSync(path.join(root, 'huge.log'), `${huge}\n`, 'utf8')
    const single = text(await grepFiles.execute({ pattern: 'needle', path: 'huge.log' }, {}))
    expect(single).toContain(tr('tool_result.file.grep_output_limit', { limit: 3000 }))
    expect(single.split('\n').at(-1)).toHaveLength(3000)
  })

  it('skips .coworker/tool_script during workspace-wide walks unless targeted directly', async () => {
    const root = tempDir('skip-spills')
    mkdirSync(path.join(root, '.coworker', 'tool_script', '261231-213000-abcdef'), {
      recursive: true,
    })
    mkdirSync(path.join(root, '.coworker', 'skills', 'demo'), { recursive: true })
    writeFileSync(
      path.join(root, '.coworker', 'tool_script', '261231-213000-abcdef', 'result.json'),
      '{"secret":"SPILL-NEEDLE"}\n',
      'utf8',
    )
    writeFileSync(
      path.join(root, '.coworker', 'skills', 'demo', 'SKILL.md'),
      'SKILL-NEEDLE\n',
      'utf8',
    )
    writeFileSync(path.join(root, 'app.txt'), 'APP-NEEDLE\n', 'utf8')
    const { findFiles, grepFiles } = toolsFor(root)

    // Workspace-wide searches skip runtime spill bundles while keeping .coworker/skills searchable.
    const foundWorkspace = text(await findFiles.execute({ pattern: '*' }, {}))
    expect(foundWorkspace).toContain('app.txt')
    expect(foundWorkspace).toContain('.coworker/skills/demo/SKILL.md')
    expect(foundWorkspace).not.toContain('tool_script')

    const greppedWorkspace = text(await grepFiles.execute({ pattern: 'NEEDLE' }, {}))
    expect(greppedWorkspace).toContain('app.txt')
    expect(greppedWorkspace).toContain('.coworker/skills/demo/SKILL.md')
    expect(greppedWorkspace).not.toContain('SPILL-NEEDLE')

    // Explicitly targeting .coworker/tool_script (or a bundle inside it) still works.
    const foundExplicit = text(
      await findFiles.execute({ pattern: '*.json', root: '.coworker/tool_script' }, {}),
    )
    expect(foundExplicit).toContain('261231-213000-abcdef/result.json')

    const greppedExplicit = text(
      await grepFiles.execute({ pattern: 'SPILL-NEEDLE', path: '.coworker/tool_script' }, {}),
    )
    expect(greppedExplicit).toContain('261231-213000-abcdef/result.json:1>')

    const greppedBundle = text(
      await grepFiles.execute(
        { pattern: 'SPILL-NEEDLE', path: '.coworker/tool_script/261231-213000-abcdef' },
        {},
      ),
    )
    expect(greppedBundle).toContain('result.json:1>')
  })
})

describe('file tools confine every path to the workspace and extra roots', () => {
  it('rejects ../ escapes and absolute paths into a sibling with the same prefix', async () => {
    const base = tempDir('escape')
    const root = path.join(base, 'work')
    const sibling = path.join(base, 'work2')
    mkdirSync(root)
    mkdirSync(sibling)
    writeFileSync(path.join(sibling, 'secret.txt'), 'top-secret', 'utf8')
    const { readFile, writeFile, listDirectory, grepFiles, findFiles } = toolsFor(root)

    for (const target of ['../work2/secret.txt', path.join(sibling, 'secret.txt')]) {
      await expect(readFile.execute({ path: target }, {})).rejects.toThrow(
        tr('tool_result.file.path_outside', { path: target }),
      )
      await expect(writeFile.execute({ path: target, content: 'x' }, {})).rejects.toThrow(
        tr('tool_result.file.path_outside', { path: target }),
      )
    }
    await expect(writeFile.execute({ path: '../work2/new.txt', content: 'x' }, {})).rejects.toThrow(
      OUTSIDE,
    )
    await expect(listDirectory.execute({ path: '../work2' }, {})).rejects.toThrow(OUTSIDE)
    await expect(grepFiles.execute({ pattern: 'secret', path: '../work2' }, {})).rejects.toThrow(
      OUTSIDE,
    )
    await expect(findFiles.execute({ pattern: '*', root: '../work2' }, {})).rejects.toThrow(OUTSIDE)
    expect(readFileSync(path.join(sibling, 'secret.txt'), 'utf8')).toBe('top-secret')
    expect(readdirSync(sibling)).toEqual(['secret.txt'])
  })

  it('resolves symlinks so a link inside the workspace cannot reach outside it', async () => {
    const base = tempDir('symlink')
    const root = path.join(base, 'work')
    const outside = path.join(base, 'outside')
    mkdirSync(root)
    mkdirSync(outside)
    writeFileSync(path.join(outside, 'secret.txt'), 'needle top-secret', 'utf8')
    writeFileSync(path.join(outside, 'listed.txt'), '', 'utf8')
    symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    // Creating a file symlink needs a privilege on Windows; skip that half when refused.
    let fileLinkCreated = true
    try {
      symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link-file.txt'), 'file')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
      fileLinkCreated = false
    }
    const { readFile, writeFile, findFiles, grepFiles } = toolsFor(root)

    await expect(readFile.execute({ path: 'link/secret.txt' }, {})).rejects.toThrow(
      tr('tool_result.file.path_outside', { path: 'link/secret.txt' }),
    )
    if (fileLinkCreated) {
      await expect(readFile.execute({ path: 'link-file.txt' }, {})).rejects.toThrow(
        tr('tool_result.file.path_outside', { path: 'link-file.txt' }),
      )
    }
    // Writing a new file through the link is refused as well.
    await expect(writeFile.execute({ path: 'link/new.txt', content: 'x' }, {})).rejects.toThrow(
      tr('tool_result.file.path_outside', { path: 'link/new.txt' }),
    )
    expect(readdirSync(outside)).toEqual(['listed.txt', 'secret.txt'])

    // Directory walks never follow links out of the workspace.
    expect(text(await findFiles.execute({ pattern: '*.txt' }, {}))).not.toContain('secret.txt')
    expect(text(await grepFiles.execute({ pattern: 'needle' }, {}))).not.toContain('top-secret')
  })

  it('allows a symlink that stays inside the workspace', async () => {
    const root = tempDir('symlink-ok')
    mkdirSync(path.join(root, 'real'))
    writeFileSync(path.join(root, 'real', 'a.txt'), 'inner needle', 'utf8')
    symlinkSync(
      path.join(root, 'real'),
      path.join(root, 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const { readFile, grepFiles } = toolsFor(root)

    expect(text(await readFile.execute({ path: 'alias/a.txt' }, {}))).toBe('inner needle')
    // The link target is a directory, so walks list the file under its real name.
    expect(text(await grepFiles.execute({ pattern: 'needle' }, {}))).toContain(
      'real/a.txt:1> inner needle',
    )
  })

  it.runIf(process.platform === 'win32')(
    'accepts a workspace path whose drive letter is lowercase on Windows',
    async () => {
      const root = tempDir('drive')
      writeFileSync(path.join(root, 'hello.txt'), 'from-ts-tool', 'utf8')
      const lowerDrive = root.replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())
      expect(lowerDrive).not.toBe(root)
      const { readFile, writeFile, listDirectory } = toolsFor(root)

      expect(text(await readFile.execute({ path: path.join(lowerDrive, 'hello.txt') }, {}))).toBe(
        'from-ts-tool',
      )
      await writeFile.execute(
        { path: path.join(lowerDrive, 'sub', 'new.txt'), content: 'made' },
        {},
      )
      expect(readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8')).toBe('made')
      expect(text(await listDirectory.execute({ path: lowerDrive }, {}))).toContain('hello.txt')

      // A different directory is still rejected.
      await expect(
        readFile.execute({ path: path.join(lowerDrive, '..', 'nope.txt') }, {}),
      ).rejects.toThrow(OUTSIDE)
    },
  )

  it('grants read and write access to extra roots such as the data directory', async () => {
    const base = tempDir('extra')
    const root = path.join(base, 'work')
    const dataDir = path.join(base, 'data')
    const other = path.join(base, 'other')
    mkdirSync(root)
    mkdirSync(dataDir)
    mkdirSync(other)
    writeFileSync(path.join(dataDir, 'shot.png'), 'png-bytes', 'utf8')
    writeFileSync(path.join(other, 'private.txt'), 'private', 'utf8')
    const { readFile, writeFile, listDirectory, findFiles } = toolsFor(root, {
      extraRoots: [dataDir],
    })

    expect(text(await readFile.execute({ path: path.join(dataDir, 'shot.png') }, {}))).toBe(
      'png-bytes',
    )
    await writeFile.execute({ path: path.join(dataDir, 'notes', 'n.md'), content: 'ok' }, {})
    expect(readFileSync(path.join(dataDir, 'notes', 'n.md'), 'utf8')).toBe('ok')
    expect(text(await listDirectory.execute({ path: dataDir }, {}))).toContain('shot.png')
    expect(text(await findFiles.execute({ pattern: '*.png', root: dataDir }, {}))).toContain(
      'shot.png',
    )

    // Relative paths still resolve against the workspace, not against the extra roots.
    await writeFile.execute({ path: 'shot.png', content: 'in-workspace' }, {})
    expect(readFileSync(path.join(root, 'shot.png'), 'utf8')).toBe('in-workspace')
    expect(readFileSync(path.join(dataDir, 'shot.png'), 'utf8')).toBe('png-bytes')

    // Anything else outside the workspace stays off limits.
    await expect(readFile.execute({ path: path.join(other, 'private.txt') }, {})).rejects.toThrow(
      tr('tool_result.file.path_outside', { path: path.join(other, 'private.txt') }),
    )
    await expect(
      readFile.execute({ path: path.join(base, 'other', 'private.txt') }, {}),
    ).rejects.toThrow(OUTSIDE)
  })
})
