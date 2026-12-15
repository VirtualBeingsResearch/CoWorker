import type { SVGProps } from 'react'

type DshIconProps = SVGProps<SVGSVGElement> & { size?: number }

function Icon({ size = 16, children, ...rest }: DshIconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  )
}

const round = { strokeLinecap: 'round', strokeLinejoin: 'round' } as const

export function SearchIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M11.9529 6.493C11.9529 3.5297 9.5506 1.1274 6.5873 1.1274C3.6239 1.1274 1.2217 3.5297 1.2217 6.493C1.2217 9.4564 3.6239 11.8586 6.5873 11.8586C9.5506 11.8586 11.9529 9.4564 11.9529 6.493Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path d="M10.2991 10.3933L14.7783 14.8725" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function PlusIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2L8 14" stroke="currentColor" strokeWidth="1" {...round} />
      <path d="M2 8L14 8" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function CloseIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 2.5L13.5 13.5" stroke="currentColor" strokeWidth="1" {...round} />
      <path d="M13.5 2.5L2.5 13.5" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function ChevronDownIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M4 6L7.2929 9.2929C7.6834 9.6834 8.3166 9.6834 8.7071 9.2929L12 6"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function ChevronUpIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M12 10L8.7071 6.7071C8.3166 6.3166 7.6834 6.3166 7.2929 6.7071L4 10"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function ChevronRightIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M6 12L9.2929 8.7071C9.6834 8.3166 9.6834 7.6834 9.2929 7.2929L6 4"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function MoreIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M3 9C3.5523 9 4 8.5523 4 8C4 7.4477 3.5523 7 3 7C2.4477 7 2 7.4477 2 8C2 8.5523 2.4477 9 3 9Z"
        fill="currentColor"
      />
      <path
        d="M8 9C8.5523 9 9 8.5523 9 8C9 7.4477 8.5523 7 8 7C7.4477 7 7 7.4477 7 8C7 8.5523 7.4477 9 8 9Z"
        fill="currentColor"
      />
      <path
        d="M13 9C13.5523 9 14 8.5523 14 8C14 7.4477 13.5523 7 13 7C12.4477 7 12 7.4477 12 8C12 8.5523 12.4477 9 13 9Z"
        fill="currentColor"
      />
    </Icon>
  )
}

export function TopicIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path d="M6.20001 2.5L5.20001 13.5" stroke="currentColor" strokeWidth="1.4" {...round} />
      <path d="M11.2 2.5L10.2 13.5" stroke="currentColor" strokeWidth="1.4" {...round} />
      <path d="M2.60001 6L13.4 6" stroke="currentColor" strokeWidth="1.4" {...round} />
      <path d="M2.60001 10L13.4 10" stroke="currentColor" strokeWidth="1.4" {...round} />
    </Icon>
  )
}

export function FolderIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M2.50439 2.1106L5.43389 2.1106C5.67769 2.1106 5.91319 2.1997 6.09589 2.3611L7.71649 3.7927C7.89919 3.9541 8.13469 4.0432 8.37849 4.0432L13.4958 4.0432C14.0481 4.0432 14.4958 4.4909 14.4958 5.0432L14.4958 12.8894C14.4958 13.4417 14.0481 13.8894 13.4958 13.8894L2.50439 13.8894C1.95209 13.8894 1.50439 13.4417 1.50439 12.8894L1.50439 4.0432L1.50439 3.1106C1.50439 2.5583 1.95209 2.1106 2.50439 2.1106Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path d="M3.63501 7.6661L12.3647 7.6661" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function InboxIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M2.5 2.5C1.9477 2.5 1.5 2.9477 1.5 3.5L1.5 4.5C1.5 5.0523 1.9477 5.5 2.5 5.5L13.5 5.5C14.0523 5.5 14.5 5.0523 14.5 4.5L14.5 3.5C14.5 2.9477 14.0523 2.5 13.5 2.5L2.5 2.5Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M2.5 5.5L2.5 13.5C2.5 13.7652 2.6054 14.0196 2.7929 14.2071C2.9804 14.3946 3.2348 14.5 3.5 14.5L12.5 14.5C12.7652 14.5 13.0196 14.3946 13.2071 14.2071C13.3946 14.0196 13.5 13.7652 13.5 13.5L13.5 5.5"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path d="M6.5 9.5L9.5 9.5" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function SpeakerIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M4.1 5L7.47 1.88C7.77 1.6 8.2 1.8 8.2 2.2L8.2 13.8C8.2 14.2 7.77 14.4 7.47 14.12L4.1 11L2 11C1.72 11 1.5 10.78 1.5 10.5L1.5 5.5C1.5 5.22 1.72 5 2 5L4.1 5Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M10.46 5.91C11.91 6.93 11.91 9.07 10.46 10.09"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M12.01 3.7C15 5.79 15 10.21 12.01 12.3"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function MicIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect x="5.5" y="2" width="5" height="8" rx="2.5" stroke="currentColor" strokeWidth="1" />
      <path
        d="M2.35 8.675C3.075 11.3 5.2 13.125 8 13.125C10.8 13.125 12.925 11.3 13.65 8.675M8 13.125L8 15"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function MicOffIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M8 2C9.1 2 10 2.9 10 4L10 7.5C10 8.6 9.1 9.5 8 9.5C6.9 9.5 6 8.6 6 7.5L6 4C6 2.9 6.9 2 8 2Z"
        stroke="currentColor"
        strokeWidth="1.4"
        {...round}
      />
      <path
        d="M4 7.5C4 9.7 5.8 11.3 8 11.3C10.2 11.3 12 9.7 12 7.5"
        stroke="currentColor"
        strokeWidth="1.4"
        {...round}
      />
      <path d="M8 10L8 12.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M5.5 13.5L10.5 13.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M3 1L14 12" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </Icon>
  )
}

