import { readFile } from 'node:fs/promises';

const entry = new URL('../../src/admin/admin.css', import.meta.url);

// Vite inlines the Care Station's local stylesheet imports in cascade order.
export async function readAdminStyles() {
  const manifest = await readFile(entry, 'utf8');
  const imports = manifest.matchAll(/^@import '\.\/(styles\/[a-z-]+\.css)';$/gm);
  const modules = await Promise.all(Array.from(imports, ([, relativePath]) =>
    readFile(new URL(relativePath, entry), 'utf8'),
  ));
  return modules.join('\n');
}
