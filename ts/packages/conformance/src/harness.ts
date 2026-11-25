import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type ConformanceTarget = 'python' | 'ts'

export interface ConformanceServerHandle {
  target: ConformanceTarget
  baseUrl: string
  dataDir: string
  stop: () => Promise<void>
}

async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (!addr || typeof addr === 'string') {
        srv.close()
        reject(new Error('Failed to allocate ephemeral port'))
        return
      }
      const { port } = addr
      srv.close(() => resolve(port))
    })
  })
}

async function waitForReady(baseUrl: string, proc: ChildProcess, stderrChunks: string[]): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Conformance target exited early (code=${proc.exitCode}):\n${stderrChunks.join('')}`,
      )
    }
    try {
      const res = await fetch(`${baseUrl}/status`, { signal: AbortSignal.timeout(1000) })
      if (res.status === 200) return
    } catch {
      // Server not listening yet
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${baseUrl}/status:\n${stderrChunks.join('')}`)
}

const PYTHON_HARNESS_SCRIPT = `
import os, sys
from pathlib import Path
from types import SimpleNamespace
import uvicorn
from coworker.api.app import app
from coworker.api.routes import setup as setup_routes
from coworker.brain.brain import Brain
from coworker.brain.base import BaseLLMProvider
from coworker.core.types import LLMResponse

class _MockProvider(BaseLLMProvider):
    provider_type = "mock"
    def __init__(self):
        super().__init__(name="mock")
        self._current_model = "mock-model"
    async def complete(self, messages, system="", tools=None, model=None, **kwargs):
        return LLMResponse(content="ok", tool_calls=[], stop_reason="end_turn", model=model or "mock-model", usage={}, provider="mock")
    def set_model(self, model_id):
        self._current_model = model_id
    def list_models(self):
        return ["mock-model", "mock-model-v2"]
    def supports_tool_use(self, model=None):
        return True
    def supports_vision(self, model=None):
        return False

class _FakeChannels:
    def ensure_inbound_allowed(self, participant_id, source=""):
        return None
    def record_inbound_duplicate(self, participant_id, source=""):
        return None
    async def receive_raw(self, envelope):
        return None

class _FakeInbox:
    async def push(self, event, wake=True):
        return "evt-1"

brain = Brain("mock", "mock-model")
brain.register_provider(_MockProvider())

agent = SimpleNamespace(
    state=SimpleNamespace(
        is_running=True,
        is_sleeping=False,
        current_provider="mock",
        current_model="mock-model",
        cycle_count=0,
        setup_mode=False,
    ),
    _identity=SimpleNamespace(name="", persona=""),
    _short_term=SimpleNamespace(earliest_timestamp=None, backfill_progress={"running": False, "done": 0, "total": 0}),
    _snapshot_path=None,
)

data_dir = Path(os.environ["COWORKER_DATA_DIR"])
token = os.environ.get("API__COMMUNICATION_TOKEN", "")
setup_routes(
    _FakeInbox(),
    agent,
    brain,
    model_config_path=data_dir / "model_runtime_config.json",
    communication_token=token,
    communication_token_explicit=bool(token),
    channels=_FakeChannels(),
)

uvicorn.run(app, host="127.0.0.1", port=int(os.environ["API__PORT"]), log_level="warning")
`

export async function startConformanceServer(options: {
  target: ConformanceTarget
  communicationToken?: string
}): Promise<ConformanceServerHandle> {
  const port = await allocatePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const dataDir = mkdtempSync(path.join(os.tmpdir(), `coworker-conf-${options.target}-`))
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COWORKER_IGNORE_DOTENV: '1',
    COWORKER_DATA_DIR: dataDir,
    COWORKER_PROFILE: 'desktop',
    COWORKER_ENABLE_MOCK_PROVIDER: '1',
    API__HOST: '127.0.0.1',
    API__PORT: String(port),
    API__COMMUNICATION_TOKEN: options.communicationToken ?? '',
  }

  let proc: ChildProcess
  if (options.target === 'python') {
    proc = spawn('uv', ['run', '--frozen', 'python', '-c', PYTHON_HARNESS_SCRIPT], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } else {
    const cliDist = path.join(repoRoot, 'ts', 'packages', 'server', 'dist', 'cli.js')
    proc = spawn(process.execPath, [cliDist, '--profile', 'desktop', '--host', '127.0.0.1', '--port', String(port)], {
      cwd: path.join(repoRoot, 'ts'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  const stderrChunks: string[] = []
  proc.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')))

  try {
    await waitForReady(baseUrl, proc, stderrChunks)
  } catch (err) {
    proc.kill()
    rmSync(dataDir, { recursive: true, force: true })
    throw err
  }

  return {
    target: options.target,
    baseUrl,
    dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        proc.kill()
        await new Promise((r) => setTimeout(r, 200))
      }
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}
