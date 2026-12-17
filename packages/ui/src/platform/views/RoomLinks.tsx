import { pwClass } from '../classes.js'
import { useEffect, useState, type ReactNode } from 'react'
import { parseUri } from '../uri.js'
import { useTr } from '../../i18n.js'

import type { ChatMessageView, WorkItemView } from '../types.js'
import { Button, EmptyState, Skeleton } from '../../primitives/index.js'
import { PlatformDialog, Failure } from '../ui/controls.js'
import { ObjectCards } from '../ui/cards.js'
import { useLoad, useSurface } from '../surface.js'

/** Only the current Space is queried: inserting an address must not disclose a search to another host. */
export function RoomPicker({
  spaceId,
  close,
  insert,
  remaining,
  documentsOnly,
  disabled,
  children,
}: {
  spaceId: string
  close: () => void
  insert: (uri: string) => void
  remaining?: number
  documentsOnly?: boolean
  disabled?: boolean
  children?: ReactNode
}) {
  const tr = useTr()
  const { client } = useSurface()
  const [project, setProject] = useState('')
  const tree = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const [query, setQuery] = useState('')
  const [asked, setAsked] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setAsked(query.trim()), 180)
    return () => clearTimeout(timer)
  }, [query])
  const results = useLoad(spaceId, `insert:${project}:${asked}`, async () => {
    if (!asked && project)
      return (await client.run<{ items: WorkItemView[] }>(project, 'work.list')).items.map(
        (item) => ({ uri: item.uri, title: `${item.item_key} · ${item.title}` }),
      )
    if (!asked) return []
    return (await client.search(spaceId, asked, 40)).hits
      .filter((hit) => hit.module === 'doc' || hit.module === 'work')
      .map((hit) => ({ uri: hit.object_uri, title: hit.title }))
  })
  const listing =
    !asked && !project
      ? tree.status === 'ready'
        ? { status: 'ready' as const, data: tree.data.pages }
        : tree
      : results
  const rows =
    listing.status === 'ready'
      ? listing.data.filter((row) => {
          const address = parseUri(row.uri)
          return (
            address?.space_id === spaceId &&
            (address.module === 'doc' || (!documentsOnly && address.module === 'work'))
          )
        })
      : []
  return (
    <PlatformDialog
      title={tr(documentsOnly ? 'platform.ui.context.suggest' : 'platform.ui.context.insert')}
      close={close}
    >
      <div className={pwClass('pw-stack')}>
        <input
          type="search"
          autoFocus
          placeholder={tr('platform.ui.context.find')}
          aria-label={tr('platform.ui.context.find')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {!documentsOnly && !asked && tree.status === 'ready' && (
          <select
            aria-label={tr('platform.ui.context.insert')}
            value={project}
            onChange={(event) => setProject(event.target.value)}
          >
            <option value="">{tr('platform.ui.group.doc')}</option>
            {tree.data.projects.map((one) => (
              <option key={one.uri} value={one.uri}>
                {one.name}
              </option>
            ))}
          </select>
        )}
        {listing.status === 'loading' || asked !== query.trim() ? (
          <Skeleton rows={2} />
        ) : listing.status === 'failed' ? (
          <Failure failure={listing.failure} again={listing.again} />
        ) : rows.length === 0 ? (
          <EmptyState message={tr('platform.ui.common.emptyGroup')} />
        ) : (
          rows.map((row) => (
            <Button
              key={row.uri}
              disabled={disabled || (remaining !== undefined && row.uri.length > remaining)}
              onClick={() => insert(row.uri)}
            >
              {row.title}
            </Button>
          ))
        )}
        {children}
      </div>
    </PlatformDialog>
  )
}

/** Picker addresses are posted on their own lines; only resolve objects in this room's Space. */
export function roomReferences(spaceId: string, messages: readonly ChatMessageView[]): string[] {
  const visible = new Set<string>()
  for (const message of [...messages].reverse()) {
    for (const word of message.text.split(/\s+/u)) {
      if (!word.startsWith('obj:')) continue
      const address = parseUri(word)
      if (
        address?.space_id === spaceId &&
        ['doc', 'work'].includes(address.module ?? '') &&
        /^[\w.@-]{1,128}$/u.test(address.object_id ?? '')
      )
        visible.add(word)
      if (visible.size >= 30) return [...visible]
    }
  }
  return [...visible]
}

export function RoomLinks({ uris, loading }: { uris: string[]; loading: boolean }) {
  const tr = useTr()
  if (uris.length) return <ObjectCards uris={uris} compact />
  if (loading) return <Skeleton rows={2} />
  return <EmptyState message={tr('platform.ui.doc.noBackrefs')} />
}
