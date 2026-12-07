import { expect, it, vi } from 'vitest'
import { extensionLocale } from '../src/client/extensionLocale.js'
import {
  createWorkbenchApi,
  instanceSettingsPatch,
  reconcileRemoteCredential,
} from '../src/client/workbench/api.js'
import { createStatusReader } from '../src/client/workbench/statusReader.js'
import type { WorkbenchStatus } from '../src/host/workbench/contracts.js'

const signal = new AbortController().signal
const instanceId = '3bcabc4d-1eba-41d1-8db9-ff2f4d076a0d'
const status: WorkbenchStatus = {
  local: { configured: false, state: 'stopped', pairing: 'idle' },
  llmAvailable: false,
  instances: [
    {
      id: instanceId,
      name: 'Second',
      kind: 'local',
      local: {
        configured: true,
        state: 'stopped',
        pairing: 'idle',
        entrySource: 'bundled',
        resolvedEntryPoint: '/runtime/dist/cli.js',
      },
    },
  ],
}

it.each(['success', 'error'] as const)(
  'ignores a stale poll %s after a manual refresh',
  async (outcome) => {
    const poll = Promise.withResolvers<WorkbenchStatus>()
    const refreshed = Promise.withResolvers<WorkbenchStatus>()
    const read = vi.fn().mockReturnValueOnce(poll.promise).mockReturnValueOnce(refreshed.promise)
    const publish = vi.fn()
    const reportError = vi.fn()
    const refresh = createStatusReader(signal, read, publish, reportError)
    const pendingPoll = refresh()
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(1)
    expect(refresh()).toBe(pendingPoll)
    const finished = vi.fn()
    const request = refresh(true).then(finished)
    if (outcome === 'success') poll.resolve(status)
    else poll.reject(new Error('Superseded read'))
    await Promise.resolve()
    expect(read).toHaveBeenCalledTimes(2)
    expect(publish).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
    expect(finished).not.toHaveBeenCalled()
    const updated = { ...status, llmAvailable: true }
    refreshed.resolve(updated)
    await request
    expect(publish.mock.calls).toEqual([[updated]])
  },
)

it('reports an error from the fresh read and can recover on the next refresh', async () => {
  const error = new Error('Unavailable')
  const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(status)
  const publish = vi.fn()
  const reportError = vi.fn()
  const refresh = createStatusReader(signal, read, publish, reportError)
  await refresh(true)
  expect(reportError.mock.calls).toEqual([[error]])
  expect(publish).not.toHaveBeenCalled()
  await refresh()
  expect(publish.mock.calls).toEqual([[status]])
})

it('targets each instance operation explicitly', async () => {
  const call = vi.fn(async () => status)
  const api = createWorkbenchApi(call)
  await api.addInstance({ kind: 'local', name: 'Second' }, signal)
  await api.updateInstance(instanceId, { entryPoint: null }, signal)
  await api.start({ adminToken: 'test-token' }, signal, instanceId)
  await api.stop(signal, instanceId)
  await api.pair('local', signal, instanceId)
  await api.enableCommands(signal, instanceId)
  await api.reviewCommand('review-id', 'decline', signal, instanceId)
  await api.disableCommands(signal, instanceId)
  await api.removeInstance(instanceId, signal)
  expect(call.mock.calls).toEqual([
    ['workbench.addInstance', { kind: 'local', name: 'Second' }, signal],
    ['workbench.updateInstance', { instanceId, entryPoint: null }, signal],
    ['workbench.start', { instanceId, adminToken: 'test-token' }, signal],
    ['workbench.stop', { instanceId }, signal],
    ['workbench.pair', { instanceId, target: 'local' }, signal],
    ['workbench.enableCommands', { instanceId }, signal],
    ['workbench.reviewCommand', { instanceId, id: 'review-id', decision: 'decline' }, signal],
    ['workbench.disableCommands', { instanceId }, signal],
    ['workbench.removeInstance', { instanceId }, signal],
  ])
})

it('saves only edited settings after another client updates the instance', async () => {
  const call = vi.fn(async () => status)
  const api = createWorkbenchApi(call)
  const latest = { name: 'Updated elsewhere', entryPoint: '/new/cli.js' }
  await api.updateInstance(instanceId, instanceSettingsPatch(latest, { name: ' Renamed ' }), signal)
  await api.updateInstance(instanceId, instanceSettingsPatch(latest, { entryPoint: ' ' }), signal)
  expect(call.mock.calls).toEqual([
    ['workbench.updateInstance', { instanceId, name: 'Renamed' }, signal],
    ['workbench.updateInstance', { instanceId, entryPoint: null }, signal],
  ])
  expect(instanceSettingsPatch(latest, {})).toEqual({})
  expect(instanceSettingsPatch(latest, { name: ' Updated elsewhere ' })).toEqual({})
  expect(instanceSettingsPatch({ name: 'Remote' }, { entryPoint: '/ignored/cli.js' })).toEqual({})
})

