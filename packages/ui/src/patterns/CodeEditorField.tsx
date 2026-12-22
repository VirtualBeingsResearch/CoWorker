import { forwardRef, useRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import css from './CodeEditorField.module.css'

type CodeEditorFieldProps = Omit<ComponentPropsWithoutRef<'textarea'>, 'value' | 'defaultValue'> & {
  value: string
  wrapperClassName?: string
  renderSummary?: (counts: { lines: number; blank: number }) => ReactNode
}

export const CodeEditorField = forwardRef<HTMLTextAreaElement, CodeEditorFieldProps>(
  function CodeEditorField(
    { value: text, onScroll, wrapperClassName, renderSummary, ...props },
    ref,
  ) {
    const gutter = useRef<HTMLDivElement>(null)
    const lines = text.split('\n')
    const summary = renderSummary?.({
      lines: text ? lines.length : 0,
      blank: text ? lines.filter((line) => !line.trim()).length : 0,
    })

    return (
      <div className={[css.field, 'line-number-field', wrapperClassName].filter(Boolean).join(' ')}>
        <div className={`${css.editor} line-number-editor`}>
          <div className={`${css.gutter} line-number-gutter`} ref={gutter} aria-hidden="true">
            {lines.map((line, index) => (
              <span data-blank={!line.trim() || undefined} key={index}>
                {index + 1}
              </span>
            ))}
          </div>
          <textarea
            wrap="off"
            {...props}
            ref={ref}
            value={text}
            onScroll={(event) => {
              if (gutter.current) gutter.current.scrollTop = event.currentTarget.scrollTop
              onScroll?.(event)
            }}
          />
        </div>
        {summary != null && <small className={css.summary}>{summary}</small>}
      </div>
    )
  },
)
