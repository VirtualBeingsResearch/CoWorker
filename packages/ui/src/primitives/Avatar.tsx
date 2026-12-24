import css from './Avatar.module.css'

const GROUNDS = [
  'sky',
  'teal',
  'amber',
  'lime',
  'peach',
  'lavender',
  'cube-blue',
  'cube-green',
  'cube-orange',
  'cube-red',
  'cube-yellow',
  'accent',
] as const

export function avatarInitials(name: string): string {
  const word = name.trim()
  if (!word) return '?'
  return (Array.from(word)[0] ?? '?').toUpperCase()
}

export function avatarGround(id: string): (typeof GROUNDS)[number] {
  let sum = 0
  for (const letter of id) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0
  return GROUNDS[sum % GROUNDS.length] ?? 'sky'
}

export interface AvatarProps {
  name: string
  id: string
  size?: number
  className?: string
  /** Overrides the computed initial, for call sites that render a fixed wordmark. */
  initials?: string
}

/** A collaborator's initial on a ground chosen from the id alone. */
export function Avatar({ name, id, size = 24, className, initials }: AvatarProps) {
  return (
    <span
      className={[css.avatar, className].filter(Boolean).join(' ')}
      data-cw-avatar={avatarGround(id)}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(11, Math.round(size * 0.46)),
      }}
      aria-hidden="true"
    >
      {initials ?? avatarInitials(name)}
    </span>
  )
}
