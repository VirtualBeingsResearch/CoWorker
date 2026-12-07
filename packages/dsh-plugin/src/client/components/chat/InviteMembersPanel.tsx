import * as React from 'react'
import type { HumanRoomMember, HumanRoomView, ImCall } from '../../imViews.js'
import { Badge, Button, CheckboxControl, ErrorBanner, Field, Select, TextInput } from '../ui.js'
import type { Translate } from './SpaceTagManager.js'

interface InviteCandidate {
  node_id: string
  label: string
  actor: string
}

/** Full dual-mode invite composer: multi-select peers, note, mode, history scope. */
export function InviteMembersPanel(props: {
  room: HumanRoomView
  call: ImCall
  t: Translate
  refresh: () => Promise<void>
}): React.ReactElement {
  const { room, call, t, refresh } = props
  const [candidates, setCandidates] = React.useState<InviteCandidate[]>([])
  const [picked, setPicked] = React.useState<string[]>([])
  const [manual, setManual] = React.useState('')
  const [note, setNote] = React.useState('')
  const [mode, setMode] = React.useState<'direct' | 'opt_in'>('opt_in')
  const [historyMode, setHistoryMode] = React.useState<'all' | 'recent_20' | 'since_joined'>('all')
  const [busy, setBusy] = React.useState(false)
  const [invited, setInvited] = React.useState(0)
  const [error, setError] = React.useState<string | null>(null)
  React.useEffect(() => {
    let active = true
    void call('im.listPeers')
      .then((value) => {
        if (!active) return
        const peers = (
          Array.isArray(value) ? value : ((value as { peers?: unknown[] })?.peers ?? [])
        )
          .filter(
            (peer): peer is Record<string, unknown> => Boolean(peer) && typeof peer === 'object',
          )
          .filter((peer) => peer['enabled'] !== false && peer['paired'] !== false)
          .map((peer) => {
            const actors = Array.isArray(peer['actors']) ? (peer['actors'] as unknown[]) : []
            const actor = typeof actors[0] === 'string' && actors[0] ? actors[0] : 'main'
            const nodeId = String(peer['node_id'] ?? '')
            return { node_id: nodeId, label: String(peer['name'] ?? nodeId), actor }
          })
          .filter((peer) => peer.node_id && peer.node_id !== room.host_node_id)
        setCandidates(peers)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [call, room.host_node_id])
  const invite = async (): Promise<void> => {
    const targets = [...picked, ...[/^im_[A-Za-z0-9_-]+$/.test(manual.trim()) ? manual.trim() : []]]
    if (!targets.length || busy) return
    setBusy(true)
    setError(null)
    setInvited(0)
    try {
      const endpoint = room.kind === 'space' ? 'im.space.invite' : 'im.room.members.invite'
      let done = 0
      for (const nodeId of targets) {
        const candidate = candidates.find((entry) => entry.node_id === nodeId)
        await call(endpoint, {
          room_id: room.room_id,
          host_node_id: room.host_node_id,
          target_node_id: nodeId,
          target_actor: candidate?.actor ?? 'main',
          mode,
          history_mode: historyMode,
          ...(note.trim() && room.kind !== 'space' ? { inviter_note: note.trim() } : {}),
        })
        done += 1
      }
      setInvited(done)
      setPicked([])
      setManual('')
      setNote('')
      await refresh()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const memberName = (member: HumanRoomMember): string => member.actor
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <section
        aria-label={t('room.invite.pick')}
        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
      >
        <div className="cw-sidebar-heading">{t('room.invite.pick')}</div>
        {candidates.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
            {t('room.invite.none')}
            <div>{t('room.invite.noneHint')}</div>
          </div>
        ) : (
          <>
            <div style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
              {t('room.invite.hint')}
            </div>
            {candidates.map((candidate) => (
              <CheckboxControl
                key={candidate.node_id}
                checked={picked.includes(candidate.node_id)}
                label={`${candidate.label} · ${candidate.node_id}`}
                onChange={(checked) =>
                  setPicked((current) =>
                    checked
                      ? [...new Set([...current, candidate.node_id])]
                      : current.filter((id) => id !== candidate.node_id),
                  )
                }
              />
            ))}
          </>
        )}
        <Field label={t('room.invite.node')}>
          <TextInput
            value={manual}
            placeholder={t('room.invite.node')}
            onChange={(event) => setManual(event.target.value)}
          />
        </Field>
      </section>
      <Field label={t('room.invite.note')}>
        <TextInput
          value={note}
          placeholder={t('room.invite.note')}
          disabled={room.kind === 'space'}
          onChange={(event) => setNote(event.target.value)}
        />
      </Field>
      <Field label={t('room.invite.mode')}>
        <Select
          value={mode}
          ariaLabel={t('room.invite.mode')}
          options={[
            { value: 'opt_in', label: t('room.invite.optIn') },
            { value: 'direct', label: t('room.invite.direct') },
          ]}
          onChange={(value) => setMode(value as 'direct' | 'opt_in')}
        />
      </Field>
      <Field
        label={t('room.invite.historyMode')}
        hint={t(`room.invite.historyHint.${historyMode}`)}
      >
        <Select
          value={historyMode}
          ariaLabel={t('room.invite.historyMode')}
          options={[
            { value: 'all', label: t('room.invite.all') },
            { value: 'recent_20', label: t('room.invite.recent20') },
            { value: 'since_joined', label: t('room.invite.sinceJoined') },
          ]}
          onChange={(value) => setHistoryMode(value as 'all' | 'recent_20' | 'since_joined')}
        />
      </Field>
      <div className="cw-modal-footer">
        <Button
          primary
          small
          disabled={busy || (!picked.length && !manual.trim())}
          onClick={() => void invite()}
        >
          {t('room.invite.action')}
        </Button>
      </div>
      {invited > 0 ? (
        <div role="status" style={{ fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }}>
          {t('room.invite.done', { count: invited })}
        </div>
      ) : null}
      {room.members_visible || room.role !== 'member' ? (
        <section aria-label={t('room.memberList')}>
          {room.members.map((member) => (
            <div key={member.member_id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <span style={{ flex: 1 }}>{memberName(member)}</span>
              <Badge>{t(`room.role.${member.role}`)}</Badge>
              {member.tag_ids.map((id) => {
                const tag = room.tags.find((candidate) => candidate.tag_id === id)
                return tag ? <Badge key={id}>{tag.name}</Badge> : null
              })}
            </div>
          ))}
        </section>
      ) : null}
      {error ? <ErrorBanner message={error} /> : null}
    </div>
  )
}
