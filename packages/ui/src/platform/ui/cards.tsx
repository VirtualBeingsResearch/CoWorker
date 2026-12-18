/*
 * What a page shows of other things: a card for each address it names, as
 * the host answers it for this account — in full for what the account may
 * read, and a lock and nothing else for what it may not.
 */
import { pwClass } from '../classes.js'
import type { PlatformApi } from '../adapter.js'
import type { ReactNode } from 'react'
import { parseUri } from '../uri.js'
import { useTr } from '../../i18n.js'

import type { ObjectCardView } from '../types.js'
import { Button, Tag, Skeleton } from '../../primitives/index.js'
import { Failure } from './controls.js'
import { Board, Chat, Doc, Folder, Lock } from '../../icons/index.js'
import { stateName } from './labels.js'
import { useFollow } from './shell.js'
import { useLoad, useSurface } from '../surface.js'

const markOf = (uri: string): ReactNode => {
  const address = parseUri(uri)
  if (!address) return <Doc />
  switch (address.kind === 'object' ? address.module : address.kind) {
    case 'doc':
      return <Doc />
    case 'work':
    case 'project':
      return <Board />
    case 'drive':
      return <Folder />
    case 'im':
      return <Chat />
    case 'proposal':
      return <Lock />
    default:
      return <Doc />
  }
}

const toneOf = (tone: string | undefined): 'success' | 'warning' | 'neutral' =>
  tone === 'success' ? 'success' : tone === 'warning' || tone === 'warn' ? 'warning' : 'neutral'

/**
 * The card of one address, as the host answered it for this account. For
 * what the account may read, everything the host said; for what it may not,
 * that there is something and not one word of what — not its title, not its
 * kind, not what would be done with it.
 */
export function ObjectCard({
  uri,
  card,
  go,
}: {
  uri: string
  /** `undefined` when the host said nothing of the address. */
  card?: ObjectCardView
  /** Opens what the card names. Absent where the card is only shown. */
  go?: (uri: string) => void
}) {
  const tr = useTr()
  const readable = card?.state === 'ok'
  return (
    <li className={pwClass('pw-card')} data-cw-card data-pw-card={card?.state ?? 'missing'}>
      <span className={pwClass('pw-card-mark')}>{readable ? markOf(uri) : <Lock />}</span>
      {readable ? (
        <Button
          variant="plain"
          type="button"
          className={pwClass('pw-card-body')}
          data-cw-card-body
          onClick={() => go?.(uri)}
          data-pw-uri={uri}
        >
          <span className={pwClass('pw-card-title')} data-cw-card-title>
            {card.title || tr('platform.ui.common.untitled')}
          </span>
          {card.subtitle && plain(card.subtitle).trim() !== card.title && (
            <span className={pwClass('pw-muted pw-card-subtitle')}>{plain(card.subtitle)}</span>
          )}
          {(card.badges?.length || card.status) && (
            <span className={pwClass('pw-card-chips')}>
              {card.status && (
                <Tag tone={toneOf(card.status.tone)}>{stateName(tr, card.status.label)}</Tag>
              )}
              {card.badges?.map((badge) => (
                <Tag key={badge}>{stateName(tr, badge)}</Tag>
              ))}
            </span>
          )}
        </Button>
      ) : (
        <span
          className={pwClass('pw-card-body pw-card-locked')}
          data-cw-card-body
          data-pw-uri={uri}
          data-cw-locked
        >
          <span className={pwClass('pw-card-title')} data-cw-card-title>
            {card?.state === 'forbidden'
              ? tr('platform.ui.card.forbidden')
              : tr('platform.ui.card.missing')}
          </span>
        </span>
      )}
    </li>
  )
}

/** Cards for addresses, asked of the host for this account. */
export function ObjectCards({
  uris,
  compact,
  session,
  open,
}: {
  uris: string[]
  compact?: boolean
  session?: PlatformApi
  open?: (uri: string) => void
}) {
  const { client } = useSurface()
  const follow = useFollow()
  const spaceId = parseUri(uris[0] ?? '')?.space_id ?? ''
  const unique = [...new Set(uris)]
  const cards = useLoad(spaceId, `cards:${unique.join(',')}`, () =>
    (session ?? client).cards(unique),
  )
  if (unique.length === 0) return null
  return (
    <ul className={pwClass(`pw-cards${compact ? ' pw-cards-compact' : ''}`)} data-pw-cards>
      {cards.status === 'loading' && <Skeleton rows={Math.min(3, unique.length)} />}
      {cards.status === 'failed' && <Failure failure={cards.failure} again={cards.again} />}
      {cards.status === 'ready' &&
        unique.map((uri) => (
          <ObjectCard
            key={uri}
            uri={uri}
            card={cards.data.find((one) => one.object_uri === uri)}
            go={open ?? follow}
          />
        ))}
    </ul>
  )
}

/** The first line of a piece of markdown, as words: for a card's subtitle, and nowhere else. */
const plain = (markdown: string): string =>
  markdown
    .split('\n')
    .map((line) =>
      line
        .replace(/^#+\s*/, '')
        .replace(/[*_`>]/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'),
    )
    .find((line) => line.trim() && !line.startsWith('<!--')) ?? ''
