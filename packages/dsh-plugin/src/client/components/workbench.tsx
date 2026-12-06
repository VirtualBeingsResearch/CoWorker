import * as React from 'react'
import { roomAddress, type HumanRoomView, type HumanRoomKind } from '../imViews.js'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState } from '../types.js'
import { Button, EmptyState, Field, Select, TextInput } from './ui.js'
import { CoworkerSettings } from './settings.js'
import { PeerNetworkSettings } from './peerSettings.js'
import { GuideView, GettingStartedChecklist } from './chat/GuideView.js'
import { OnboardingCard } from './chat/OnboardingCard.js'
import { Sidebar } from './chat/Sidebar.js'
import { RoomStage } from './chat/RoomStage.js'
import { SpaceRail } from './SpaceRail.js'
import { SystemInboxDrawer } from './SystemInboxDrawer.js'
import type { Translate } from './chat/shared.js'

export interface WorkbenchProps {
  t: Translate
  useCoworker: <T>(selector: (state: CoworkerUiState) => T) => T
  actions: CoworkerStore
}
export function CoworkerWorkbench({ t, useCoworker, actions }: WorkbenchProps): React.ReactElement {
  const state = useCoworker((s) => s),
    room = state.imRooms.find((r) => roomAddress(r) === state.activeImRoom)
  const [creating, setCreating] = React.useState(false),
    [name, setName] = React.useState(''),
    [kind, setKind] = React.useState<HumanRoomKind>('group'),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState(''),
    [dm, setDm] = React.useState(''),
    [manage, setManage] = React.useState(0)
  const refresh = React.useCallback(async () => {
    await actions.refreshImRooms()
    if (room) await actions.openRoom(room.room_id, room.host_node_id)
  }, [actions, room?.room_id, room?.host_node_id])
  const open = (id: string, host: string) => {
    setManage(0)
    void actions.openRoom(id, host).catch((e) => setError(String(e)))
  }
  const create = () => {
    setCreating(true)
    setError('')
    setName('')
    setKind('group')
  }
  const submit = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const created = (await actions.imCall(kind === 'space' ? 'im.createSpace' : 'im.createRoom', {
        name: name.trim(),
        kind,
      })) as HumanRoomView
      await actions.refreshImRooms()
      open(created.room_id, created.host_node_id)
      setCreating(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const admin = () => actions.setView('settings')
  const common = { t, state, actions, onOpenSettings: admin, onCreateRoom: create }
  const send = async () => {
    if (!state.activePeer || !dm.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await actions.sendDm(state.activePeer, dm.trim())
      setDm('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  let body: React.ReactNode
  if (state.view === 'settings')
    body = (
      <>
        <Button onClick={() => actions.setView('chat')}>{t('settings.backToChat')}</Button>
        <CoworkerSettings {...{ t, actions, useCoworker }} />
      </>
    )
  else if (state.view === 'guide')
    body = (
      <>
        <Button onClick={() => actions.setView('chat')}>{t('settings.backToChat')}</Button>
        <GuideView {...common} />
      </>
    )
  else if (state.shellRail === 'settings') body = <PeerNetworkSettings {...{ state, actions, t }} />
  else if (state.shellRail === 'inbox')
    body = (
      <SystemInboxDrawer
        {...{ t, state, actions }}
        onOpenRoom={(id, host) => {
          if (host) open(id, host)
        }}
        onClose={() => actions.setShellRail('home')}
      />
    )
  else if (state.shellRail === 'dm' && state.activePeer) {
    body = (
      <>
        <h3>
          {state.imPeers.find((p) => p.node_id === state.activePeer)?.name ?? state.activePeer}
        </h3>
        {(state.dms[state.activePeer] ?? []).map((msg) => (
          <p key={msg.id} style={{ textAlign: msg.outgoing ? 'right' : 'left' }}>
            {msg.text}
          </p>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <TextInput
            aria-label={t('chat.placeholder', { name: state.activePeer! })}
            value={dm}
            onChange={(e) => setDm(e.target.value)}
          />
          <Button type="submit" disabled={busy || !dm.trim()}>
            {t('room.memberDmSend')}
          </Button>
        </form>
      </>
    )
  } else if (room) {
    body = (
      <RoomStage
        key={`${roomAddress(room)}:${manage}`}
        room={room}
        call={actions.imCall}
        t={t}
        refresh={refresh}
        onOpenRoom={open}
        initialMode={manage ? 'settings' : undefined}
      />
    )
  } else if (!state.ready)
    body = (
      <Button onClick={() => void actions.loadBaseline()}>
        {state.loading ? t('common.loading') : t('common.retry')}
      </Button>
    )
  else if (!state.userProfile.prompted) body = <OnboardingCard {...common} />
  else
    body = (
      <>
        <EmptyState>{t('nav.empty')}</EmptyState>
        {!state.userProfile.checklistDismissed && <GettingStartedChecklist {...common} />}
      </>
    )
  return (
    <div className="cw-workbench" style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <SpaceRail {...{ t, state, actions }} onCreate={create} />
      <Sidebar
        {...{ t, state, actions }}
        onOpenRoom={open}
        onManage={(r) => {
          void actions
            .openRoom(r.room_id, r.host_node_id)
            .then(() => setManage((m) => m + 1))
            .catch((e) => setError(String(e)))
        }}
      />
      <main style={{ flex: 1, minWidth: 0, overflow: 'auto', padding: 12 }}>
        {(error || state.error) && <p role="alert">{error || state.error}</p>}
        {creating ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <Field label={t('room.name')}>
              <TextInput autoFocus value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Select
              ariaLabel={t('room.type')}
              value={kind}
              onChange={(v) => setKind(v as HumanRoomKind)}
              options={(['group', 'channel', 'voice', 'space'] as const).map((v) => ({
                value: v,
                label: t(`room.kind.${v}`),
              }))}
            />
            <Button type="submit" disabled={busy || !name.trim()}>
              {t('room.createAction')}
            </Button>
            <Button type="button" onClick={() => setCreating(false)}>
              {t('common.cancel')}
            </Button>
          </form>
        ) : (
          body
        )}
      </main>
    </div>
  )
}
