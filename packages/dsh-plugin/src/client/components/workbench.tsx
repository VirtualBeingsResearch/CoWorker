import * as React from 'react'
import { IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { roomAddress, type HumanRoomView, type HumanRoomKind } from '../imViews.js'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState } from '../types.js'
import {
  Button,
  EmptyState,
  ErrorBanner,
  Field,
  Modal,
  Select,
  ShieldCheckIcon,
  Spinner,
  TextInput,
} from './ui.js'
import { CoworkerSettings } from './settings.js'
import { PeerNetworkSettings } from './peerSettings.js'
import { GuideView, GettingStartedChecklist } from './chat/GuideView.js'
import { OnboardingCard } from './chat/OnboardingCard.js'
import { Sidebar } from './chat/Sidebar.js'
import { RoomStage } from './chat/RoomStage.js'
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
    [host, setHost] = React.useState(''),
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
    setHost('')
  }
  const closeCreating = React.useCallback(() => setCreating(false), [])
  const submit = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const created =
        host && kind !== 'space'
          ? ((await actions.imCall('im.createRoomOnHost', {
              name: name.trim(),
              kind,
              host_node_id: host,
            })) as HumanRoomView)
          : ((await actions.imCall(kind === 'space' ? 'im.createSpace' : 'im.createRoom', {
              name: name.trim(),
              kind,
            })) as HumanRoomView)
      await actions.refreshImRooms()
      open(created.room_id, created.host_node_id)
      setCreating(false)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      setError(message.includes('host_disabled') ? t('im.hostDisabledHint') : message)
    } finally {
      setBusy(false)
    }
  }
  const admin = () => actions.setView('settings')
  const common = { t, state, actions, onOpenSettings: admin, onCreateRoom: create }
  const hostCandidates = state.imPeers.filter(
    (p) => p.enabled !== false && p.capabilities?.host === true,
  )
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
    const peer = state.imPeers.find((p) => p.node_id === state.activePeer),
      peerName = peer?.name || state.activePeer
    body = (
      <div className="cw-dm-pane">
        <header className="cw-dm-header">
          <strong className="cw-dm-header-title">{peerName}</strong>
          <span className="cw-dm-e2ee" title={t('room.dmE2ee')}>
            <ShieldCheckIcon size={13} />
          </span>
        </header>
        <div className="cw-dm-messages cw-scroll">
          {(state.dms[state.activePeer] ?? []).map((msg) => (
            <div key={msg.id} className={`cw-dm-bubble${msg.outgoing ? ' is-outgoing' : ''}`}>
              {msg.text}
            </div>
          ))}
          {!(state.dms[state.activePeer] ?? []).length && (
            <EmptyState>{t('nav.dmEmpty')}</EmptyState>
          )}
        </div>
        <form
          className="cw-dm-composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          <TextInput
            autoFocus
            aria-label={t('chat.placeholder', { name: peerName })}
            placeholder={t('chat.placeholder', { name: peerName })}
            value={dm}
            onChange={(e) => setDm(e.target.value)}
          />
          <div className="cw-composer-toolbar">
            <span className="cw-composer-spacer" />
            <Button type="submit" primary small disabled={busy || !dm.trim()}>
              {t('room.memberDmSend')}
            </Button>
          </div>
        </form>
      </div>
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
        onOpenMemberDm={(nodeId) => actions.selectPeer(nodeId, room.room_id)}
      />
    )
  } else if (!state.ready)
    body = (
      <div className="cw-boot">
        {state.loading ? <Spinner /> : null}
        {!state.loading ? (
          <Button onClick={() => void actions.loadBaseline()}>{t('common.retry')}</Button>
        ) : (
          <span>{t('common.loading')}</span>
        )}
      </div>
    )
  else if (!state.userProfile.prompted) body = <OnboardingCard {...common} />
  else
    body = (
      <div className="cw-empty-home">
        <EmptyState>{t('nav.empty')}</EmptyState>
        <div className="cw-empty-quick-actions" style={{ justifyContent: 'center' }}>
          <Button primary small icon={<IconPlusOutlineRegular size={14} />} onClick={create}>
            {t('nav.newRoom')}
          </Button>
          <Button small onClick={admin}>
            {t('settings.title')}
          </Button>
        </div>
        {!state.userProfile.checklistDismissed && <GettingStartedChecklist {...common} />}
      </div>
    )
  return (
    <div className="cw-workbench" style={{ display: 'flex', height: '100%', minHeight: 0 }}>
      <Sidebar
        {...{ t, state, actions }}
        onOpenRoom={open}
        onCreate={create}
        onManage={(r) => {
          void actions
            .openRoom(r.room_id, r.host_node_id)
            .then(() => setManage((m) => m + 1))
            .catch((e) => setError(String(e)))
        }}
      />
      <main
        className="cw-scroll"
        style={{
          flex: 1,
          minWidth: 0,
          overflow: 'auto',
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        {(error || state.error) && <ErrorBanner message={error || state.error} />}
        {body}
      </main>
      {creating && (
        <Modal
          title={t('room.create')}
          closeLabel={t('common.close')}
          onClose={closeCreating}
          busy={busy}
        >
          <form
            className="cw-modal-body"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <Field label={t('room.name')}>
              <TextInput autoFocus value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label={t('room.type')}>
              <Select
                ariaLabel={t('room.type')}
                value={kind}
                onChange={(v) => setKind(v as HumanRoomKind)}
                options={(['group', 'channel', 'voice', 'space'] as const).map((v) => ({
                  value: v,
                  label: t(`room.kind.${v}`),
                }))}
              />
            </Field>
            {hostCandidates.length > 0 && kind !== 'space' ? (
              <Field label={t('room.hostNode')} hint={t('room.hostHint')}>
                <Select
                  ariaLabel={t('room.hostNode')}
                  value={host}
                  onChange={setHost}
                  options={[
                    { value: '', label: t('room.hostLocal') },
                    ...hostCandidates.map((peer) => ({
                      value: peer.node_id,
                      label: peer.name || peer.node_id,
                    })),
                  ]}
                />
              </Field>
            ) : null}
            {error ? <ErrorBanner message={error} /> : null}
            <div className="cw-modal-footer">
              <Button type="button" onClick={closeCreating} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" primary disabled={busy || !name.trim()}>
                {t('room.createAction')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
