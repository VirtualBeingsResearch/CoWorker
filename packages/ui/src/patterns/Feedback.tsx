import feedbackCss from './Feedback.module.css'

export function Feedback({ text }: { text?: string }) {
  return (
    <p className={feedbackCss.feedback} role="status">
      {text}
    </p>
  )
}
