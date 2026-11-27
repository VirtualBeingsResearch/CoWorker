/**
 * 清理 data/ 目录下运行时生成的附属文件。
 *
 * 用法:
 *   pnpm run cleanup                        # 交互式菜单
 *   pnpm run cleanup -- status              # 查看待清理文件
 *   pnpm run cleanup -- backup              # 备份到 data/_backups/<timestamp>/
 *   pnpm run cleanup -- delete              # 删除运行时文件（自动恢复目录结构）
 *   pnpm run cleanup -- backup-delete --yes # 先备份再删除
 *   pnpm run cleanup -- restore             # 从备份恢复（交互选择）
 *   pnpm run cleanup -- restore --from <ts> # 从指定备份恢复
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export type CleanupAction = 'status' | 'backup' | 'delete' | 'backup-delete' | 'restore'

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function collectTargets(
  dataDir: string,
  backupsDir = path.join(dataDir, '_backups'),
): string[] {
  if (!existsSync(dataDir)) return []
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (isInside(full, backupsDir)) continue
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        out.push(full)
      }
    }
  }
  walk(dataDir)
  return out.sort()
}

export function humanSize(bytes: number): string {
  let value = bytes
  for (const unit of ['B', 'KB', 'MB', 'GB']) {
    if (value < 1024) return `${value.toFixed(1)} ${unit}`
    value = Math.floor(value / 1024)
  }
  return `${value.toFixed(1)} TB`
}

function formatTimestamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

export function formatStatusReport(targets: string[], dataDir: string): string {
  if (targets.length === 0) return '没有找到需要清理的文件。'
  const total = targets.reduce((sum, p) => sum + statSync(p).size, 0)
  const byDir = new Map<string, string[]>()
  for (const p of targets) {
    const rel = path.relative(dataDir, p)
    const parts = rel.split(path.sep)
    const key = parts.length > 1 ? parts[0]! : '(根目录)'
    const bucket = byDir.get(key) ?? []
    bucket.push(p)
    byDir.set(key, bucket)
  }
  const lines: string[] = [`共 ${targets.length} 个文件，合计 ${humanSize(total)}`, '']
  for (const [dirName, files] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const dirSize = files.reduce((sum, f) => sum + statSync(f).size, 0)
    lines.push(`  ${dirName}/  (${files.length} 个文件，${humanSize(dirSize)})`)
    for (const f of files.slice(0, 5)) {
      lines.push(`    ${path.relative(dataDir, f)}`)
    }
    if (files.length > 5) {
      lines.push(`    ... 还有 ${files.length - 5} 个`)
    }
  }
  return lines.join('\n')
}

export function doBackup(
  targets: string[],
  dataDir: string,
  backupsDir: string,
  timestamp: string,
): string {
  const destRoot = path.join(backupsDir, timestamp)
  console.log(`备份到 data/_backups/${timestamp}/ ...`)
  for (const src of targets) {
    const dst = path.join(destRoot, path.relative(dataDir, src))
    mkdirSync(path.dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }
  const total = targets.reduce((sum, p) => sum + statSync(p).size, 0)
  console.log(`已备份 ${targets.length} 个文件（${humanSize(total)}）`)
  return destRoot
}

export function doDelete(
  targets: string[],
  dataDir: string,
  backupsDir: string,
  options: { root?: string; restoreGit?: boolean } = {},
): void {
  console.log(`删除 ${targets.length} 个文件 ...`)
  for (const p of targets) {
    rmSync(p, { force: true })
  }

  // Prune empty directories bottom-up
  const dirs: string[] = []
  const walkDirs = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory() && !isInside(full, backupsDir)) {
        walkDirs(full)
        dirs.push(full)
      }
    }
  }
  walkDirs(dataDir)
  for (const d of dirs) {
    try {
      rmdirSync(d)
    } catch {
      // non-empty
    }
  }

  if (options.restoreGit !== false) {
    console.log('恢复目录结构 ...')
    try {
      execFileSync('git', ['restore', 'data/'], {
        cwd: options.root ?? ROOT,
        stdio: 'pipe',
        windowsHide: true,
      })
      console.log('完成。')
    } catch (err) {
      console.log(
        `git restore 跳过或失败，如有需要请手动运行 \`git restore data/\`: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}

export function listBackups(backupsDir: string): string[] {
  if (!existsSync(backupsDir)) return []
  return readdirSync(backupsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(backupsDir, d.name))
    .sort()
}

function collectAllFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectAllFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out.sort()
}

export function doRestore(
  backupDir: string,
  dataDir: string,
  backupsDir: string,
  targets: string[],
  options: { skipConfirm?: boolean; preBackupTimestamp?: string } = {},
): number {
  if (targets.length > 0 && !options.skipConfirm) {
    // caller handles confirmation before calling if interactive
  }
  const srcFiles = collectAllFiles(backupDir)
  console.log(`从 ${path.basename(backupDir)} 恢复 ${srcFiles.length} 个文件 ...`)
  for (const src of srcFiles) {
    const dst = path.join(dataDir, path.relative(backupDir, src))
    mkdirSync(path.dirname(dst), { recursive: true })
    copyFileSync(src, dst)
  }
  void backupsDir
  console.log('恢复完成。')
  return srcFiles.length
}

async function promptConfirm(rl: readline.Interface, prompt: string): Promise<boolean> {
  const ans = (await rl.question(`${prompt} [y/N] `)).trim().toLowerCase()
  return ans === 'y' || ans === 'yes'
}

export async function runCleanup(
  options: {
    action?: CleanupAction
    yes?: boolean
    backupName?: string
    dataDir?: string
    root?: string
    restoreGit?: boolean
  } = {},
): Promise<number> {
  const root = options.root ?? ROOT
  const dataDir = options.dataDir ?? path.join(root, 'data')
  const backupsDir = path.join(dataDir, '_backups')
  const targets = collectTargets(dataDir, backupsDir)
  const timestamp = formatTimestamp()
  const skipConfirm = Boolean(options.yes)

  const rl =
    !options.action || !skipConfirm
      ? readline.createInterface({ input: process.stdin, output: process.stdout })
      : null

  try {
    let action = options.action
    if (!action) {
      console.log('data/ 目录清理工具\n')
      console.log(formatStatusReport(targets, dataDir))
      console.log('\n请选择操作:')
      console.log('  1. status        — 查看待清理文件')
      console.log('  2. backup        — 备份到 data/_backups/<timestamp>/')
      console.log('  3. delete        — 删除运行时文件')
      console.log('  4. backup-delete — 先备份再删除')
      console.log('  5. restore       — 从备份恢复')
      console.log('  0. 退出\n')
      const choice = (await rl!.question('请输入选项 [0-5]: ')).trim()
      const map: Record<string, CleanupAction> = {
        '1': 'status',
        '2': 'backup',
        '3': 'delete',
        '4': 'backup-delete',
        '5': 'restore',
      }
      action = map[choice]
      if (!action) {
        console.log('已退出。')
        return 0
      }
    } else if (action !== 'status' && action !== 'restore') {
      console.log(formatStatusReport(targets, dataDir))
      console.log('')
    }

    if (action === 'status') {
      console.log(formatStatusReport(targets, dataDir))
      return 0
    }
    if (action === 'backup') {
      if (targets.length === 0) {
        console.log('没有找到需要备份的文件。')
        return 0
      }
      if (!skipConfirm && !(await promptConfirm(rl!, '确认备份？'))) {
        console.log('已取消。')
        return 0
      }
      doBackup(targets, dataDir, backupsDir, timestamp)
      return 0
    }
    if (action === 'delete') {
      if (targets.length === 0) {
        console.log('没有找到需要清理的文件，无需操作。')
        return 0
      }
      if (!skipConfirm && !(await promptConfirm(rl!, '确认删除？'))) {
        console.log('已取消。')
        return 0
      }
      doDelete(targets, dataDir, backupsDir, { root, restoreGit: options.restoreGit })
      return 0
    }
    if (action === 'backup-delete') {
      if (targets.length === 0) {
        console.log('没有找到需要清理的文件，无需操作。')
        return 0
      }
      if (!skipConfirm && !(await promptConfirm(rl!, '确认先备份再删除？'))) {
        console.log('已取消。')
        return 0
      }
      doBackup(targets, dataDir, backupsDir, timestamp)
      doDelete(targets, dataDir, backupsDir, { root, restoreGit: options.restoreGit })
      return 0
    }
    if (action === 'restore') {
      let backupDir: string | undefined
      if (options.backupName) {
        backupDir = path.join(backupsDir, options.backupName)
        if (!existsSync(backupDir)) {
          console.error(`备份不存在：${options.backupName}`)
          return 1
        }
      } else {
        const backups = listBackups(backupsDir)
        if (backups.length === 0) {
          console.log('没有找到备份。')
          return 0
        }
        console.log('可用备份：\n')
        backups.forEach((b, idx) => {
          const files = collectAllFiles(b)
          const total = files.reduce((s, f) => s + statSync(f).size, 0)
          console.log(
            `  ${idx + 1}. ${path.basename(b)}  (${files.length} 个文件，${humanSize(total)})`,
          )
        })
        const raw = (await rl!.question(`\n请选择备份 [1-${backups.length}，0 取消]: `)).trim()
        const idx = Number.parseInt(raw, 10) - 1
        if (raw === '0' || !raw || !Number.isInteger(idx) || idx < 0 || idx >= backups.length) {
          console.log('已取消。')
          return 0
        }
        backupDir = backups[idx]!
      }
      if (
        !skipConfirm &&
        !(await promptConfirm(rl!, `确认从 ${path.basename(backupDir)} 恢复？`))
      ) {
        console.log('已取消。')
        return 0
      }
      if (
        targets.length > 0 &&
        !skipConfirm &&
        (await promptConfirm(rl!, '是否先备份当前内容？'))
      ) {
        doBackup(targets, dataDir, backupsDir, timestamp)
      }
      doRestore(backupDir, dataDir, backupsDir, targets, { skipConfirm })
      return 0
    }
    return 0
  } finally {
    rl?.close()
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const validActions = new Set<CleanupAction>([
    'status',
    'backup',
    'delete',
    'backup-delete',
    'restore',
  ])
  let action: CleanupAction | undefined
  let yes = false
  let backupName: string | undefined

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--yes' || arg === '-y') {
      yes = true
    } else if (arg === '--from') {
      backupName = argv[++i]
    } else if (arg.startsWith('--from=')) {
      backupName = arg.slice('--from='.length)
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: tsx scripts/cleanup.ts [status|backup|delete|backup-delete|restore] [--yes|-y] [--from TIMESTAMP]',
      )
      return 0
    } else if (validActions.has(arg as CleanupAction) && !action) {
      action = arg as CleanupAction
    } else {
      console.error(`Invalid argument: ${arg}`)
      return 2
    }
  }
  return await runCleanup({ action, yes, backupName })
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  void main().then((code) => {
    process.exitCode = code
  })
}
