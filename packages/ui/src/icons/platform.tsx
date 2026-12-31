/*
 * The marks the interface draws with. They are lines, and they stand for
 * things — a document, a folder, a notice — and never for a kind of
 * collaborator: a person and a partner are shown by the same avatar, the
 * same name, the same hand, and there is no mark here that could be put on
 * one of them and not the other.
 */
import type { ReactNode, SVGProps } from 'react'

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'width' | 'height'> & {
  size?: number
}

const line = ({ size = 16, strokeWidth = 1.7, ...props }: IconProps, body: ReactNode) => (
  <svg
    aria-hidden="true"
    focusable="false"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth}
    strokeLinecap="round"
    strokeLinejoin="round"
    {...props}
  >
    {body}
  </svg>
)

export const Chevron = (p: IconProps) => line(p, <path d="M9 6l6 6-6 6" />)
export const ChevronDown = (p: IconProps) => line(p, <path d="M6 9l6 6 6-6" />)
export const Plus = (p: IconProps) => line(p, <path d="M12 5v14M5 12h14" />)
export const Close = (p: IconProps) => line(p, <path d="M6 6l12 12M18 6L6 18" />)
export const Check = (p: IconProps) => line(p, <path d="M5 12l5 5L20 7" />)
export const Search = (p: IconProps) =>
  line(p, <path d="M11 4a7 7 0 015.6 11.2L21 19.6M4 11a7 7 0 017-7M4 11a7 7 0 007 7" />)
export const Inbox = (p: IconProps) => line(p, <path d="M4 5h16v14H4zM4 13h5l1.5 2.5h3L15 13h5" />)
export const Settings = (p: IconProps) =>
  line(
    p,
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8" />
    </>,
  )
export const Doc = (p: IconProps) => line(p, <path d="M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6" />)
export const Chat = (p: IconProps) => line(p, <path d="M4 5h16v11H9l-5 4z" />)
export const Board = (p: IconProps) => line(p, <path d="M4 4h5v13H4zM10 4h5v9h-5zM16 4h4v16h-4z" />)
export const Folder = (p: IconProps) => line(p, <path d="M3 6h6l2 2h10v11H3z" />)
export const File = (p: IconProps) => line(p, <path d="M6 3h8l4 4v14H6zM14 3v4h4" />)
export const Link = (p: IconProps) =>
  line(
    p,
    <path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1.5 1.5M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1.5-1.5" />,
  )
export const Pencil = (p: IconProps) => line(p, <path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4" />)
export const Backref = (p: IconProps) => line(p, <path d="M9 7L4 12l5 5M4 12h11a5 5 0 005-5V6" />)
export const Comment = (p: IconProps) => line(p, <path d="M4 5h16v11H9l-5 4zM8 9h8M8 12h5" />)
export const Bell = (p: IconProps) =>
  line(p, <path d="M6 16V11a6 6 0 0112 0v5l2 2H4zM10 20a2 2 0 004 0" />)
export const Lock = (p: IconProps) => line(p, <path d="M6 11h12v9H6zM9 11V8a3 3 0 016 0v3" />)
export const Host = (p: IconProps) =>
  line(
    p,
    <>
      <rect x="4" y="4" width="16" height="6" rx="1.5" />
      <rect x="4" y="14" width="16" height="6" rx="1.5" />
      <path d="M8 7h.01M8 17h.01" />
    </>,
  )
export const Signal = (p: IconProps) => line(p, <path d="M5 18v-2M10 18v-6M15 18V9M20 18V5" />)
export const Mic = (p: IconProps) =>
  line(p, <path d="M12 4a3 3 0 013 3v5a3 3 0 01-6 0V7a3 3 0 013-3zM6 11a6 6 0 0012 0M12 17v4" />)
export const Camera = (p: IconProps) => line(p, <path d="M3 7h11v10H3zM14 11l7-4v10l-7-4" />)
export const Screen = (p: IconProps) => line(p, <path d="M3 5h18v12H3zM9 21h6M12 17v4" />)
export const HangUp = (p: IconProps) =>
  line(p, <path d="M4 14a12 5 0 0116 0M4 14l-1-3 4-2 1.5 3M20 14l1-3-4-2-1.5 3" />)
export const Drag = (p: IconProps) =>
  line(p, <path d="M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01" />)
export const Out = (p: IconProps) => line(p, <path d="M14 5h5v5M19 5l-8 8M11 6H6v12h12v-5" />)
export const Upload = (p: IconProps) => line(p, <path d="M12 16V4M7 9l5-5 5 5M5 16v4h14v-4" />)
export const Download = (p: IconProps) => line(p, <path d="M12 4v12M7 11l5 5 5-5M5 16v4h14v-4" />)
export const Copy = (p: IconProps) => line(p, <path d="M9 9h11v11H9zM5 15H4V4h11v1" />)
export const Alert = (p: IconProps) => line(p, <path d="M12 4l9 16H3zM12 10v4M12 17h.01" />)
export const Retry = (p: IconProps) => line(p, <path d="M20 12a8 8 0 11-2.3-5.7M20 4v5h-5" />)
export const Move = (p: IconProps) =>
  line(p, <path d="M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4" />)
export const Home = (p: IconProps) => line(p, <path d="M4 11l8-7 8 7v9H4zM10 20v-6h4v6" />)
export const Tag = (p: IconProps) => line(p, <path d="M4 4h7l9 9-7 7-9-9zM8 8h.01" />)
export const Clock = (p: IconProps) => line(p, <path d="M12 3a9 9 0 109 9M12 7v5l3 2" />)
export const User = (p: IconProps) =>
  line(
    p,
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 20a8 8 0 0116 0" />
    </>,
  )
export const Globe = (p: IconProps) =>
  line(
    p,
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18" />
    </>,
  )
export const Proposal = (p: IconProps) => line(p, <path d="M7 3h10v18H7zM10 8h4M10 12h4M10 16h2" />)
export const Eye = (p: IconProps) =>
  line(
    p,
    <>
      <path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="3" />
    </>,
  )
export const EyeOff = (p: IconProps) =>
  line(
    p,
    <>
      <path d="M4 5l16 14" />
      <path d="M9.5 6.3A9.6 9.6 0 0112 6c5.5 0 9 6 9 6a17.6 17.6 0 01-2.7 3.3M6.3 8.2C4.3 9.7 3 12 3 12s3.5 6 9 6c1.4 0 2.6-.3 3.7-.9" />
      <path d="M10 10.1a2.8 2.8 0 003.9 3.9" />
    </>,
  )
export const List = (p: IconProps) =>
  line(p, <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />)
export const Columns = (p: IconProps) => line(p, <path d="M4 5h16v14H4zM10 5v14M16 5v14" />)
export const Table = (p: IconProps) => line(p, <path d="M4 5h16v14H4zM4 10h16M4 15h16M10 5v14" />)
export const Trash = (p: IconProps) => line(p, <path d="M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13" />)