export function CamIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect
        x="2.7"
        y="5.2"
        width="7.1"
        height="5.6"
        rx="1.3"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path d="M11.2 8L14 5.8L14 10.2L11.2 8Z" fill="currentColor" />
    </Icon>
  )
}

export function CamOffIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect
        x="2.7"
        y="5.2"
        width="7.1"
        height="5.6"
        rx="1.3"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path d="M11.2 8L14 5.8L14 10.2L11.2 8Z" fill="currentColor" />
      <path d="M2 3L13 13.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </Icon>
  )
}

export function ScreenIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect
        x="2.7"
        y="3.7"
        width="10.6"
        height="7.1"
        rx="0.8"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path d="M8 11L8 13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M5.5 13.5L10.5 13.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </Icon>
  )
}

export function HangupIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M3 9.5C3 8.3 5.2 7.2 8 7.2C10.8 7.2 13 8.3 13 9.5C13 9.9 12.8 10.3 12.4 10.4L10.9 10.9C10.5 11 10 10.8 9.9 10.3L9.7 9.4C9.2 9.3 8.6 9.2 8 9.2C7.4 9.2 6.8 9.3 6.3 9.4L6.1 10.3C6 10.8 5.5 11 5.1 10.9L3.6 10.4C3.2 10.3 3 9.9 3 9.5Z"
        fill="currentColor"
      />
    </Icon>
  )
}

export function SignalIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect x="2" y="11" width="2.2" height="2.5" rx="0.6" fill="currentColor" />
      <rect x="5.3" y="9" width="2.2" height="4.5" rx="0.6" fill="currentColor" />
      <rect x="8.6" y="6.5" width="2.2" height="7" rx="0.6" fill="currentColor" />
      <rect x="11.9" y="3.5" width="2.2" height="10" rx="0.6" fill="currentColor" />
    </Icon>
  )
}

export function PaperclipIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M11 4.5L6.49999 9C5.89999 9.6 5.89999 10.6 6.49999 11.2C7.09999 11.8 8.09999 11.8 8.69999 11.2L12.5 7.4C13.7 6.2 13.7 4.2 12.5 3C11.3 1.8 9.29999 1.8 8.09999 3L3.99999 7.1C3.19999 7.9 3.19999 9.2 3.99999 10"
        stroke="currentColor"
        strokeWidth="1.3"
        {...round}
      />
    </Icon>
  )
}

export function EmojiIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="5.3" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="5.95" cy="6.35" r="0.75" fill="currentColor" />
      <circle cx="10.05" cy="6.35" r="0.75" fill="currentColor" />
      <path
        d="M5 9.3C6.2 10.7 9.8 10.7 11 9.3"
        stroke="currentColor"
        strokeWidth="1.4"
        {...round}
      />
    </Icon>
  )
}

