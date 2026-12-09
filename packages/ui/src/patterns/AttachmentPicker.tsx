import { useRef, type ReactNode } from 'react'
import { Button } from '../primitives/Button.js'
import { IconButton } from '../primitives/IconButton.js'
import { AttachmentItem, AttachmentStrip } from './AttachmentStrip.js'
import css from './AttachmentPicker.module.css'

/** A file chosen for sending but not uploaded yet. `key` is a stable list
    key assigned once, when the entry is added. */
export type PendingAttachment = { key: number; file: File }

/** True when any pending entry exceeds `maxBytes`. Pages reuse this to gate
    submitting while `PendingAttachments` renders the matching alert. */
export function hasOversizeAttachments(
  entries: readonly PendingAttachment[],
  maxBytes: number,
): boolean {
  return entries.some(({ file }) => file.size > maxBytes)
}

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB']

function formatAttachmentSize(size: number): string {
  if (size < 1024) return `${size} B`
  let value = size
  let unit = -1
  do {
    value /= 1024
    unit += 1
  } while (value >= 1024 && unit < BYTE_UNITS.length - 1)
  const rounded = value >= 100 ? Math.round(value) : Number(value.toFixed(1))
  return `${rounded} ${BYTE_UNITS[unit]}`
}

function attachmentBadge(name: string): string {
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.slice(dot + 1) : ''
  return (extension || 'file').slice(0, 5).toUpperCase()
}

/** Hidden file input plus the trigger button. The picker enforces the
    remaining capacity by dropping selections beyond `maxCount`, keeps list
    keys stable across additions, and clears the input so picking the same
    file twice still fires `onChange`. Pending state stays with the page. */
export function AttachmentPicker({
  label,
  count = 0,
  maxCount = 8,
  multiple = true,
  accept,
  disabled,
  onAdd,
}: {
  label: ReactNode
  count?: number
  maxCount?: number
  multiple?: boolean
  accept?: string
  disabled?: boolean
  onAdd: (added: readonly PendingAttachment[]) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const nextKey = useRef(0)
  const room = Math.max(0, maxCount - count)
  return (
    <>
      <input
        type="file"
        ref={input}
        hidden
        multiple={multiple}
        accept={accept}
        disabled={disabled}
        onChange={(event) => {
          const added = Array.from(event.currentTarget.files ?? [], (file) => ({
            key: nextKey.current++,
            file,
          })).slice(0, room)
          if (added.length > 0) onAdd(added)
          event.currentTarget.value = ''
        }}
      />
      <Button type="button" disabled={disabled} onClick={() => input.current?.click()}>
        {label}
      </Button>
    </>
  )
}

/** The pending list for `AttachmentPicker` selections: one removable chip per
    entry — extension badge, truncated name, human-readable size, and an icon
    removal button named by `removeLabel` — plus the oversize alert. Entries
    beyond `maxBytes` are highlighted individually. Pending state stays with
    the page. */
export function PendingAttachments({
  entries,
  onRemove,
  removeLabel,
  disabled,
  maxBytes,
  sizeError,
  className,
}: {
  entries: readonly PendingAttachment[]
  onRemove: (entry: PendingAttachment) => void
  removeLabel: (file: File) => string
  disabled?: boolean
  maxBytes?: number
  sizeError?: ReactNode
  className?: string
}) {
  const oversize = maxBytes !== undefined && hasOversizeAttachments(entries, maxBytes)
  return (
    <>
      {entries.length > 0 && (
        <AttachmentStrip className={className}>
          {entries.map((entry) => (
            <AttachmentItem
              key={entry.key}
              className={css.entry}
              data-oversize={
                (maxBytes !== undefined && entry.file.size > maxBytes) || undefined
              }
            >
              <span className={css.badge} aria-hidden="true">
                {attachmentBadge(entry.file.name)}
              </span>
              <bdi className={css.name} title={entry.file.name}>
                {entry.file.name}
              </bdi>
              <span className={css.size}>{formatAttachmentSize(entry.file.size)}</span>
              <IconButton
                disabled={disabled}
                aria-label={removeLabel(entry.file)}
                onClick={() => onRemove(entry)}
              >
                ×
              </IconButton>
            </AttachmentItem>
          ))}
        </AttachmentStrip>
      )}
      {oversize && sizeError && (
        <p className={css.error} role="alert">
          {sizeError}
        </p>
      )}
    </>
  )
}
