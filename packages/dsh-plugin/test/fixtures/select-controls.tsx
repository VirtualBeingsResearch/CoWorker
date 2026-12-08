import '@coworker/ui/theme/dsh-host.css'
import { PortalProvider } from '@coworker/ui'
import { Button, Modal, Select } from '@coworker/ui/primitives'
import { useEffect, useState, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { Chat } from '../../src/client/rooms/chat.js'
import { Invitation } from '../../src/client/rooms/inbox.js'
import type { RoomCall } from '../../src/client/rooms/types.js'
import { VoiceDevices } from '../../src/client/voice/devices.js'

const t = (key: string) => key
const room = {
  room_id: 'room',
  host_node_id: 'host',
  kind: 'group',
  name: 'Group',
  archived: true,
  role: 'owner',
  members_visible: true,
  members: [{ member_id: 'alice@peer', actor: 'alice', node_id: 'peer', role: 'member' }],
  tags: [{ tag_id: 'team', name: 'Team' }],
  messages: [],
} as ComponentProps<typeof Chat>['room']

const search: RoomCall = async <T,>(_method: string, payload: unknown): Promise<T> => {
  const { params } = payload as { params: unknown }
  document.querySelector('#search-payload')!.textContent = JSON.stringify(params)
  return { status: 'accepted', messages: [] } as T
}

const invite: RoomCall = async <T,>(_method: string, payload: unknown): Promise<T> => {
  const { input } = payload as { input: { target_actor: string; target_node_id: string } }
  document
    .querySelector('#invite-payload')!
    .append(`${input.target_actor}@${input.target_node_id}\n`)
  return { status: input.target_actor === 'ren' ? 'rejected' : 'accepted' } as T
}

class FixtureMediaDevices extends EventTarget {
  private devices = [
    { kind: 'audioinput', deviceId: 'current', label: 'Current microphone' },
    { kind: 'audioinput', deviceId: 'spare', label: 'Spare microphone' },
  ]

  async enumerateDevices() {
    return this.devices
  }

  unplug() {
    this.devices = this.devices.filter((device) => device.deviceId !== 'current')
    this.dispatchEvent(new Event('devicechange'))
  }
}

const media = new FixtureMediaDevices()
Object.defineProperty(navigator, 'mediaDevices', { value: media })

function VoiceFixture() {
  const [changing, setChanging] = useState(false)
  useEffect(() => {
    const failSwitch = () => setChanging(false)
    const unplug = () => media.unplug()
    document.addEventListener('fail-device-switch', failSwitch)
    document.addEventListener('unplug-device', unplug)
    return () => {
      document.removeEventListener('fail-device-switch', failSwitch)
      document.removeEventListener('unplug-device', unplug)
    }
  }, [])
  return (
    <VoiceDevices
      canSpeak
      microphoneOn
      cameraOn={false}
      selected={{ audioinput: 'current' }}
      disabled={changing}
      changing={changing}
      choose={(kind, id) => {
        if (kind === 'audioinput' && id === 'spare') setChanging(true)
      }}
      t={t}
    />
  )
}

function DialogFixture() {
  const [open, setOpen] = useState(false)
  const [submitted, setSubmitted] = useState('')
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open fixture dialog</Button>
      {open && (
        <Modal aria-label="Fixture dialog" onDismiss={() => setOpen(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              setSubmitted(String(new FormData(event.currentTarget).get('host') ?? ''))
            }}
          >
            <label>
              Host
              <Select
                name="host"
                required
                defaultValue=""
                options={[
                  { value: '', label: 'Choose host' },
                  { value: 'host-id', label: 'Local host' },
                ]}
              />
            </label>
            <button type="submit">Save host</button>
            <output id="host-payload">{submitted}</output>
          </form>
        </Modal>
      )}
    </>
  )
}

createRoot(document.querySelector('#fixture')!).render(
  <PortalProvider container={document.querySelector('#portals')}>
    <Chat
      room={room}
      rooms={[room]}
      ownId="user@host"
      t={t}
      call={search}
      action={async () => ({ status: 'accepted' })}
      format={String}
      reload={() => {}}
      trackSend={() => {}}
      readVisible={false}
      searchOpen
      onRead={() => {}}
      onProfile={() => {}}
      drafts={new Map()}
      setDraft={() => {}}
    />
    <output id="search-payload" />
    <Invitation
      room={room}
      peers={[{ nodeId: 'new-peer', name: 'New peer', actors: ['sam', 'ren'] }]}
      t={t}
      call={invite}
      reload={() => {}}
    />
    <output id="invite-payload" />
    <form aria-label="Searchable choice form">
      <Select
        name="destination"
        aria-label="Destination"
        defaultValue="remote"
        search={{ label: 'Filter destinations', emptyMessage: 'No destinations' }}
        options={[
          { value: 'remote', label: 'Remote server' },
          { value: 'local', label: '本地服务' },
        ]}
      />
      <Select
        name="unavailable"
        aria-label="Unavailable destination"
        disabled
        options={[{ value: 'offline', label: 'Offline' }]}
      />
      <Button type="reset">Reset destination</Button>
    </form>
    <VoiceFixture />
    <DialogFixture />
    <section
      aria-label="Scrollable fixture panel"
      style={{ blockSize: 112, overflowY: 'auto', padding: 8 }}
    >
      <Select
        aria-label="Scrollable choice"
        options={[
          { value: 'first', label: 'First choice' },
          { value: 'second', label: 'Second choice' },
        ]}
      />
      <div aria-hidden="true" style={{ blockSize: 240 }} />
    </section>
  </PortalProvider>,
)
