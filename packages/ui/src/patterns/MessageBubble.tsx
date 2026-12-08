import type { ReactNode } from 'react'
import { ChatMessageText } from './ChatMessageText.js'

type MessageBubbleProps = { className?: string; text: string } & (
  { as?: 'article'; header?: ReactNode; attachments?: ReactNode } | { as: 'p'; hideEmpty?: boolean }
)

export function MessageBubble({ className, text, ...props }: MessageBubbleProps) {
  if (props.as === 'p') {
    if (props.hideEmpty && !text) return null
    return <ChatMessageText className={className}>{text}</ChatMessageText>
  }
  return (
    <article className={className}>
      {props.header}
      {text && <ChatMessageText as="span">{text}</ChatMessageText>}
      {props.attachments}
    </article>
  )
}
