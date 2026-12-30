import { forwardRef, type TextareaHTMLAttributes } from 'react'
import { CodeEditorField } from '@coworker/ui/patterns'
import { useAdminI18n } from '../i18n/admin'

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
    const { t } = useAdminI18n()
    return (
      <CodeEditorField
        {...props}
        ref={ref}
        renderSummary={
          showSummary ? (counts) => t('identity.lines_lines_blank_blank_lines', counts) : undefined
        }
      />
    )
  },
)
