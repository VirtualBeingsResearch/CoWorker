import { createHash, hash } from 'node:crypto'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'

const manifestFile = 'coworker-runtime.json'
const selfLink = 'node_modules/.pnpm/node_modules/@coworker/server'
const pnpmMetadata = new Set(['node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml'])

function inside(root, absolute) {
  const relative = path.relative(root, absolute)
  return relative !== '' && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'
}

export async function copyRuntime(deployed, destination, workspaceServer) {
  const source = await realpath(deployed)
  const workspaceServerPath = await realpath(workspaceServer)
  const digest = createHash('sha256')
  const links = []
  const physicalEntries = new Map()
  const addDigestEntry = (entry) => digest.update(`${JSON.stringify(entry)}\n`)

  async function copyDirectory(relativeDir) {
    const absoluteDir = path.join(source, relativeDir)
    await mkdir(path.join(destination, relativeDir))
    for (const name of (await readdir(absoluteDir)).sort()) {
      if (/[\\:]/.test(name)) throw new Error(`Invalid CoWorker runtime path component: ${name}`)
      const relative = relativeDir ? `${relativeDir}/${name}` : name
      const absolute = path.join(absoluteDir, name)
      const entry = await lstat(absolute)
      if (relative === manifestFile)
        throw new Error(`CoWorker deployment already has ${manifestFile}`)
      // pnpm's metadata and generated bin shims contain installation paths. The Workbench
      // invokes dist/cli.js with Node, and the package graph resolves without either.
      if (entry.isFile() && (pnpmMetadata.has(relative) || name === '.npmignore')) continue
      if (
        entry.isDirectory() &&
        name === '.bin' &&
        path.posix.basename(relativeDir) === 'node_modules'
      )
        continue
      if (entry.isSymbolicLink()) {
        const declared = path.resolve(absoluteDir, await readlink(absolute))
        const resolved = await realpath(absolute)
        // deploy can hoist its own workspace importer, even though the server is the
        // runtime root. It has no consumers in the production workspace packages.
        if (relative === selfLink && path.relative(workspaceServerPath, resolved) === '') continue
        if (!inside(source, declared) || !inside(source, resolved)) {
          throw new Error(`CoWorker runtime link escapes the deployment: ${relative}`)
        }
        const target = path.relative(source, resolved).split(path.sep).join('/')
        const targetEntry = await lstat(resolved)
        const type = targetEntry.isDirectory() ? 'directory' : targetEntry.isFile() ? 'file' : null
        if (!type) throw new Error(`Unsupported CoWorker runtime link target: ${relative}`)
        links.push({ path: relative, target, type })
      } else if (entry.isDirectory()) {
        physicalEntries.set(relative, 'directory')
        await copyDirectory(relative)
      } else if (entry.isFile()) {
        const output = path.join(destination, relative)
        await copyFile(absolute, output)
        physicalEntries.set(relative, 'file')
        addDigestEntry(['file', relative, hash('sha256', await readFile(output))])
      } else {
        throw new Error(`Unsupported CoWorker runtime entry: ${relative}`)
      }
    }
  }

  await copyDirectory('')
  links.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const link of links) {
    if (physicalEntries.get(link.target) !== link.type) {
      throw new Error(`CoWorker runtime link target was not copied: ${link.path}`)
    }
    addDigestEntry(['link', link])
  }
  const manifest = { version: 1, id: digest.digest('hex'), links }
  await writeFile(path.join(destination, manifestFile), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: 'wx',
  })
}
