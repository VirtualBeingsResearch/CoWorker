import css from './Chat.module.css'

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
