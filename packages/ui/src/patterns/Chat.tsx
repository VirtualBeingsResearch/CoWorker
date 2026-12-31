import type { FormEventHandler, ReactNode } from 'react'
import { useFileDrop } from '../hooks/fileDrop.js'
import { Button, type ButtonProps } from '../primitives/Button.js'
import css from './Chat.module.css'
import { InlineRichEditor, type InlineRichEditorProps } from './InlineRichEditor.js'

export type ChatComposerDropProps = {
  disabled?: boolean
  label?: string
  onDropFiles: (files: readonly File[]) => void
}

export type ChatComposerProps = {
  className?: string
  surfaceClassName?: string
  actionsClassName?: string
  onSubmit: FormEventHandler<HTMLFormElement>
  editor: InlineRichEditorProps
  header?: ReactNode
  label?: ReactNode
  send: Omit<ButtonProps, 'type' | 'variant'>
  /** Extra controls, such as an attachment picker or mention trigger, rendered
      beside the send button inside the actions row. */
  tools?: ReactNode
  drop?: ChatComposerDropProps
  children?: ReactNode
}

export function ChatComposer({
  className,
  surfaceClassName,
  actionsClassName,
  onSubmit,
  editor,
  header,
  label,
  send,
  tools,
  drop,
  children,
}: ChatComposerProps) {
  const fileDrop = useFileDrop({
    disabled: !drop || drop.disabled,
    onDropFiles: drop?.onDropFiles ?? (() => {}),
  })
  const action = <Button {...send} type="submit" variant="primary" />
  const actions =
    tools || actionsClassName ? (
      <div className={actionsClassName}>
        {tools}
        {action}
      </div>
    ) : (
      action
    )
  const fields = (
    <>
      {label}
      {header}
      <InlineRichEditor {...editor} />
      {actions}
    </>
  )
  return (
    <form
      className={[css.composer, className].filter(Boolean).join(' ')}
      onSubmit={onSubmit}
      data-cw-chat-composer
      data-drop-active={fileDrop.active || undefined}
      {...(drop ? fileDrop.handlers : {})}
    >
      {surfaceClassName ? <div className={surfaceClassName}>{fields}</div> : fields}
      {fileDrop.active && drop?.label && (
        <div className={css.dropBanner} aria-hidden="true">
          {drop.label}
        </div>
      )}
      {children}
    </form>
  )
}

export function JumpToBottomButton({
  label,
  className,
  onClick,
}: {
  label: string
  className?: string
  onClick: () => void
}) {
  return (
    <Button
      type="button"
      className={[css.jumpButton, className].filter(Boolean).join(' ')}
      onClick={onClick}
    >
      {label}
    </Button>
  )
}

export { ChatMessageText } from './ChatMessageText.js'
