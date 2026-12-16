import type { ReactNode } from 'react'
import gridCss from './ParticipantGrid.module.css'

export function ParticipantGrid({
  label,
  children,
  className,
}: {
  label: string
  children: ReactNode
  className?: string
}) {
  return (
    <ul
      className={`${gridCss.grid}${className ? ` ${className}` : ''}`}
      aria-label={label}
    >
      {children}
    </ul>
  )
}