it('preserves an in-memory token draft across a failed binding read only for the same connection', () => {
  const draft = {
    origin: 'https://coworker.example.test',
    nodeId: 'im_fixture',
    token: 'test-draft',
  }
  const unavailable = { unavailable: true, origin: undefined, nodeId: undefined }
  const recovered = reconcileRemoteCredential(draft, unavailable)
  expect(recovered).toBe(draft)
  const known = { unavailable: false, origin: draft.origin, nodeId: draft.nodeId }
  expect(reconcileRemoteCredential(recovered, known)).toBe(draft)
  expect(reconcileRemoteCredential(recovered, { ...known, nodeId: 'im_other' })).toBeUndefined()
  expect(
    reconcileRemoteCredential(recovered, { ...known, origin: 'https://other.example.test' }),
  ).toBeUndefined()
  const disconnected = { ...unavailable, unavailable: false }
  expect(reconcileRemoteCredential(recovered, disconnected)).toBeUndefined()
  const firstConnect = { origin: undefined, nodeId: undefined, token: 'test-first-connect' }
  expect(
    reconcileRemoteCredential(reconcileRemoteCredential(firstConnect, unavailable), disconnected),
  ).toBe(firstConnect)
  expect(reconcileRemoteCredential(firstConnect, known)).toBeUndefined()
})

it('provides CLI recovery and startup options in both Workbench locales', () => {
  const en = extensionLocale(0)
  const zh = extensionLocale(1)
  expect(en['workbench.localInvalidEntry']).toContain('clear it to use automatic discovery')
  expect(zh['workbench.localInvalidEntry']).toContain('清空路径以恢复自动发现')
  expect(en['workbench.localUnconfiguredLegacy']).toContain('Update the Coworker IM plugin')
  expect(zh['workbench.localUnconfiguredLegacy']).toContain('更新 Coworker IM 插件')
  expect(en['workbench.localAdminOptions']).toBe('Admin token options')
  expect(zh['workbench.localAdminOptions']).toBe('管理令牌选项')
  expect(en['workbench.remoteConnected']).toBe('Management configured')
  expect(zh['workbench.remoteConnected']).toBe('已配置管理连接')
  expect(en['workbench.remoteBindingReadFailed']).toContain('Select Refresh to retry now.')
  expect(zh['workbench.remoteBindingReadFailed']).toContain('「刷新」立即重试')
  expect(en['workbench.savedPeer']).toBe('IM peer saved in DSH')
  expect(zh['workbench.savedPeer']).toBe('DSH 已保存此 IM 节点')
  expect(en['workbench.pairAgain']).toBe('Pair IM nodes again')
  expect(zh['workbench.pairAgain']).toBe('重新配对即时消息节点')
})

it('accepts aggregated pending review counts across multiple local instances', async () => {
  const api = createWorkbenchApi(async () => 12)
  await expect(api.reviewCount(signal)).resolves.toBe(12)
})

it('accepts the saved IM peer indicator only with a pinned remote node', async () => {
  const pinned = {
    adminUrl: 'https://coworker.example.test/admin',
    pairing: 'idle',
    canPair: true,
    nodeId: 'im_abcdefghijkl',
    savedPeer: true,
  }
  const api = (remote: unknown) => createWorkbenchApi(async () => ({ ...status, remote }))
  await expect(api(pinned).status(signal)).resolves.toMatchObject({ remote: pinned })
  await expect(api({ ...pinned, nodeId: undefined }).status(signal)).rejects.toMatchObject({
    code: 'unavailable',
  })
  await expect(api({ ...pinned, savedPeer: 'true' }).status(signal)).rejects.toMatchObject({
    code: 'unavailable',
  })
})

it('rejects invalid or ambiguous instance status rows', async () => {
  for (const instances of [
    [
      {
        id: instanceId,
        name: 'Second',
        kind: 'local',
        local: { configured: true, state: 'unknown', pairing: 'idle' },
      },
    ],
    [...status.instances!, ...status.instances!],
    [
      {
        id: instanceId,
        name: 'Remote',
        kind: 'remote',
        remote: { adminUrl: 'javascript:alert(0)', canPair: true, pairing: 'idle' },
      },
    ],
  ]) {
    const api = createWorkbenchApi(async () => ({ ...status, instances }))
    await expect(api.status(signal)).rejects.toMatchObject({ code: 'unavailable' })
  }
})
