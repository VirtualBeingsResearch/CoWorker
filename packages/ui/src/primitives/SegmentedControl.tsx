import { useId, type ReactNode } from 'react'
import css from './SegmentedControl.module.css'

type Segment<Value extends string> = {
  value: Value
  label: ReactNode
  description?: ReactNode
  disabled?: boolean
}

export function SegmentedControl<Value extends string>({
  options,
  value,
  onChange,
  label,
  className,
  name,
  disabled,
}: {
  options: readonly Segment<Value>[]
  value: NoInfer<Value>
  onChange: (value: NoInfer<Value>) => void
  label: string
  className?: string
  name?: string
  disabled?: boolean
}) {
  const id = useId()
  return (
    <div
      className={[css.group, className].filter(Boolean).join(' ')}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      data-cw-segmented
    >
      {options.map((option, index) => {
        const labelId = `${id}-${index}-label`
        const descriptionId = `${id}-${index}-description`
        return (
          <label key={option.value} className={css.option} data-cw-segment>
            <input
              className={css.input}
              type="radio"
              name={name ?? id}
              value={option.value}
              checked={value === option.value}
              disabled={disabled || option.disabled}
              aria-labelledby={labelId}
              aria-describedby={option.description != null ? descriptionId : undefined}
              onChange={() => onChange(option.value)}
            />
            <span className={css.surface} data-cw-segment-surface>
              <span id={labelId}>{option.label}</span>
              {option.description != null && <small id={descriptionId}>{option.description}</small>}
            </span>
          </label>
        )
      })}
    </div>
  )
}
