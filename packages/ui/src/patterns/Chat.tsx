import type { ComponentPropsWithRef, FormEventHandler, ReactNode } from 'react'
import { Button, type ButtonProps } from '../primitives/Button.js'
import { Textarea } from '../primitives/FormControl.js'
import css from './Chat.module.css'

type ChatComposerProps = {
  className?: string
  surfaceClassName?: string
  actionsClassName?: string
  onSubmit: FormEventHandler<HTMLFormElement>
  input: ComponentPropsWithRef<typeof Textarea>
  label?: ReactNode
  send: Omit<ButtonProps, 'type' | 'variant'>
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
  children,
}: ChatComposerProps) {
  const action = <Button {...send} type="submit" variant="primary" />
  const fields = (
    <>
      {label}
      <Textarea {...input} />
      {actionsClassName ? <div className={actionsClassName}>{action}</div> : action}
    </>
  )
  return (
    <form className={className} onSubmit={onSubmit} data-cw-chat-composer>
      {surfaceClassName ? <div className={surfaceClassName}>{fields}</div> : fields}
      {children}
    </form>
  )
}

export function ChatMessageText({
  as: Element = 'p',
  className,
  children,
}: {
  as?: 'p' | 'span'
  className?: string
  children: string
}) {
  return (
    <Element className={[css.messageText, className].filter(Boolean).join(' ')} dir="auto">
      {children}
    </Element>
  )
}
