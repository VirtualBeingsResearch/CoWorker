import { forwardRef, type TextareaHTMLAttributes } from 'react'
import { CodeEditorField } from '@coworker/ui/patterns'
import { t } from '../i18n/admin'

type LineNumberTextareaProps = Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'value' | 'defaultValue'
> & {
  value: string
  wrapperClassName?: string
  showSummary?: boolean
}

export const LineNumberTextarea = forwardRef<HTMLTextAreaElement, LineNumberTextareaProps>(
  function LineNumberTextarea({ showSummary = true, ...props }, ref) {
    return (
      <CodeEditorField
        {...props}
        ref={ref}
        renderSummary={
          showSummary ? (counts) => t('{{lines}} 行 · {{blank}} 个空白行', counts) : undefined
        }
      />
    )
  },
)
