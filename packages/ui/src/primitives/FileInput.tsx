import { forwardRef, useCallback, useRef, useState } from 'react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { Button, type ButtonProps } from './Button.js'
import css from './FileInput.module.css'

export type FileInputProps = Omit<
  ComponentPropsWithoutRef<'input'>,
  'type' | 'hidden' | 'children' | 'className'
> & {
  /** Visible text of the trigger button, in the page's locale. */
  browseLabel: ReactNode
  className?: string
  buttonVariant?: ButtonProps['variant']
  buttonSize?: ButtonProps['size']
  /** Whether the chosen file name is shown beside the trigger. */
  showName?: boolean
}

/** A single-file form field. A hidden native input keeps `name`, `accept`,
    `required` and the FormData contract; a styled trigger button opens the
    picker and the chosen file name is shown beside it. The displayed name
    comes from the last change event, so remount the field (for example with
    a new `key`) when the surrounding form is reset programmatically. */
export const FileInput = forwardRef<HTMLInputElement, FileInputProps>(function FileInput(
  {
    browseLabel,
    className,
    disabled,
    onChange,
    buttonVariant,
    buttonSize,
    showName = true,
    ...props
  },
  ref,
) {
  const input = useRef<HTMLInputElement | null>(null)
  const [name, setName] = useState<string | null>(null)
  const attach = useCallback(
    (node: HTMLInputElement | null) => {
      input.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref],
  )
  return (
    <span className={[css.field, className].filter(Boolean).join(' ')} data-cw-file-input>
      <input
        {...props}
        ref={attach}
        type="file"
        hidden
        disabled={disabled}
        onChange={(event) => {
          setName(event.currentTarget.files?.[0]?.name ?? null)
          onChange?.(event)
        }}
      />
      <Button
        type="button"
        disabled={disabled}
        variant={buttonVariant}
        size={buttonSize}
        onClick={() => input.current?.click()}
      >
        {browseLabel}
      </Button>
      {showName && name && <span className={css.name}>{name}</span>}
    </span>
  )
})
