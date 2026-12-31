import { type ReactNode } from 'react'
import { Pill } from '../primitives/Pill.js'
import css from './FilterBar.module.css'

export type FilterBarOption<Value extends string> = {
  value: Value
  label: ReactNode
  disabled?: boolean
}

export function FilterBar<Value extends string>({
  label,
  className,
  activeClassName,
  appearance,
  value,
  options,
  onChange,
}: {
  label: string
  className?: string
  activeClassName?: string
  appearance?: 'default' | 'inherit'
  value: Value
  options: readonly FilterBarOption<Value>[]
  onChange: (value: Value) => void
}) {
  return (
    <div className={[css.bar, className].filter(Boolean).join(' ')} role="group" aria-label={label}>
      {options.map((option) => (
        <Pill
          key={option.value}
          pressed={value === option.value}
          disabled={option.disabled}
          appearance={appearance}
          className={value === option.value ? activeClassName : undefined}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </Pill>
      ))}
    </div>
  )
}
