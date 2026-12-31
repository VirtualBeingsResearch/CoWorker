import { readFile } from 'node:fs/promises'

const adminCss = new URL('../../src/admin/admin.module.css', import.meta.url)

export async function readImportedStyles(source) {
  const text = await readFile(source, 'utf8')
  const imports = text.matchAll(/^import ['"](\.\/[^'"\n]+\.css)['"];?$/gm)
  const modules = await Promise.all(
    Array.from(imports, ([, relativePath]) => readFile(new URL(relativePath, source), 'utf8')),
  )
  return modules.join('\n')
}

export function readAdminStyles() {
  return readFile(adminCss, 'utf8')
}
