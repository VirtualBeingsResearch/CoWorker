import { useId, useRef, useState } from 'react'
import { avatarInitials } from '../primitives/Avatar.js'
import { Menu, MenuGroup, MenuRow, type MenuHandle } from '../primitives/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { usePortalContainer } from '../hooks/portal.js'
import { Check, ChevronDown, ChevronUp, Home, Plus } from '../icons/index.js'
import { roomClass } from './rooms/classes.js'
import {
  PERSONAL_SPACE_ID,
  type SpaceContextId,
  type SpaceSwitcherSummary,
  type Translate,
} from './model.js'

function SpaceBadge({
  personal,
  title,
  compact = false,
}: {
  personal?: boolean
  title: string
  compact?: boolean
}) {
  return (
    <span
      className={roomClass(compact ? 'cwi-space-item-badge' : 'cwi-space-badge')}
      data-personal={personal || undefined}
      aria-hidden="true"
    >
      {personal ? <Home size={compact ? 14 : 18} /> : avatarInitials(title)}
    </span>
  )
}

export function SpaceSwitcher({
  activeSpace,
  personal,
  spaces,
  hasOtherUnread,
  localNodeId,
  onSelectSpace,
  onCreateSpace,
  t,
}: {
  activeSpace: SpaceContextId
  personal: SpaceSwitcherSummary
  spaces: readonly SpaceSwitcherSummary[]
  hasOtherUnread: boolean
  localNodeId: string
  onSelectSpace: (spaceId: SpaceContextId) => void
  onCreateSpace: () => void
  t: Translate
}) {
  const menuId = useId()
  const spacesHeadingId = `${menuId}-spaces`
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<MenuHandle>(null)
  const initialFocus = useRef<'first' | 'last' | false>('first')
  const { guards: guardComposition } = useCompositionGuard(containerRef)
  const [open, setOpen] = useState(false)
  const portal = usePortalContainer(triggerRef.current)

  const activeSummary =
    activeSpace === PERSONAL_SPACE_ID ? undefined : spaces.find((space) => space.id === activeSpace)
  const isPersonal = !activeSummary
  const activeTitle = activeSummary?.row?.title ?? t('conversations.mySpace')
  const activeSubtitle = activeSummary
    ? (activeSummary.host ?? '')
    : localNodeId
      ? `${localNodeId} · ${t('conversations.localNode')}`
      : t('conversations.localNode')

  function openMenu(focus: 'first' | 'last' | false = 'first') {
    initialFocus.current = focus
    setOpen(true)
    if (open && focus) menuRef.current?.focus(focus)
  }

  function closeMenu(restoreFocus = false) {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }

  function pickSpace(next: SpaceContextId) {
    closeMenu(true)
    onSelectSpace(next)
  }

  const menu = (
    <Menu
      id={menuId}
      ref={menuRef}
      className={roomClass('cwi-space-menu')}
      container={portal ?? undefined}
      anchor={portal ? triggerRef.current : undefined}
      minWidth={264}
      maxHeight={420}
      aria-label={t('conversations.switchSpace')}
      initialFocus={initialFocus.current}
      onDismiss={(reason) => closeMenu(reason === 'escape')}
    >
      <MenuRow
        className={roomClass('cwi-space-menu-item')}
        data-active={isPersonal || undefined}
        onClick={() => pickSpace(PERSONAL_SPACE_ID)}
      >
        <SpaceBadge personal title={t('conversations.mySpace')} compact />
        <span className={roomClass('cwi-space-item-body')}>
          <bdi className={roomClass('cwi-space-item-title cwi-ellipsize')}>
            {t('conversations.mySpace')}
          </bdi>
          <span className={roomClass('cwi-space-item-sub cwi-ellipsize')}>
            {localNodeId
              ? `${localNodeId} · ${t('conversations.localNode')}`
              : t('conversations.localNode')}
          </span>
        </span>
        {isPersonal ? (
          <span className={roomClass('cwi-space-check')} aria-hidden="true">
            <Check size={16} />
          </span>
        ) : (
          personal.hasAlert && (
            <span
              className={roomClass('cwi-space-unread-badge')}
              aria-label={t('conversations.unread')}
            >
              {personal.unreadCount}
            </span>
          )
        )}
      </MenuRow>
      <div className={roomClass('cwi-menu-separator')} role="separator" />
      <MenuGroup aria-labelledby={spacesHeadingId}>
        <div id={spacesHeadingId} className={roomClass('cwi-space-menu-heading')}>
          {t('conversations.spacesCount', { count: spaces.length })}
        </div>
        {spaces.length > 0 ? (
          spaces.map((space) => {
            const selected = activeSpace === space.id
            const title = space.row?.title ?? space.id
            const sub = [
              space.host,
              space.memberCount !== undefined &&
                t('conversations.membersCount', { count: space.memberCount }),
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <MenuRow
                key={space.id}
                className={roomClass('cwi-space-menu-item')}
                data-active={selected || undefined}
                onClick={() => pickSpace(space.id)}
              >
                <SpaceBadge title={title} compact />
                <span className={roomClass('cwi-space-item-body')}>
                  <bdi className={roomClass('cwi-space-item-title cwi-ellipsize')}>{title}</bdi>
                  {sub && (
                    <span className={roomClass('cwi-space-item-sub cwi-ellipsize')}>{sub}</span>
                  )}
                </span>
                {selected ? (
                  <span className={roomClass('cwi-space-check')} aria-hidden="true">
                    <Check size={16} />
                  </span>
                ) : (
                  space.hasAlert && (
                    <span
                      className={roomClass('cwi-dot')}
                      role="img"
                      aria-label={t('conversations.unread')}
                    />
                  )
                )}
              </MenuRow>
            )
          })
        ) : (
          <p className={roomClass('cwi-space-menu-empty')}>{t('conversations.noSpaces')}</p>
        )}
      </MenuGroup>
      <div className={roomClass('cwi-menu-separator')} role="separator" />
      <MenuRow
        className={roomClass('cwi-menu-action cwi-space-create-item')}
        onClick={() => {
          closeMenu(false)
          onCreateSpace()
        }}
      >
        <span className={roomClass('cwi-menu-icon')} aria-hidden="true">
          <Plus size={16} />
        </span>
        <span>{t('conversations.createSpace')}</span>
      </MenuRow>
    </Menu>
  )

  return (
    <div ref={containerRef} className={roomClass('cwi-space-switcher')}>
      <button
        ref={triggerRef}
        type="button"
        className={roomClass('cwi-space-trigger')}
        data-cw-space-switcher=""
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onKeyDown={(event) => {
          if (guardComposition(event.nativeEvent)) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            openMenu(event.key === 'ArrowUp' ? 'last' : 'first')
          }
        }}
        onClick={() => {
          if (open) closeMenu(false)
          else openMenu('first')
        }}
      >
        <SpaceBadge personal={isPersonal} title={activeTitle} />
        <span className={roomClass('cwi-space-trigger-body')}>
          <span className={roomClass('cwi-sr-only')}>{t('conversations.switchSpace')} · </span>
          <bdi className={roomClass('cwi-space-trigger-title cwi-ellipsize')}>{activeTitle}</bdi>
          {activeSubtitle && (
            <span className={roomClass('cwi-space-trigger-sub cwi-ellipsize')}>
              <bdi>{activeSubtitle}</bdi>
            </span>
          )}
        </span>
        <span className={roomClass('cwi-space-trigger-end')}>
          {hasOtherUnread && (
            <span
              className={roomClass('cwi-dot')}
              role="img"
              aria-label={t('conversations.otherSpaceUnread')}
              title={t('conversations.otherSpaceUnread')}
            />
          )}
          <span className={roomClass('cwi-space-chevron')} aria-hidden="true">
            {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </span>
        </span>
      </button>
      {open && (portal ? menu : <div className={roomClass('cwi-space-menu-inline')}>{menu}</div>)}
    </div>
  )
}
