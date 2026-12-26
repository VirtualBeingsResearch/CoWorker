import { useRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { Button } from '../primitives/Button.js'
import { IconButton } from '../primitives/IconButton.js'
import { AttachmentItem, AttachmentStrip } from './AttachmentStrip.js'
import css from './AttachmentPicker.module.css'

/** A file chosen for sending but not uploaded yet. `key` is a stable list
    key assigned once, when the entry is added. */
export type PendingAttachment = { key: number; file: File }

let nextAttachmentKey = 1

/** Wrap raw File instances (from picker, paste, or drop) with unique,
    collision-free list keys, optionally capped to remaining capacity `room`. */
export function createPendingAttachments(
  files: readonly File[],
  room?: number,
): PendingAttachment[] {
  const limited = room === undefined ? files : files.slice(0, Math.max(0, room))
  return limited.map((file) => ({ key: nextAttachmentKey++, file }))
}

/** True when any pending entry exceeds `maxBytes`. Pages reuse this to gate
    submitting while `PendingAttachments` renders the matching alert. */
export function hasOversizeAttachments(
  entries: readonly PendingAttachment[],
  maxBytes: number,
): boolean {
  return entries.some(({ file }) => file.size > maxBytes)
}

const BYTE_UNITS = ['KB', 'MB', 'GB', 'TB']

/** Human-readable attachment size, shared with the IM attachment cards. */
export function formatAttachmentSize(size: number): string {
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

/** One informative attachment chip: an extension badge, a one-line truncated
    name with the full name on hover, and a human-readable size. Compose it in
    an `AttachmentStrip`; `actions` adds trailing controls such as removal or
    download, and native `li` attributes (for example `data-oversize`) pass
    through. */
export function AttachmentChip({
  name,
  size,
  actions,
  className,
  ...props
}: ComponentPropsWithoutRef<'li'> & {
  name: string
  size?: number
  actions?: ReactNode
}) {
  return (
    <AttachmentItem {...props} className={[css.entry, className].filter(Boolean).join(' ')}>
      <span className={css.badge} aria-hidden="true">
        {attachmentBadge(name)}
      </span>
      <bdi className={css.name} title={name}>
        {name}
      </bdi>
      {size !== undefined && <span className={css.size}>{formatAttachmentSize(size)}</span>}
      {actions}
    </AttachmentItem>
  )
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
          const added = createPendingAttachments(Array.from(event.currentTarget.files ?? []), room)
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
        <AttachmentStrip className={[className, css.scroll].filter(Boolean).join(' ')}>
          {entries.map((entry) => (
            <AttachmentChip
              key={entry.key}
              name={entry.file.name}
              size={entry.file.size}
              data-oversize={(maxBytes !== undefined && entry.file.size > maxBytes) || undefined}
              actions={
                <IconButton
                  disabled={disabled}
                  aria-label={removeLabel(entry.file)}
                  onClick={() => onRemove(entry)}
                >
                  ×
                </IconButton>
              }
            />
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
