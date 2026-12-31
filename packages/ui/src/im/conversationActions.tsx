import { roomClass } from './rooms/classes.js'
import {
  Button,
  IconButton,
  Input,
  Menu,
  MenuGroup,
  MenuRow,
  MenuSurface,
  Tooltip,
  type MenuHandle,
} from '../primitives/index.js'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { usePortalContainer } from '../hooks/portal.js'
import { observeOutsideDismiss } from '../hooks/outsideDismiss.js'
import { useAnchoredPopup } from '../hooks/anchoredPopup.js'
import positionCss from '../hooks/anchoredPopup.module.css'
import { Bell, Chat, Check, Pencil, Pin, Plus, Settings, Trash } from '../icons/index.js'
import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { isRoomConversation, type ConversationRow, type Translate } from './model.js'

export type RoomShortcut = 'open' | 'manage' | 'members' | 'invite' | 'private'

export type ConversationActions = {
  alias: (row: ConversationRow) => string
  saveAlias: (row: ConversationRow, value: string) => void
  pin: (row: ConversationRow, value: boolean) => void
  mute: (row: ConversationRow, value: boolean) => void
  read: (row: ConversationRow) => void
  /** Delete a private chat's local history. Resolves false when the request fails. */
  remove: (row: ConversationRow) => Promise<boolean>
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
  const popupSurface = useRef<HTMLDivElement>(null)
  const aliasInput = useRef<HTMLInputElement>(null)
  const aliasAction = useRef<HTMLButtonElement>(null)
  const deleteAction = useRef<HTMLButtonElement>(null)
  const deleteCancel = useRef<HTMLButtonElement>(null)
  const deleteConfirm = useRef<HTMLButtonElement>(null)
  const deletePending = useRef(false)
  const press = useRef<{ timer: number; pointerId: number; x: number; y: number } | undefined>(
    undefined,
  )
  const heldPointer = useRef<number | undefined>(undefined)
  const [alias, setAlias] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleteFailureCount, setDeleteFailureCount] = useState(0)
  const [deleting, setDeleting] = useState(false)
  const focusActions = useRef<'first' | 'last' | false>('first')
  const returnMenuFocus = useRef<'alias' | 'delete' | null>(null)
  const editingAlias = alias !== undefined
  const deleteFailed = deleteFailureCount > 0
  const dialogOpen = editingAlias || confirmDelete
  const portal = usePortalContainer(trigger.current)

  // The alias form and delete confirmation live in the menu's popup. Once we
  // leave the inline fallback, the portal is the only way to escape clipping.
  useAnchoredPopup({
    container: portal && dialogOpen ? portal : null,
    anchorRef: trigger,
    surfaceRef: popupSurface,
    content: dialogOpen ? (editingAlias ? alias : 'delete') : undefined,
    minMenuWidth: 240,
  })

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = undefined
  }

  useEffect(() => cancelPress, [])
  useEffect(() => {
    if (!open || dialogOpen || portal) return
    function dismiss(event: Event) {
      if (event.target instanceof Node && !item.current?.contains(event.target)) toggle(false)
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open, dialogOpen, portal, toggle])
  useEffect(() => {
    if (!open || !dialogOpen || !portal) return
    const owner = popupSurface.current?.ownerDocument
    if (!owner) return
    return observeOutsideDismiss(owner, {
      surfaces: () => [popupSurface.current, trigger.current],
      onDismiss: () => {
        if (!deletePending.current) toggle(false)
      },
    }).dispose
  }, [open, dialogOpen, portal, toggle])
  useEffect(() => {
    if (open && editingAlias) aliasInput.current?.focus()
  }, [open, editingAlias])
  useEffect(() => {
    if (open && confirmDelete) deleteCancel.current?.focus()
  }, [open, confirmDelete])
  // Focus after React commits `disabled={false}` on retryable delete failures;
  // a `requestAnimationFrame` callback can fire before commit and be ignored.
  useEffect(() => {
    if (open && confirmDelete && !deleting && deleteFailureCount > 0) {
      deleteConfirm.current?.focus()
    }
  }, [open, confirmDelete, deleting, deleteFailureCount])
  useEffect(() => {
    if (!open || dialogOpen || !returnMenuFocus.current) return
    const target = returnMenuFocus.current
    returnMenuFocus.current = null
    if (target === 'alias') aliasAction.current?.focus()
    else deleteAction.current?.focus()
  }, [open, dialogOpen])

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
    returnMenuFocus.current = null
    setAlias(undefined)
    setConfirmDelete(false)
    setDeleteFailureCount(0)
    toggle(true)
    if (open && focus) menu.current?.focus(focus)
  }

  function cancelAlias() {
    focusActions.current = false
    returnMenuFocus.current = 'alias'
    setAlias(undefined)
  }

  function startDelete() {
    returnMenuFocus.current = null
    setDeleteFailureCount(0)
    setConfirmDelete(true)
  }

  function cancelDelete() {
    if (deletePending.current) return
    focusActions.current = false
    returnMenuFocus.current = 'delete'
    setConfirmDelete(false)
    setDeleteFailureCount(0)
  }

  async function removeChat() {
    if (deletePending.current) return
    deletePending.current = true
    setDeleting(true)
    setDeleteFailureCount(0)
    const removed = await actions.remove(row).catch(() => false)
    deletePending.current = false
    if (removed) {
      setDeleting(false)
      setConfirmDelete(false)
      setDeleteFailureCount(0)
      close(true)
    } else {
      setDeleting(false)
      setDeleteFailureCount((count) => count + 1)
    }
  }

  function close(focus = false) {
    returnMenuFocus.current = null
    setConfirmDelete(false)
    setDeleteFailureCount(0)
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

  const aliasForm =
    alias === undefined ? null : (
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
    )

  const deleteForm = (
    <div
      id={id}
      className={roomClass('cwi-delete-confirm')}
      role="group"
      aria-labelledby={`${id}-delete-question`}
    >
      <p id={`${id}-delete-question`}>{t('conversations.deleteConfirm')}</p>
      <div className={roomClass('cwi-row-actions-footer')}>
        <Button
          ref={deleteCancel}
          variant="ghost"
          size="sm"
          disabled={deleting}
          onClick={cancelDelete}
        >
          {t('rooms.cancel')}
        </Button>
        <Button
          ref={deleteConfirm}
          variant="danger"
          size="sm"
          disabled={deleting}
          aria-busy={deleting || undefined}
          onClick={() => void removeChat()}
        >
          {t('conversations.deleteAction')}
        </Button>
      </div>
      {deleteFailed && (
        <p className={roomClass('cwim-error')} role="alert">
          {t('conversations.deleteFailed')}
        </p>
      )}
    </div>
  )

  const actionMenu = (
    <Menu
      id={id}
      ref={menu}
      className={roomClass('cwi-action-menu')}
      container={portal ?? undefined}
      anchor={portal ? trigger.current : undefined}
      minWidth={224}
      maxHeight={340}
      aria-label={t('conversations.moreFor', { name: row.title })}
      aria-describedby={`${id}-details`}
      initialFocus={focusActions.current}
      onDismiss={(reason) => close(reason === 'escape')}
    >
      <MenuRow
        className={roomClass('cwi-menu-action')}
        onClick={() => {
          close()
          select()
        }}
      >
        <MenuActionLabel icon={<Chat />}>{t('conversations.open')}</MenuActionLabel>
      </MenuRow>
      <MenuRow
        className={roomClass('cwi-menu-action')}
        ref={aliasAction}
        onClick={() => setAlias(actions.alias(row))}
      >
        <MenuActionLabel icon={<Pencil />}>{t('conversations.editAlias')}</MenuActionLabel>
      </MenuRow>
      <div className={roomClass('cwi-menu-separator')} role="separator" />
      <MenuRow
        className={roomClass('cwi-menu-action')}
        onClick={() => apply(() => actions.pin(row, !row.pinned))}
      >
        <MenuActionLabel icon={<Pin />}>
          {t(row.pinned ? 'conversations.unpin' : 'conversations.pin')}
        </MenuActionLabel>
      </MenuRow>
      <MenuRow
        className={roomClass('cwi-menu-action')}
        onClick={() => apply(() => actions.mute(row, !row.muted))}
      >
        <MenuActionLabel icon={<Bell />}>
          {t(row.muted ? 'conversations.unmute' : 'conversations.mute')}
        </MenuActionLabel>
      </MenuRow>
      {row.unread && (
        <MenuRow
          className={roomClass('cwi-menu-action')}
          onClick={() => apply(() => actions.read(row))}
        >
          <MenuActionLabel icon={<Check />}>{t('conversations.markRead')}</MenuActionLabel>
        </MenuRow>
      )}
      {!isRoomConversation(row) && (
        <>
          <div className={roomClass('cwi-menu-separator')} role="separator" />
          <MenuGroup>
            <MenuRow
              ref={deleteAction}
              className={roomClass('cwi-menu-action cwi-menu-danger')}
              onClick={startDelete}
            >
              <MenuActionLabel icon={<Trash />}>{t('conversations.delete')}</MenuActionLabel>
            </MenuRow>
          </MenuGroup>
        </>
      )}
      {isRoomConversation(row) && (
        <>
          <div className={roomClass('cwi-menu-separator')} role="separator" />
          <MenuGroup>
            {!row.room.archived &&
              (row.room.role !== 'member' || row.room.invite_policy !== 'admins_only') && (
                <MenuRow
                  className={roomClass('cwi-menu-action')}
                  onClick={() => {
                    close()
                    actions.room(row, 'invite')
                  }}
                >
                  <MenuActionLabel icon={<Plus />}>{t('rooms.invite')}</MenuActionLabel>
                </MenuRow>
              )}
            <MenuRow
              className={roomClass('cwi-menu-action')}
              onClick={() => {
                close()
                actions.room(row, 'manage')
              }}
            >
              <MenuActionLabel icon={<Settings />}>{t('rooms.manage')}</MenuActionLabel>
            </MenuRow>
          </MenuGroup>
        </>
      )}
    </Menu>
  )

  return (
    <li
      ref={item}
      onKeyDown={(event) => {
        if (event.defaultPrevented || guardComposition(event.nativeEvent)) return
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          if (deleting) return
          if (editingAlias) cancelAlias()
          else if (confirmDelete) cancelDelete()
          else close(true)
        }
      }}
    >
      <div
        className={roomClass('cwi-row-controls')}
        data-with-trailing={trailing ? true : undefined}
        onContextMenu={(event) => {
          event.preventDefault()
          if (deletePending.current) return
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
          if (deletePending.current) return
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
              aria-haspopup={open && dialogOpen ? undefined : 'menu'}
              aria-expanded={open}
              aria-controls={open ? id : undefined}
              aria-label={t('conversations.moreFor', { name: row.title })}
              onKeyDown={(event) => {
                if (guardComposition(event.nativeEvent) || (open && dialogOpen)) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  dismissHint()
                  show(event.key === 'ArrowUp' ? 'last' : 'first')
                }
              }}
              onClick={() => {
                dismissHint()
                if (open) {
                  if (!deletePending.current) close()
                } else show()
              }}
            >
              ⋯
            </IconButton>
          )}
        </Tooltip>
        {trailing}
      </div>
      <p id={`${id}-details`} className={roomClass('cwi-sr-only')} dir="auto">
        {metadata}
      </p>
      {open &&
        !dialogOpen &&
        (portal ? actionMenu : <div className={roomClass('cwi-row-actions')}>{actionMenu}</div>)}
      {open &&
        dialogOpen &&
        (portal ? (
          <MenuSurface
            container={portal}
            ref={popupSurface}
            className={`${positionCss.anchored} ${roomClass('cwi-alias-popover')}`}
          >
            {editingAlias ? aliasForm : deleteForm}
          </MenuSurface>
        ) : (
          <div className={roomClass('cwi-row-actions')}>
            {editingAlias ? aliasForm : deleteForm}
          </div>
        ))}
      {nested}
    </li>
  )
}

function MenuActionLabel({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <>
      <span className={roomClass('cwi-menu-icon')} aria-hidden="true">
        {icon}
      </span>
      <span>{children}</span>
    </>
  )
}
