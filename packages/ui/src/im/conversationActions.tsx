import { roomClass } from './rooms/classes.js'
import {
  Button,
  IconButton,
  Input,
  Menu,
  MenuGroup,
  MenuRow,
  Tooltip,
  type MenuHandle,
} from '../primitives/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { isRoomConversation, type ConversationRow, type Translate } from './model.js'

export type RoomShortcut = 'open' | 'manage' | 'members' | 'invite' | 'migration' | 'private'

export type ConversationActions = {
  alias: (row: ConversationRow) => string
  saveAlias: (row: ConversationRow, value: string) => void
  pin: (row: ConversationRow, value: boolean) => void
  mute: (row: ConversationRow, value: boolean) => void
  read: (row: ConversationRow) => void
  room: (row: ConversationRow, pane: RoomShortcut) => void
}

export function ConversationRowControls({
  row,
  open,
  toggle,
  select,
  restoreFocus,
  actions,
  children,
  trailing,
  nested,
  metadata,
  t,
}: {
  row: ConversationRow
  open: boolean
  toggle: (open: boolean) => void
  select: () => void
  restoreFocus: () => void
  actions: ConversationActions
  children: ReactNode
  trailing?: ReactNode
  nested?: ReactNode
  metadata: string
  t: Translate
}) {
  const id = useId()
  const item = useRef<HTMLLIElement>(null)
  const { guards: guardComposition } = useCompositionGuard(item)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const menu = useRef<MenuHandle>(null)
  const aliasInput = useRef<HTMLInputElement>(null)
  const aliasAction = useRef<HTMLButtonElement>(null)
  const press = useRef<{ timer: number; pointerId: number; x: number; y: number } | undefined>(
    undefined,
  )
  const heldPointer = useRef<number | undefined>(undefined)
  const [alias, setAlias] = useState<string>()
  const focusActions = useRef<'first' | 'last' | false>('first')
  const editingAlias = alias !== undefined

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = undefined
  }

  useEffect(() => cancelPress, [])
  useEffect(() => {
    if (!open) return
    function dismiss(event: Event) {
      if (event.target instanceof Node && !item.current?.contains(event.target)) toggle(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open, toggle])
  useEffect(() => {
    if (open && editingAlias) aliasInput.current?.focus()
  }, [open, editingAlias])

  function startPress(event: PointerEvent<HTMLDivElement>) {
    cancelPress()
    heldPointer.current = undefined
    if (
      event.pointerType !== 'touch' ||
      !event.isPrimary ||
      trigger.current?.contains(event.target as Node)
    )
      return
    const pointerId = event.pointerId
    press.current = {
      pointerId,
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        press.current = undefined
        heldPointer.current = pointerId
        show(false)
      }, 500),
    }
  }

  function show(focus: 'first' | 'last' | false = 'first') {
    focusActions.current = focus
    setAlias(undefined)
    toggle(true)
    if (open && focus) menu.current?.focus(focus)
  }

  function cancelAlias() {
    focusActions.current = false
    setAlias(undefined)
    requestAnimationFrame(() => aliasAction.current?.focus())
  }

  function close(focus = false) {
    toggle(false)
    if (focus) {
      // Reordering or renaming can move the button or remove the current search match.
      requestAnimationFrame(() => {
        if (trigger.current?.getClientRects().length) trigger.current.focus()
        else restoreFocus()
      })
    }
  }

  function apply(action: () => void) {
    action()
    close(true)
  }

  return (
    <li
      ref={item}
      onKeyDown={(event) => {
        if (event.defaultPrevented || guardComposition(event.nativeEvent)) return
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          if (editingAlias) cancelAlias()
          else close(true)
        }
      }}
    >
      <div
        className={roomClass('cwi-row-controls')}
        data-with-trailing={trailing ? true : undefined}
        onContextMenu={(event) => {
          event.preventDefault()
          if (heldPointer.current !== undefined) return
          if (press.current) {
            heldPointer.current = press.current.pointerId
            cancelPress()
            show(false)
          } else {
            show()
          }
        }}
        onKeyDown={(event) => {
          if (guardComposition(event.nativeEvent)) return
          if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault()
            show()
          }
        }}
        onPointerDown={startPress}
        onPointerMove={(event) => {
          const start = press.current
          if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9)
            cancelPress()
        }}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onPointerLeave={cancelPress}
        // The mouse press a browser makes of a touch it held is nobody's: left
        // alone it takes the focus to the row, and a focus that leaves the menu
        // closes it — the moment the finger is lifted.
        onMouseDown={(event) => {
          if (heldPointer.current !== undefined) event.preventDefault()
        }}
        onClickCapture={(event) => {
          const pointerId = heldPointer.current
          if (pointerId === undefined || event.detail === 0) return
          const click = event.nativeEvent
          if ('pointerId' in click && click.pointerId !== pointerId) return
          heldPointer.current = undefined
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        {children}
        <Tooltip content={t('conversations.more')}>
          {({ ref, onClick: dismissHint, ...hint }) => (
            <IconButton
              {...hint}
              ref={(button) => {
                trigger.current = button
                ref(button)
              }}
              variant="ghost"
              size="sm"
              className={roomClass('cwi-row-more')}
              aria-haspopup={open && editingAlias ? undefined : 'menu'}
              aria-expanded={open}
              aria-controls={open ? id : undefined}
              aria-label={t('conversations.moreFor', { name: row.title })}
              onKeyDown={(event) => {
                if (guardComposition(event.nativeEvent) || (open && editingAlias)) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  dismissHint()
                  show(event.key === 'ArrowUp' ? 'last' : 'first')
                }
              }}
              onClick={() => {
                dismissHint()
                if (open) close()
                else show()
              }}
            >
              ⋯
            </IconButton>
          )}
        </Tooltip>
        {trailing}
      </div>
      {open && (
        <div className={roomClass('cwi-row-actions')}>
          <p
            id={`${id}-details`}
            className={roomClass('cwi-action-metadata cwim-muted')}
            dir="auto"
          >
            {metadata}
          </p>
          {alias === undefined ? (
            <Menu
              id={id}
              ref={menu}
              aria-label={t('conversations.moreFor', { name: row.title })}
              aria-describedby={`${id}-details`}
              initialFocus={focusActions.current}
              onDismiss={(reason) => close(reason === 'escape')}
            >
              <MenuRow
                className={roomClass('cwi-action')}
                onClick={() => {
                  close()
                  select()
                }}
              >
                {t('conversations.open')}
              </MenuRow>
              <MenuRow
                className={roomClass('cwi-action')}
                ref={aliasAction}
                onClick={() => setAlias(actions.alias(row))}
              >
                {t('conversations.editAlias')}
              </MenuRow>
              <MenuRow
                className={roomClass('cwi-action')}
                onClick={() => apply(() => actions.pin(row, !row.pinned))}
              >
                {t(row.pinned ? 'conversations.unpin' : 'conversations.pin')}
              </MenuRow>
              <MenuRow
                className={roomClass('cwi-action')}
                onClick={() => apply(() => actions.mute(row, !row.muted))}
              >
                {t(row.muted ? 'conversations.unmute' : 'conversations.mute')}
              </MenuRow>
              {row.unread && (
                <MenuRow
                  className={roomClass('cwi-action')}
                  onClick={() => apply(() => actions.read(row))}
                >
                  {t('conversations.markRead')}
                </MenuRow>
              )}
              {isRoomConversation(row) && (
                <MenuGroup>
                  {!row.room.archived &&
                    (row.room.role !== 'member' || row.room.invite_policy !== 'admins_only') && (
                      <MenuRow
                        className={roomClass('cwi-action')}
                        onClick={() => {
                          close()
                          actions.room(row, 'invite')
                        }}
                      >
                        {t('rooms.invite')}
                      </MenuRow>
                    )}
                  <MenuRow
                    className={roomClass('cwi-action')}
                    onClick={() => {
                      close()
                      actions.room(row, 'manage')
                    }}
                  >
                    {t('rooms.manage')}
                  </MenuRow>
                </MenuGroup>
              )}
            </Menu>
          ) : (
            <form
              id={id}
              aria-label={t('conversations.editAlias')}
              aria-describedby={`${id}-details`}
              onSubmit={(event) => {
                event.preventDefault()
                apply(() => actions.saveAlias(row, alias.trim()))
              }}
            >
              <label>
                {t('rooms.alias')}
                <Input
                  ref={aliasInput}
                  maxLength={160}
                  value={alias}
                  dir="auto"
                  onChange={(event) => setAlias(event.currentTarget.value)}
                />
              </label>
              <p className={roomClass('cwim-muted')}>{t('rooms.aliasHelp')}</p>
              <div className={roomClass('cwi-row-actions-footer')}>
                <Button type="submit">{t('rooms.save')}</Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className={roomClass('cwi-action')}
                  onClick={cancelAlias}
                >
                  {t('rooms.cancel')}
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
      {nested}
    </li>
  )
}
