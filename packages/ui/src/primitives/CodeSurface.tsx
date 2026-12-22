import { useScrollableRegion } from '../hooks/scrollableRegion.js'
import css from './CodeSurface.module.css'

export function CodeSurface({ text, label }: { text: string; label: string }) {
  const { viewport, content } = useScrollableRegion<HTMLPreElement, HTMLElement>({ label }, 'both')
  return (
    <pre ref={viewport} className={css.surface} data-cw-scroll="overlay">
      <code ref={content} className={css.block}>
        {text}
      </code>
    </pre>
  )
}