export function SendIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M4.7402 9.1103L1.8288 7.7987C1.7502 7.7632 1.7503 7.6516 1.8289 7.6163L12.9665 2.6094C13.0354 2.5785 13.1125 2.6321 13.1073 2.7075L12.3914 13.1388C12.3864 13.2117 12.3073 13.2548 12.2433 13.2194L6.1268 9.8366"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M8.44339 11.0825L6.28319 13.2843C6.22049 13.3482 6.11179 13.3038 6.11179 13.2143L6.11179 9.8677C6.11179 9.8417 6.12199 9.8166 6.14019 9.7979L12.972 2.7875"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function MembersIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M8.6825 5.725C8.6825 4.3429 7.5621 3.2225 6.18 3.2225C4.7979 3.2225 3.6775 4.3429 3.6775 5.725C3.6775 7.1071 4.7979 8.2275 6.18 8.2275C7.5621 8.2275 8.6825 7.1071 8.6825 5.725Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M1.63 13.915C1.63 11.185 3.905 10.0475 6.18 10.0475C8.455 10.0475 10.73 11.185 10.73 13.915"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M10.275 3.35899C11.3215 3.76849 12.0495 4.67849 12.0495 5.72499C12.0495 6.77149 11.3215 7.68149 10.275 8.09099"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M12.004 10.366C13.369 11.003 14.37 12.186 14.37 13.915"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function SidebarIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M2.5 1.5C1.9477 1.5 1.5 1.9477 1.5 2.5L1.5 13.5C1.5 14.0523 1.9477 14.5 2.5 14.5L13.5 14.5C14.0523 14.5 14.5 14.0523 14.5 13.5L14.5 2.5C14.5 1.9477 14.0523 1.5 13.5 1.5L2.5 1.5Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path d="M5.5 1.5L5.5 14.5" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function ReadIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path d="M1.5 8.5L4.3 11.2L9.5 5.2" stroke="currentColor" strokeWidth="1.4" {...round} />
      <path d="M7.3 9.3L8.8 11.2L14.5 5.2" stroke="currentColor" strokeWidth="1.4" {...round} />
    </Icon>
  )
}

export function PinIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M13.1554 3.9363L10.9019 8.1232L11.5158 11.605L10.7192 12.7427L2.52769 7.0069L3.32429 5.8692L6.80609 5.2553L9.9698 1.7057L13.1554 3.9363Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M6.0529 9.4751C6.2728 9.1609 6.7059 9.0846 7.02 9.3046C7.3342 9.5246 7.4106 9.9576 7.1906 10.2717L3.9859 14.4708L3.2122 13.9291L6.0529 9.4751Z"
        fill="currentColor"
      />
    </Icon>
  )
}

export function ArchiveIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M12 2.5C12.8 2.5 13.5 3.2 13.5 4L13.5 12C13.5 12.8 12.8 13.5 12 13.5L4 13.5C3.2 13.5 2.5 12.8 2.5 12L2.5 4C2.5 3.2 3.2 2.5 4 2.5L12 2.5Z"
        stroke="currentColor"
        strokeWidth="1.4"
        {...round}
      />
      <rect x="7.2" y="4.5" width="1.6" height="1.6" rx="0.3" fill="currentColor" />
      <rect x="7.2" y="6.6" width="1.6" height="1.6" rx="0.3" fill="currentColor" />
      <rect x="7.2" y="8.7" width="1.6" height="1.6" rx="0.3" fill="currentColor" />
      <circle cx="8" cy="11.6" r="0.8" fill="currentColor" />
    </Icon>
  )
}

