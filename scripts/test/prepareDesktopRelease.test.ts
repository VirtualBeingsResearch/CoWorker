import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { prepareReleaseAssets, ReleaseAssetError } from '../prepare_desktop_release.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-prep-rel-'))
  tempDirs.push(dir)
  return dir
}

function writeAsset(root: string, rel: string, data: string): string {
  const full = path.join(root, rel)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, data, 'utf8')
  return full
}

function createArtifactTree(root: string): void {
  const files: Record<string, string> = {
    'coworker-desktop-windows/target/nsis/CoWorker Desktop_0.3.2_x64-setup.exe': 'exe',
    'coworker-desktop-windows/target/nsis/CoWorker Desktop_0.3.2_x64-setup.exe.sig': 'exe-sig',
    'coworker-desktop-macos-arm64/target/dmg/CoWorker Desktop_0.3.2_aarch64.dmg': 'arm-dmg',
    'coworker-desktop-macos-arm64/target/macos/CoWorker Desktop.app.tar.gz': 'arm-upd',
    'coworker-desktop-macos-arm64/target/macos/CoWorker Desktop.app.tar.gz.sig': 'arm-sig',
    'coworker-desktop-macos-x86_64/target/dmg/CoWorker Desktop_0.3.2_x64.dmg': 'x64-dmg',
    'coworker-desktop-macos-x86_64/target/macos/CoWorker Desktop.app.tar.gz': 'x64-upd',
    'coworker-desktop-macos-x86_64/target/macos/CoWorker Desktop.app.tar.gz.sig': 'x64-sig',
    'coworker-desktop-linux/target/appimage/CoWorker Desktop_0.3.2_amd64.AppImage': 'appimage',
    'coworker-desktop-linux/target/appimage/CoWorker Desktop_0.3.2_amd64.AppImage.sig': 'appimg-sig',
    'coworker-desktop-linux/target/deb/CoWorker Desktop_0.3.2_amd64.deb': 'deb',
  }
  for (const [rel, body] of Object.entries(files)) {
    writeAsset(root, rel, body)
  }
}

describe('scripts/prepare_desktop_release.ts', () => {
  it('normalizes names for all 11 release assets and generates SHA256SUMS.txt', () => {
    const tmp = makeTmpDir()
    const artifactsDir = path.join(tmp, 'artifacts')
    const outputDir = path.join(tmp, 'release')
    createArtifactTree(artifactsDir)

    const staged = prepareReleaseAssets('0.3.2', artifactsDir, outputDir)
    const names = staged.map((p) => path.basename(p))
    expect(new Set(names)).toEqual(
      new Set([
        'CoWorker.Desktop_0.3.2_x64-setup.exe',
        'CoWorker.Desktop_0.3.2_x64-setup.exe.sig',
        'CoWorker.Desktop_0.3.2_aarch64.dmg',
        'CoWorker.Desktop_0.3.2_aarch64.app.tar.gz',
        'CoWorker.Desktop_0.3.2_aarch64.app.tar.gz.sig',
        'CoWorker.Desktop_0.3.2_x64.dmg',
        'CoWorker.Desktop_0.3.2_x64.app.tar.gz',
        'CoWorker.Desktop_0.3.2_x64.app.tar.gz.sig',
        'CoWorker.Desktop_0.3.2_amd64.AppImage',
        'CoWorker.Desktop_0.3.2_amd64.AppImage.sig',
        'CoWorker.Desktop_0.3.2_amd64.deb',
        'SHA256SUMS.txt',
      ]),
    )

    const lines = readFileSync(path.join(outputDir, 'SHA256SUMS.txt'), 'utf8')
      .trim()
      .split('\n')
    expect(lines).toHaveLength(11)
    for (const line of lines) {
      const [digest, filename] = line.split('  ')
      const expected = createHash('sha256')
        .update(readFileSync(path.join(outputDir, filename!)))
        .digest('hex')
      expect(digest).toBe(expected)
    }
  })

  it('rejects missing signatures, duplicate candidates, empty files, and bad versions', () => {
    const tmp = makeTmpDir()
    const artifactsDir = path.join(tmp, 'artifacts')
    createArtifactTree(artifactsDir)
    rmSync(
      path.join(
        artifactsDir,
        'coworker-desktop-linux/target/appimage/CoWorker Desktop_0.3.2_amd64.AppImage.sig',
      ),
    )
    expect(() => prepareReleaseAssets('0.3.2', artifactsDir, path.join(tmp, 'out1'))).toThrow(
      /expected exactly one \.AppImage\.sig/,
    )

    const tmp2 = makeTmpDir()
    const a2 = path.join(tmp2, 'artifacts')
    createArtifactTree(a2)
    writeAsset(a2, 'coworker-desktop-windows/alt/dup.exe', 'dup')
    expect(() => prepareReleaseAssets('0.3.2', a2, path.join(tmp2, 'out2'))).toThrow(
      /expected exactly one \.exe/,
    )

    const tmp3 = makeTmpDir()
    const a3 = path.join(tmp3, 'artifacts')
    createArtifactTree(a3)
    writeAsset(a3, 'coworker-desktop-linux/target/deb/CoWorker Desktop_0.3.2_amd64.deb', '')
    expect(() => prepareReleaseAssets('0.3.2', a3, path.join(tmp3, 'out3'))).toThrow(
      /release asset is empty/,
    )

    for (const badVer of ['v0.3.2', '0.3.2+build.1', '0.3']) {
      expect(() =>
        prepareReleaseAssets(badVer, a3, path.join(tmp3, `out-${badVer}`)),
      ).toThrow(ReleaseAssetError)
    }
  })
})
