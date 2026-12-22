import { Button } from '../primitives/index.js'
import type { ReactNode } from 'react'
import callCss from './CallBar.module.css'

export type CallBarProps = {
  ariaLabel: string
  roomLabel: string
  roomTitle: string
  onOpenRoom: () => void
  status?: ReactNode
  meta?: ReactNode
  controls?: ReactNode
  error?: string
  className?: string
  roomClassName?: string
  rowClassName?: string
  controlsClassName?: string
  errorClassName?: string
}

export function CallBar({
  ariaLabel,
  roomLabel,
  roomTitle,
  onOpenRoom,
  status,
  meta,
  controls,
  error,
  className,
  roomClassName,
  rowClassName,
  controlsClassName,
  errorClassName,
}: CallBarProps) {
  return (
    <div
      className={`${callCss.bar}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={ariaLabel}
    >
      <Button
        variant="ghost"
        size="sm"
        className={`${callCss.room}${roomClassName ? ` ${roomClassName}` : ''}`}
        onClick={onOpenRoom}
      >
        {roomLabel}
        {' · '}
        <bdi title={roomTitle}>{roomTitle}</bdi>
      </Button>
      <div className={`${callCss.row}${rowClassName ? ` ${rowClassName}` : ''}`}>
        {status}
        {meta}
        <div className={`${callCss.controls}${controlsClassName ? ` ${controlsClassName}` : ''}`}>
          {controls}
        </div>
      </div>
      {error && (
        <p className={`${callCss.error}${errorClassName ? ` ${errorClassName}` : ''}`} role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
