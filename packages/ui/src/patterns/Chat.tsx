import type { ComponentPropsWithRef, FormEventHandler, ReactNode } from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Button, type ButtonProps } from '../primitives/Button.js'
import { Textarea } from '../primitives/FormControl.js'

type ChatComposerProps = {
  className?: string
  surfaceClassName?: string
  actionsClassName?: string
  onSubmit: FormEventHandler<HTMLFormElement>
  input: ComponentPropsWithRef<typeof Textarea>
  label?: ReactNode
  send: Omit<ButtonProps, 'type' | 'variant'>
  /** Extra controls, such as an attachment picker, rendered beside the send
      button inside the actions row. */
  tools?: ReactNode
  children?: ReactNode
}

export function ChatComposer({
  className,
  surfaceClassName,
  actionsClassName,
  onSubmit,
  input,
  label,
  send,
  tools,
  children,
}: ChatComposerProps) {
  const { guards: guardComposition } = useCompositionGuard()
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
      <Textarea
        {...input}
        onKeyDown={
          input.onKeyDown
            ? (event) => {
                if (!guardComposition(event.nativeEvent)) input.onKeyDown?.(event)
              }
            : undefined
        }
      />
      {actions}
    </>
  )
  return (
    <form className={className} onSubmit={onSubmit} data-cw-chat-composer>
      {surfaceClassName ? <div className={surfaceClassName}>{fields}</div> : fields}
      {children}
    </form>
  )
}

export { ChatMessageText } from './ChatMessageText.js'