export function GearIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M9.75 8.00011C9.75 7.03361 8.9665 6.25011 8 6.25011C7.0335 6.25011 6.25 7.03361 6.25 8.00011C6.25 8.96661 7.0335 9.75011 8 9.75011C8.9665 9.75011 9.75 8.96661 9.75 8.00011Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path
        d="M12.9205 7.99951C12.9205 8.05491 12.9505 8.10501 13.0106 8.20531L13.9849 9.83011C14.045 9.93031 14.0751 9.98041 14.0751 10.0358C14.0751 10.0911 14.045 10.1413 13.9849 10.2415L13.0037 11.8777C12.9468 11.9726 12.9184 12.0201 12.8725 12.0461C12.8267 12.072 12.7713 12.072 12.6607 12.072L10.6704 12.072C10.5598 12.072 10.5045 12.072 10.4586 12.098C10.4128 12.1239 10.3843 12.1714 10.3274 12.2662L9.33831 13.9142C9.28131 14.009 9.25291 14.0564 9.20701 14.0823C9.16121 14.1083 9.10591 14.1083 8.99531 14.1083L7.00491 14.1083C6.89431 14.1083 6.83901 14.1083 6.79311 14.0823C6.74731 14.0564 6.71881 14.009 6.66191 13.9142L5.67271 12.2662C5.61581 12.1714 5.58741 12.1239 5.54151 12.098C5.49571 12.072 5.44041 12.072 5.32981 12.072L3.33951 12.072C3.22881 12.072 3.17351 12.072 3.12761 12.0461C3.08181 12.0201 3.05331 11.9726 2.99641 11.8777L2.01521 10.2415C1.95511 10.1413 1.92511 10.0911 1.92511 10.0358C1.92511 9.98041 1.95511 9.93031 2.01521 9.83011L2.98951 8.20531C3.04961 8.10501 3.07971 8.05491 3.07971 7.99951C3.07971 7.94411 3.04961 7.89401 2.98951 7.79381L2.01531 6.17011C1.95511 6.06991 1.92511 6.01981 1.92511 5.96441C1.92511 5.90901 1.95511 5.85891 2.01521 5.75861L2.99641 4.12241C3.05331 4.02751 3.08181 3.98011 3.12761 3.95411C3.17351 3.92811 3.22881 3.92811 3.33951 3.92811L5.32981 3.92811C5.44041 3.92811 5.49571 3.92811 5.54151 3.90221C5.58741 3.87621 5.61581 3.82881 5.67271 3.73401L6.66191 2.08601C6.71881 1.99121 6.74731 1.94381 6.79311 1.91781C6.83901 1.89191 6.89431 1.89191 7.00491 1.89191L8.99531 1.89191C9.10591 1.89191 9.16121 1.89191 9.20701 1.91781C9.25291 1.94381 9.28131 1.99121 9.33831 2.08601L10.3274 3.73401C10.3843 3.82881 10.4128 3.87621 10.4586 3.90221C10.5045 3.92811 10.5598 3.92811 10.6704 3.92811L12.6607 3.92811C12.7713 3.92811 12.8267 3.92811 12.8725 3.95411C12.9184 3.98011 12.9468 4.02751 13.0037 4.12241L13.9849 5.75861C14.045 5.85891 14.0751 5.90901 14.0751 5.96441C14.0751 6.01981 14.045 6.06991 13.9849 6.17011L13.0107 7.79381C12.9505 7.89401 12.9205 7.94411 12.9205 7.99951Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function ClockIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1" />
      <path d="M8 4L8 8.5L11 10" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function BubbleIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M2.3709 11.2501C1.5875 9.8929 1.3207 8.2983 1.6197 6.7601C1.9187 5.2218 2.7634 3.8433 3.9983 2.8785C5.2331 1.9136 6.7749 1.4274 8.3399 1.5093C9.9048 1.5911 11.3875 2.2356 12.5149 3.3241C13.6425 4.4127 14.3387 5.8721 14.4754 7.4334C14.612 8.9947 14.18 10.5529 13.2587 11.8209C12.3375 13.0888 10.9891 13.9813 9.4619 14.3337C8.1869 14.628 6.859 14.5294 5.6499 14.0605C5.1712 13.8748 4.7696 13.4932 4.2653 13.3967C3.6741 13.2835 2.9526 13.5598 2.0379 14.3337"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
      <path d="M8 5L8 11" stroke="currentColor" strokeWidth="1" {...round} />
      <path d="M5 8L11 8" stroke="currentColor" strokeWidth="1" {...round} />
    </Icon>
  )
}

export function GridIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect x="2.5" y="2.5" width="4.6" height="4.6" rx="1.4" fill="currentColor" />
      <rect x="8.9" y="2.5" width="4.6" height="4.6" rx="1.4" fill="currentColor" />
      <rect x="2.5" y="8.9" width="4.6" height="4.6" rx="1.4" fill="currentColor" />
      <rect x="8.9" y="8.9" width="4.6" height="4.6" rx="1.4" fill="currentColor" />
    </Icon>
  )
}

export function WaveIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path d="M4 6L4 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M8 4L8 11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M10 5L10 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M6 5L6 10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M12 6.5L12 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </Icon>
  )
}

/** The collaboration space's own mark: four things side by side, and one more to make. */
export function SpaceIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect
        x="2.3"
        y="2.3"
        width="4.7"
        height="4.7"
        rx="1"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <rect x="9" y="2.3" width="4.7" height="4.7" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2.3" y="9" width="4.7" height="4.7" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M11.35 9.2v4.3M9.2 11.35h4.3" stroke="currentColor" strokeWidth="1.3" {...round} />
    </Icon>
  )
}

export function BoxIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M8 2.5L13.5 5.5L13.5 10.5L8 13.5L2.5 10.5L2.5 5.5L8 2.5Z"
        stroke="currentColor"
        strokeWidth="1.4"
        {...round}
      />
      <path d="M3 6L7.83095 8.5145" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path
        d="M13.5 6L7.23502 9.97885"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path d="M8 9L8 13" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </Icon>
  )
}

export function ShieldIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M9.60952 2.14861L14.1296 3.84319L14.1296 7.11963C14.1296 11.6089 10.7615 13.5975 8.20543 14.5779C5.64931 13.5975 2.28052 11.6089 2.28052 7.11963L2.28052 3.84319L6.80132 2.14855C7.70663 1.80919 8.70422 1.80921 9.60952 2.14861Z"
        stroke="currentColor"
        strokeWidth="1"
        {...round}
      />
    </Icon>
  )
}

export function ArrowUpIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <path
        d="M8 13V3.6"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3.4 8.2L8 3.6L12.6 8.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Icon>
  )
}

export function CopyIcon(props: DshIconProps) {
  return (
    <Icon {...props}>
      <rect
        x="6.65"
        y="6.65"
        width="7.2"
        height="7.2"
        rx="1.35"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M10.5 2.5L4.5 2.5C3.4 2.5 2.5 3.4 2.5 4.5L2.5 10.5"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </Icon>
  )
}
