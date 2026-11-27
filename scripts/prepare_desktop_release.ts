import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
export const PRODUCT_NAME = 'CoWorker.Desktop'

export class ReleaseAssetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReleaseAssetError'
  }
}

export interface AssetSpec {
  readonly artifact: string
  readonly suffix: string
  readonly outputSuffix: string
}

export const ASSET_SPECS: readonly AssetSpec[] = [
  { artifact: 'coworker-desktop-windows', suffix: '.exe', outputSuffix: '_x64-setup.exe' },
  { artifact: 'coworker-desktop-windows', suffix: '.exe.sig', outputSuffix: '_x64-setup.exe.sig' },
  { artifact: 'coworker-desktop-macos-arm64', suffix: '.dmg', outputSuffix: '_aarch64.dmg' },
  {
    artifact: 'coworker-desktop-macos-arm64',
    suffix: '.tar.gz',
    outputSuffix: '_aarch64.app.tar.gz',
  },
  {
    artifact: 'coworker-desktop-macos-arm64',
    suffix: '.tar.gz.sig',
    outputSuffix: '_aarch64.app.tar.gz.sig',
  },
  { artifact: 'coworker-desktop-macos-x86_64', suffix: '.dmg', outputSuffix: '_x64.dmg' },
  {
    artifact: 'coworker-desktop-macos-x86_64',
    suffix: '.tar.gz',
    outputSuffix: '_x64.app.tar.gz',
  },
  {
    artifact: 'coworker-desktop-macos-x86_64',
    suffix: '.tar.gz.sig',
    outputSuffix: '_x64.app.tar.gz.sig',
  },
  { artifact: 'coworker-desktop-linux', suffix: '.AppImage', outputSuffix: '_amd64.AppImage' },
  {
    artifact: 'coworker-desktop-linux',
    suffix: '.AppImage.sig',
    outputSuffix: '_amd64.AppImage.sig',
  },
  { artifact: 'coworker-desktop-linux', suffix: '.deb', outputSuffix: '_amd64.deb' },
]

function matchesSuffix(filePath: string, suffix: string): boolean {
  const name = path.basename(filePath)
  return name.endsWith(suffix) && !name.endsWith(`${suffix}.sig`)
}

function walkRegularFiles(dir: string): string[] {
  const out: string[] = []
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      out.push(...walkRegularFiles(full))
    } else if (st.isFile()) {
      out.push(full)
    }
  }
  return out
}

function findAsset(artifactsDir: string, spec: AssetSpec): string {
  const artifactDir = path.join(artifactsDir, spec.artifact)
  if (!existsSync(artifactDir) || !statSync(artifactDir).isDirectory()) {
    throw new ReleaseAssetError(`missing artifact directory: ${spec.artifact}`)
  }
  const matches = walkRegularFiles(artifactDir).filter((p) => matchesSuffix(p, spec.suffix))
  if (matches.length !== 1) {
    const found =
      matches.length > 0
        ? matches.map((p) => path.relative(artifactsDir, p).replace(/\\/g, '/')).join(', ')
        : 'none'
    throw new ReleaseAssetError(
      `expected exactly one ${spec.suffix} file in ${spec.artifact}, found: ${found}`,
    )
  }
  const match = matches[0]!
  if (statSync(match).size === 0) {
    throw new ReleaseAssetError(
      `release asset is empty: ${path.relative(artifactsDir, match).replace(/\\/g, '/')}`,
    )
  }
  return match
}

function sha256Hex(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function prepareReleaseAssets(
  version: string,
  artifactsDir: string,
  outputDir: string,
): string[] {
  if (!VERSION_RE.test(version)) {
    throw new ReleaseAssetError(
      'version must match X.Y.Z or X.Y.Z-prerelease without build metadata',
    )
  }
  if (!existsSync(artifactsDir) || !statSync(artifactsDir).isDirectory()) {
    throw new ReleaseAssetError(`artifacts directory does not exist: ${artifactsDir}`)
  }
  if (existsSync(outputDir) && readdirSync(outputDir).length > 0) {
    throw new ReleaseAssetError(`output directory must be empty: ${outputDir}`)
  }
  mkdirSync(outputDir, { recursive: true })

  const staged: string[] = []
  for (const spec of ASSET_SPECS) {
    const source = findAsset(artifactsDir, spec)
    const destination = path.join(outputDir, `${PRODUCT_NAME}_${version}${spec.outputSuffix}`)
    copyFileSync(source, destination)
    staged.push(destination)
  }

  const checksumPath = path.join(outputDir, 'SHA256SUMS.txt')
  const sortedByPath = [...staged].sort((a, b) => a.localeCompare(b))
  const checksumLines = sortedByPath.map((p) => `${sha256Hex(p)}  ${path.basename(p)}`)
  writeFileSync(checksumPath, `${checksumLines.join('\n')}\n`, 'utf8')
  staged.push(checksumPath)
  return staged
}

function parseArgs(argv: string[]): { version: string; artifactsDir: string; outputDir: string } {
  let version = ''
  let artifactsDir = ''
  let outputDir = ''
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    const next = () => {
      const val = argv[i + 1]
      if (!val) throw new ReleaseAssetError(`missing value for ${arg}`)
      i += 1
      return val
    }
    if (arg === '--version') version = next()
    else if (arg.startsWith('--version=')) version = arg.slice('--version='.length)
    else if (arg === '--artifacts-dir') artifactsDir = next()
    else if (arg.startsWith('--artifacts-dir=')) artifactsDir = arg.slice('--artifacts-dir='.length)
    else if (arg === '--output-dir') outputDir = next()
    else if (arg.startsWith('--output-dir=')) outputDir = arg.slice('--output-dir='.length)
    else throw new ReleaseAssetError(`unknown argument: ${arg}`)
  }
  if (!version || !artifactsDir || !outputDir) {
    throw new ReleaseAssetError(
      'usage: tsx scripts/prepare_desktop_release.ts --version <semver> --artifacts-dir <dir> --output-dir <dir>',
    )
  }
  return { version, artifactsDir, outputDir }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  try {
    const args = parseArgs(argv)
    const staged = prepareReleaseAssets(args.version, args.artifactsDir, args.outputDir)
    for (const filePath of staged) {
      console.log(filePath)
    }
    return 0
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    return 1
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
