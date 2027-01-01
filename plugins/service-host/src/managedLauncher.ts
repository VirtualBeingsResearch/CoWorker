// This entry point only runs as a supervised child, with an IPC channel to its owner.
import { spawn, execFileSync } from 'node:child_process'

const command = process.argv[2]
if (!command || !process.send) process.exit(1)
const child = spawn(command, {
  shell: true,
  env: process.env,
  windowsHide: true,
  stdio: ['ignore', 'inherit', 'inherit'],
})
let stopping = false
function stopTree() {
  if (stopping) return
  stopping = true
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(process.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch {
      child.kill('SIGKILL')
    }
  } else {
    try {
      process.kill(-process.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
  process.exit(1)
}
process.once('disconnect', stopTree)
process.once('SIGTERM', stopTree)
child.once('error', () => process.exit(1))
child.once('exit', (code) => {
  process.exit(code ?? 1)
})
