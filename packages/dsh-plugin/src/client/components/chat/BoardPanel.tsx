import * as React from 'react'
import { IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState, RoomBoardItemView, RoomView } from '../../types.js'
import {
  Badge,
  Button,
  CheckboxControl,
  EmptyState,
  Field,
  IconButton,
  Select,
  TextInput,
  colors,
} from '../ui.js'
import { memberId, roomMemberDisplayName, type Translate } from './shared.js'
import { boardItemKind } from './board.js'

type BoardStatus = 'todo' | 'in_progress' | 'done'

const STATUS_ORDER: BoardStatus[] = ['todo', 'in_progress', 'done']

function statusLabel(t: Translate, status: BoardStatus): string {
  return t(`room.board.status.${status}`)
}

/** Board drawer: stateless information items and stateful task items. */
export function BoardPanel(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  room: RoomView
  onClose: () => void
}): React.ReactElement {
  const { t, state, actions, room } = props
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [title, setTitle] = React.useState('')
  const [content, setContent] = React.useState('')
  const [isTask, setIsTask] = React.useState(true)
  const [status, setStatus] = React.useState<BoardStatus>('todo')
  const [assignee, setAssignee] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const board = room.board ?? []
  const detail = state.activeCoworkerId
    ? (state.details[state.activeCoworkerId] ?? null)
    : null

  const assigneeOptions = React.useMemo(() => {
    const options = [{ value: '', label: t('room.board.noAssignee') }]
    for (const member of room.members) {
      const id = memberId(member)
      if (!id) continue
      options.push({
        value: id,
        label: roomMemberDisplayName(
          t,
          state.activeCoworkerId ?? '',
          member,
          detail,
          state.userProfile.name,
        ),
      })
    }
    return options
  }, [room.members, state.activeCoworkerId, detail, state.userProfile.name, t])

  const assigneeName = (id: string): string => {
    if (!id) return ''
    const member = room.members.find((candidate) => memberId(candidate) === id)
    if (!member) return id
    return roomMemberDisplayName(
      t,
      state.activeCoworkerId ?? '',
      member,
      detail,
      state.userProfile.name,
    )
  }

  const resetForm = (): void => {
    setEditingId(null)
    setTitle('')
    setContent('')
    setIsTask(true)
    setStatus('todo')
    setAssignee('')
  }

  const startEdit = (item: RoomBoardItemView): void => {
    setEditingId(item.id)
    setTitle(item.title)
    setContent(item.content ?? '')
    setIsTask(item.status !== null)
    setStatus((item.status as BoardStatus | null) ?? 'todo')
    setAssignee(item.assignee_id ?? '')
  }

  const save = async (): Promise<void> => {
    if (!title.trim() || saving) return
    setSaving(true)
    setError(null)
    try {
      await actions.saveBoardItem(room.id, {
        ...(editingId ? { id: editingId } : {}),
        title: title.trim(),
        content,
        status: isTask ? status : null,
        ...(assignee ? { assigneeId: assignee } : {}),
      })
      resetForm()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }

  const cycle = async (item: RoomBoardItemView): Promise<void> => {
    const current = (item.status as BoardStatus | null) ?? 'todo'
    const next = STATUS_ORDER[(STATUS_ORDER.indexOf(current) + 1) % STATUS_ORDER.length]!
    try {
      await actions.saveBoardItem(room.id, {
        id: item.id,
        title: item.title,
        content: item.content ?? '',
        status: next,
        ...(item.assignee_id ? { assigneeId: item.assignee_id } : {}),
      })
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const remove = async (item: RoomBoardItemView): Promise<void> => {
    try {
      await actions.deleteBoardItem(room.id, item.id)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    React.createElement(
      'div',
      { style: { fontSize: 11, color: colors.labelSecondary, lineHeight: 1.5 } },
      t('room.board.hint'),
    ),
    React.createElement(
      'section',
      {
        className: 'cw-card',
        style: { display: 'flex', flexDirection: 'column', gap: 8 },
      },
      React.createElement(
        'strong',
        { style: { fontSize: 13 } },
        editingId ? t('room.board.editItem') : t('room.board.addItem'),
      ),
      React.createElement(
        Field,
        { label: t('room.board.title') },
        React.createElement(TextInput, {
          value: title,
          placeholder: t('room.board.titlePlaceholder'),
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => setTitle(event.target.value),
        }),
      ),
      React.createElement(
        Field,
        { label: t('room.board.content') },
        React.createElement(TextInput, {
          value: content,
          placeholder: t('room.board.contentPlaceholder'),
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            setContent(event.target.value),
        }),
      ),
      React.createElement(CheckboxControl, {
        label: t('room.board.asTask'),
        checked: isTask,
        onChange: setIsTask,
      }),
      isTask
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              Field,
              { label: t('room.board.status') },
              React.createElement(Select, {
                value: status,
                ariaLabel: t('room.board.status'),
                size: 'sm',
                onChange: (value) => setStatus(value as BoardStatus),
                options: STATUS_ORDER.map((option) => ({
                  value: option,
                  label: statusLabel(t, option),
                })),
              }),
            ),
            React.createElement(
              Field,
              { label: t('room.board.assignee') },
              React.createElement(Select, {
                value: assignee || '__none__',
                ariaLabel: t('room.board.assignee'),
                size: 'sm',
                onChange: (value) => setAssignee(value === '__none__' ? '' : value),
                options: assigneeOptions.map((option) => ({
                  value: option.value || '__none__',
                  label: option.label,
                })),
              }),
            ),
          )
        : null,
      error
        ? React.createElement(
            'div',
            { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
            error,
          )
        : null,
      React.createElement(
        'div',
        { style: { display: 'flex', gap: 6 } },
        React.createElement(
          Button,
          {
            small: true,
            primary: true,
            disabled: !title.trim() || saving,
            onClick: () => void save(),
          },
          saving ? t('settings.saving') : t('room.board.save'),
        ),
        editingId
          ? React.createElement(
              Button,
              { small: true, variant: 'ghost', onClick: resetForm },
              t('room.cancel'),
            )
          : null,
      ),
    ),
    board.length === 0
      ? React.createElement(EmptyState, null, t('room.board.empty'))
      : board.map((item) => {
          const kind = boardItemKind(item)
          return React.createElement(
            'article',
            {
              key: item.id,
              className: 'cw-card',
              style: { display: 'flex', flexDirection: 'column', gap: 5 },
            },
            React.createElement(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              React.createElement(
                'strong',
                { style: { flex: 1, minWidth: 0, fontSize: 13 } },
                item.title,
              ),
              kind === 'info'
                ? React.createElement(Badge, { tone: 'neutral' }, t('room.board.info'))
                : React.createElement(
                    Badge,
                    {
                      tone:
                        item.status === 'done'
                          ? 'success'
                          : item.status === 'in_progress'
                            ? 'brand'
                            : 'neutral',
                    },
                    statusLabel(t, (item.status ?? 'todo') as BoardStatus),
                  ),
              React.createElement(
                IconButton,
                { title: t('room.board.delete'), onClick: () => void remove(item) },
                React.createElement(IconTrashOutlineRegular, { size: 13 }),
              ),
            ),
            item.content
              ? React.createElement(
                  'div',
                  { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.55 } },
                  item.content,
                )
              : null,
            React.createElement(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flexWrap: 'wrap',
                  marginTop: 2,
                },
              },
              kind === 'task'
                ? React.createElement(
                    Button,
                    { small: true, variant: 'ghost', onClick: () => void cycle(item) },
                    t('room.board.advance'),
                  )
                : null,
              item.assignee_id
                ? React.createElement(
                    Badge,
                    { tone: 'brand' },
                    `${t('room.board.assignee')}: ${assigneeName(item.assignee_id)}`,
                  )
                : null,
              React.createElement('span', { style: { flex: 1 } }),
              React.createElement(
                Button,
                { small: true, variant: 'ghost', onClick: () => startEdit(item) },
                t('room.board.edit'),
              ),
            ),
          )
        }),
  )
}
